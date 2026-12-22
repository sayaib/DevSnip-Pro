"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || function (mod) {
    if (mod && mod.__esModule) return mod;
    var result = {};
    if (mod != null) for (var k in mod) if (k !== "default" && Object.prototype.hasOwnProperty.call(mod, k)) __createBinding(result, mod, k);
    __setModuleDefault(result, mod);
    return result;
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.createToolContext = exports.safeRelativePath = exports.runTool = exports.normalizeSelects = exports.openTool = exports.registerToolkitCommands = void 0;
const workspace_1 = require("../platform/workspace");
const vscode = __importStar(require("vscode"));
const network_1 = require("../platform/network");
const environment_1 = require("../platform/environment");
const capabilities_1 = require("../platform/capabilities");
const types_1 = require("./types");
const desktop_1 = require("./desktop");
const commands_1 = require("./commands");
const page_1 = require("./page");
const command_registry_1 = require("../utils/command-registry");
const webview_ui_1 = require("../utils/webview-ui");
const analytics_1 = require("../analytics");
const service_1 = require("../theme/service");
const activation_1 = require("../onboarding/activation");
/**
 * Hosts the toolkit tools: one command and one panel per tool. The webview
 * (media/toolkit.js) renders the form and results; everything that touches
 * VS Code - running the tool, the clipboard, editors and files - happens here.
 */
const RUN_TIMEOUT_MS = 90000;
const MAX_READ_BYTES = 5 * 1024 * 1024;
const SEARCH_EXCLUDE = "**/{node_modules,.git,dist,build,out,.next,.venv,venv,__pycache__,target,vendor,coverage}/**";
const isPortOutput = (output) => output.kind === "ports";
/** The panel steals focus, so remember the editor the user was last working in. */
let lastEditor;
function registerToolkitCommands(context) {
    lastEditor = vscode.window.activeTextEditor;
    context.subscriptions.push(vscode.window.onDidChangeActiveTextEditor(editor => { if (editor)
        lastEditor = editor; }));
    for (const entry of commands_1.TOOLKIT_COMMANDS.filter(e => (0, capabilities_1.isCommandSupported)(e.command))) {
        context.subscriptions.push((0, command_registry_1.registerTrackedCommand)(command_registry_1.COMMAND_PREFIX + entry.command, async (arg) => {
            // Tool definitions and their engines load on first use, not at activation.
            const { findTool } = await Promise.resolve().then(() => __importStar(require("./registry")));
            const tool = findTool(entry.tool);
            if (!tool)
                throw new Error(`Unknown tool ${entry.tool}`);
            // Alias presets (e.g. a mode) and the editor text when run from the context menu both apply.
            const fromEditor = initialFromInvocation(tool, arg);
            await openTool(context, tool, entry.values || fromEditor ? { ...(entry.values ?? {}), ...(fromEditor ?? {}) } : undefined);
        }));
    }
}
exports.registerToolkitCommands = registerToolkitCommands;
/**
 * Run from the editor context menu (VS Code passes the file's Uri), a tool
 * starts with the selection - or the whole file - in its main input.
 */
function initialFromInvocation(tool, arg) {
    if (!(arg instanceof vscode.Uri))
        return undefined;
    const editor = vscode.window.activeTextEditor;
    const field = tool.fields.find(f => f.fromEditor);
    if (!editor || !field)
        return undefined;
    const text = editor.selection.isEmpty ? editor.document.getText() : editor.document.getText(editor.selection);
    if (text.length > MAX_READ_BYTES)
        return undefined;
    const values = { [field.id]: text };
    // A field shown only in one mode (e.g. the Dockerfile linter's input) switches the tool to that mode.
    if (field.showIf)
        values[field.showIf.field] = field.showIf.equals[0];
    return values;
}
async function openTool(context, tool, initial) {
    if (await (0, desktop_1.openDesktopTool)(tool.id, context))
        return;
    const mediaRoot = vscode.Uri.joinPath(context.extensionUri, "media");
    const { panel, created } = (0, webview_ui_1.openToolPanel)(`devsnip.tool.${tool.id}`, tool.title, { enableScripts: true, localResourceRoots: [mediaRoot] });
    if (!created) {
        if (initial)
            (0, webview_ui_1.safePostMessage)(panel, { type: "setValues", values: initial });
        return;
    }
    const ctx = createToolContext(context);
    const { SECTIONS } = await Promise.resolve().then(() => __importStar(require("./registry")));
    const section = SECTIONS.find(s => s.id === tool.section);
    const capabilities = (0, workspace_1.outputCapabilities)(lastEditor);
    const descriptor = (0, types_1.describe)(tool);
    descriptor.actions = descriptor.actions?.filter(action => !action.requiresSaveDestination || capabilities.saveAs);
    (0, service_1.setWebviewHtml)(panel.webview, (0, page_1.renderToolPage)({
        cspSource: panel.webview.cspSource,
        scriptUri: panel.webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, "toolkit.js")).toString(),
        tool: descriptor,
        outputCapabilities: capabilities,
        section: { id: section.id, title: section.title },
        examples: await allExamples(tool, ctx),
        initial: initial ?? {},
        platform: (0, environment_1.hostPlatform)()
    }));
    let latestRequest = 0;
    let portRun;
    let stopping = false;
    let disposed = false;
    const feature = tool.command;
    const subscription = panel.webview.onDidReceiveMessage(async (message) => {
        if (!message || typeof message !== "object")
            return;
        try {
            await handleMessage(message);
        }
        catch (error) {
            // Insert, open and save touch the editor and the disk; a failure must reach the user, not vanish.
            console.error(`DevSnip Pro: ${tool.id} action failed.`, error);
            (0, webview_ui_1.safePostMessage)(panel, { type: "notice", kind: "error", text: `That did not work: ${error instanceof Error ? error.message : String(error)}` });
        }
    });
    async function handleMessage(message) {
        switch (message.type) {
            case "run": {
                if (stopping)
                    return;
                const requestId = Number(message.requestId) || 0;
                latestRequest = Math.max(latestRequest, requestId);
                const trigger = ["run", "live", "preset", "action"].includes(message.trigger) ? message.trigger : "run";
                const action = typeof message.action === "string" && tool.actions?.some(a => a.id === message.action) ? message.action : undefined;
                const started = Date.now();
                const values = sanitizeValues(message.values);
                portRun = undefined;
                const outcome = await runTool(tool, values, ctx, action);
                const durationMs = Date.now() - started;
                // A slower, older live run must not overwrite a newer result.
                if (requestId < latestRequest && trigger === "live")
                    return;
                const ports = outcome.result?.outputs?.find(isPortOutput);
                if (ports && requestId === latestRequest)
                    portRun = { requestId, values, output: ports };
                (0, webview_ui_1.safePostMessage)(panel, { type: "result", requestId, durationMs, ...outcome });
                if (action)
                    (0, webview_ui_1.safePostMessage)(panel, { type: "examples", examples: await allExamples(tool, ctx) });
                // Live results re-run on every edit; analytics counts a tool once per few minutes.
                if (outcome.outcome === "success")
                    (0, analytics_1.trackToolUsed)(feature);
                (0, activation_1.noteToolRun)(tool.section, outcome.outcome);
                return;
            }
            case "stopPortProcess": {
                if (tool.id !== "devops.network" || !ctx.network || stopping)
                    return;
                const run = portRun;
                const row = run && Number.isSafeInteger(message.row) && message.row >= 0 ? run.output.rows[message.row] : undefined;
                const listener = row?.listener;
                if (!run || message.requestId !== run.requestId || !row || !listener?.started) {
                    (0, webview_ui_1.safePostMessage)(panel, { type: "portStopFinished", requestId: message.requestId, error: "Run the port search again to select a current process." });
                    return;
                }
                stopping = true;
                try {
                    const processLabel = `${listener.name} (PID ${listener.pid})`;
                    const detail = (0, environment_1.hostPlatform)() === "win32"
                        ? "Windows will end this process immediately."
                        : "A termination signal will ask the process to exit.";
                    const confirmed = await (0, webview_ui_1.confirmAction)(`Stop ${processLabel} listening on TCP port ${row.port}?\n\n${detail} This affects the entire process and any other work it is running.`, "Stop Process");
                    if (disposed)
                        return;
                    if (!confirmed) {
                        (0, webview_ui_1.safePostMessage)(panel, { type: "portStopFinished", requestId: run.requestId });
                        return;
                    }
                    const started = Date.now();
                    let failure;
                    try {
                        await ctx.network.stopListener(row.port, listener);
                    }
                    catch (error) {
                        failure = error instanceof Error ? error.message : String(error);
                    }
                    const outcome = await runTool(tool, run.values, ctx);
                    const ports = outcome.result?.outputs?.find(isPortOutput);
                    portRun = ports ? { ...run, output: ports } : undefined;
                    const released = ports?.rows.some(current => current.port === row.port && current.status === "free");
                    const feedback = failure
                        ? { kind: "error", text: failure }
                        : released
                            ? { kind: "success", text: `TCP port ${row.port} is now free.` }
                            : { kind: "info", text: `Stop requested for ${processLabel}. Refresh the results if the process is still shutting down.` };
                    if (outcome.result)
                        outcome.result.messages = [feedback, ...(outcome.result.messages ?? [])];
                    else
                        (0, webview_ui_1.safePostMessage)(panel, { type: "notice", ...feedback });
                    (0, webview_ui_1.safePostMessage)(panel, { type: "result", requestId: run.requestId, durationMs: Date.now() - started, ...outcome });
                }
                finally {
                    stopping = false;
                }
                return;
            }
            case "readEditor": {
                const editor = lastEditor && !lastEditor.document.isClosed ? lastEditor : vscode.window.visibleTextEditors[0];
                if (!editor) {
                    (0, webview_ui_1.safePostMessage)(panel, { type: "notice", kind: "warning", text: "Open a file in an editor first." });
                    return;
                }
                const text = editor.selection.isEmpty ? editor.document.getText() : editor.document.getText(editor.selection);
                if (text.length > MAX_READ_BYTES) {
                    (0, webview_ui_1.safePostMessage)(panel, { type: "notice", kind: "warning", text: "That file is larger than 5 MB; select the part you need first." });
                    return;
                }
                (0, webview_ui_1.safePostMessage)(panel, { type: "editorText", field: String(message.field), text, source: `${editor.selection.isEmpty ? "all of" : "selection in"} ${(0, environment_1.resourceName)(editor.document.uri)}` });
                return;
            }
            case "copy":
                await vscode.env.clipboard.writeText(String(message.text ?? ""));
                (0, webview_ui_1.safePostMessage)(panel, { type: "notice", kind: "success", text: "Copied to the clipboard." });
                return;
            case "insert": {
                await insertAtCursor(String(message.text ?? ""), typeof message.language === "string" ? message.language : undefined);
                return;
            }
            case "open": {
                const document = await vscode.workspace.openTextDocument({ content: String(message.text ?? ""), language: editorLanguage(message.language) });
                await vscode.window.showTextDocument(document, { preview: false, viewColumn: vscode.ViewColumn.Beside });
                return;
            }
            case "download": {
                if (!(0, workspace_1.outputCapabilities)(lastEditor).saveAs) {
                    const document = await vscode.workspace.openTextDocument({ content: String(message.text ?? ""), language: editorLanguage(message.language) });
                    await vscode.window.showTextDocument(document, { preview: false });
                    return;
                }
                const saved = await saveAs(String(message.text ?? ""), typeof message.language === "string" ? message.language : undefined, typeof message.fileName === "string" ? message.fileName : "");
                if (saved) {
                    (0, webview_ui_1.safePostMessage)(panel, { type: "notice", kind: "success", text: `Saved ${saved.split("/").pop() ?? saved}.` });
                }
                return;
            }
            case "save":
            case "writeAll": {
                const files = (Array.isArray(message.files) ? message.files : []).filter((f) => !!f && typeof f.path === "string" && typeof f.content === "string");
                if (!files.length)
                    return;
                const result = await writeFiles(files);
                (0, webview_ui_1.safePostMessage)(panel, { type: "notice", kind: result.kind, text: result.text });
                return;
            }
        }
    }
    panel.onDidDispose(() => {
        disposed = true;
        subscription.dispose();
    });
}
exports.openTool = openTool;
async function allExamples(tool, ctx) {
    let dynamic = [];
    try {
        dynamic = tool.dynamicExamples ? await tool.dynamicExamples(ctx) : [];
    }
    catch (error) {
        console.warn(`DevSnip Pro: could not load presets for ${tool.id}.`, error);
    }
    return [...(tool.examples ?? []), ...dynamic];
}
/** Only plain string / number / boolean values reach a tool. */
function sanitizeValues(raw) {
    const values = {};
    if (!raw || typeof raw !== "object" || Array.isArray(raw))
        return values;
    for (const [key, value] of Object.entries(raw)) {
        if (typeof value === "string" || typeof value === "number" || typeof value === "boolean")
            values[key] = value;
    }
    return values;
}
/**
 * A select can only hold one of its options. A blank or retired value (for
 * example from state saved by an older version) falls back to the field's
 * default, so no tool ever receives a choice it does not know.
 */
function normalizeSelects(tool, values) {
    const out = { ...values };
    for (const field of tool.fields) {
        if (field.kind !== "select" || !field.options?.length)
            continue;
        const value = out[field.id];
        if (value === undefined || field.options.some(option => option.value === String(value)))
            continue;
        out[field.id] = field.default !== undefined ? field.default : field.options[0].value;
    }
    return out;
}
exports.normalizeSelects = normalizeSelects;
async function runTool(tool, values, ctx, action) {
    let timer;
    values = normalizeSelects(tool, values);
    try {
        const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new TimeoutError()), RUN_TIMEOUT_MS); });
        const result = await Promise.race([Promise.resolve().then(() => tool.run(values, ctx, action)), timeout]);
        return { outcome: "success", result };
    }
    catch (error) {
        if (error instanceof types_1.ToolInputError)
            return { outcome: "input_error", error: error.message };
        if (error instanceof TimeoutError)
            return { outcome: "timeout", error: "The tool did not finish within 90 seconds." };
        console.error(`DevSnip Pro: ${tool.id} failed.`, error);
        return { outcome: "error", error: `Something went wrong: ${error instanceof Error ? error.message : String(error)}` };
    }
    finally {
        if (timer)
            clearTimeout(timer);
    }
}
exports.runTool = runTool;
class TimeoutError extends Error {
}
// ---------------------------------------------------------------------------
// Environment for tools
// ---------------------------------------------------------------------------
/** Accepts plain workspace-relative paths only: no absolute paths, no "..". */
function safeRelativePath(input) {
    const normalized = input.replace(/\\/g, "/").replace(/^\.\/+/, "").trim();
    if (!normalized || normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized))
        return undefined;
    const parts = normalized.split("/");
    if (parts.some(p => p === ".." || p === ""))
        return undefined;
    return parts.join("/");
}
exports.safeRelativePath = safeRelativePath;
function workspaceRoot() {
    return vscode.workspace.workspaceFolders?.[0]?.uri;
}
function createToolContext(context) {
    const root = workspaceRoot();
    const resolve = (relative) => {
        const safe = safeRelativePath(relative);
        if (!safe || !root)
            throw new types_1.ToolInputError(`Invalid workspace path: ${relative}`);
        return vscode.Uri.joinPath(root, ...safe.split("/"));
    };
    return {
        workspace: root ? {
            name: vscode.workspace.workspaceFolders[0].name,
            async exists(relative) {
                try {
                    await vscode.workspace.fs.stat(resolve(relative));
                    return true;
                }
                catch {
                    return false;
                }
            },
            async readFile(relative) {
                try {
                    const uri = resolve(relative);
                    const stat = await vscode.workspace.fs.stat(uri);
                    if (stat.size > MAX_READ_BYTES)
                        return undefined;
                    return new TextDecoder().decode(await vscode.workspace.fs.readFile(uri));
                }
                catch {
                    return undefined;
                }
            },
            async findFiles(glob, limit) {
                const uris = await vscode.workspace.findFiles(new vscode.RelativePattern(root, glob), SEARCH_EXCLUDE, limit);
                return uris.map(u => u.path.slice(root.path.replace(/\/$/, "").length + 1));
            }
        } : undefined,
        storage: {
            get: (key, fallback) => context.globalState.get(key, fallback),
            set: async (key, value) => { await context.globalState.update(key, value); }
        },
        network: network_1.toolNetwork,
        files: {
            async pick({ title, filters, maxBytes }) {
                const picked = await vscode.window.showOpenDialog({ canSelectMany: false, openLabel: "Choose", title, filters, defaultUri: root });
                const uri = picked?.[0];
                if (!uri)
                    return undefined;
                const stat = await vscode.workspace.fs.stat(uri);
                if (stat.size > maxBytes)
                    throw new types_1.ToolInputError(`${(0, environment_1.resourceName)(uri)} is ${(stat.size / 1024 / 1024).toFixed(0)} MB; files up to ${Math.round(maxBytes / 1024 / 1024)} MB can be converted.`);
                return { name: (0, environment_1.resourceName)(uri), path: uri.toString(), bytes: await vscode.workspace.fs.readFile(uri) };
            },
            async save(content, { suggestedName, near }) {
                const folder = near ? vscode.Uri.joinPath(vscode.Uri.parse(near), "..") : root;
                const target = await vscode.window.showSaveDialog({ defaultUri: folder ? vscode.Uri.joinPath(folder, suggestedName.replace(/[\\/:*?"<>|]+/g, "-")) : undefined, saveLabel: "Save" });
                if (!target)
                    return undefined;
                await vscode.workspace.fs.writeFile(target, new TextEncoder().encode(content));
                return target.toString();
            }
        },
        now: () => new Date()
    };
}
exports.createToolContext = createToolContext;
// ---------------------------------------------------------------------------
// Output actions
// ---------------------------------------------------------------------------
const LANGUAGE_IDS = {
    dockerfile: "dockerfile", yaml: "yaml", json: "json", jsonl: "jsonl", python: "python", typescript: "typescript", javascript: "javascript",
    shell: "shellscript", sql: "sql", markdown: "markdown", go: "go", java: "java", groovy: "groovy", nginx: "nginx", terraform: "terraform",
    dotenv: "dotenv", properties: "properties", csv: "csv", tsv: "tsv", diff: "diff", log: "log", ignore: "ignore", helm: "helm", http: "http", text: "plaintext",
    tsx: "typescriptreact", jsx: "javascriptreact", dart: "dart", kotlin: "kotlin", swift: "swift", xml: "xml", html: "html", css: "css", graphql: "graphql",
    php: "php", ruby: "ruby", prisma: "prisma"
};
function editorLanguage(language) {
    return (typeof language === "string" && LANGUAGE_IDS[language]) || "plaintext";
}
const EXTENSIONS = {
    typescript: "ts", javascript: "js", tsx: "tsx", jsx: "jsx", json: "json", jsonl: "jsonl", yaml: "yaml", python: "py", shell: "sh", sql: "sql",
    markdown: "md", go: "go", java: "java", kotlin: "kt", swift: "swift", dart: "dart", xml: "xml", html: "html", css: "css", graphql: "graphql",
    dockerfile: "Dockerfile", nginx: "conf", terraform: "tf", dotenv: "env", properties: "properties", csv: "csv", tsv: "tsv", diff: "diff",
    http: "http", php: "php", ruby: "rb", groovy: "gradle", prisma: "prisma", ignore: "gitignore", log: "log", text: "txt"
};
/** "Save as…": the user picks the location, so any path they choose is allowed. */
async function saveAs(text, language, suggested) {
    const ext = (language && EXTENSIONS[language]) || "txt";
    const base = suggested.split(/[\\/]/).pop().replace(/[^\w.@ -]+/g, " ").replace(/\s+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80) || "output";
    const name = /\.[A-Za-z0-9]{1,12}$/.test(base) || base === "Dockerfile" ? base : `${base}.${ext}`;
    const root = workspaceRoot();
    const target = await vscode.window.showSaveDialog({
        defaultUri: root ? vscode.Uri.joinPath(root, name) : undefined,
        saveLabel: "Save"
    });
    if (!target)
        return undefined;
    await vscode.workspace.fs.writeFile(target, new TextEncoder().encode(text));
    return target.toString();
}
async function insertAtCursor(text, language) {
    const editor = lastEditor && !lastEditor.document.isClosed ? lastEditor : undefined;
    if (!editor || !(0, workspace_1.canWriteResource)(editor.document.uri)) {
        const document = await vscode.workspace.openTextDocument({ content: text, language: editorLanguage(language) });
        await vscode.window.showTextDocument(document, { preview: false });
        return;
    }
    const shown = await vscode.window.showTextDocument(editor.document, { viewColumn: editor.viewColumn, preserveFocus: false });
    await shown.edit(builder => { for (const selection of shown.selections)
        builder.replace(selection, text); });
}
async function writeFiles(files) {
    const root = workspaceRoot();
    if (!root)
        return { kind: "error", text: "Open a folder first: files are written into the workspace.", written: 0 };
    if (!(0, workspace_1.canWriteResource)(root))
        return { kind: "warning", text: "This repository is read-only. Copy the generated files or open them in an editor instead.", written: 0 };
    const targets = [];
    for (const file of files) {
        const safe = safeRelativePath(file.path);
        if (!safe)
            return { kind: "error", text: `Refused to write "${file.path}": only paths inside the workspace are allowed.`, written: 0 };
        const uri = vscode.Uri.joinPath(root, ...safe.split("/"));
        let exists = false;
        try {
            await vscode.workspace.fs.stat(uri);
            exists = true;
        }
        catch { /* new file */ }
        targets.push({ file: { ...file, path: safe }, uri, exists });
    }
    const overwrite = targets.filter(t => t.exists && t.file.mode !== "append");
    if (overwrite.length) {
        const list = overwrite.slice(0, 8).map(t => t.file.path).join("\n");
        const ok = await (0, webview_ui_1.confirmAction)(`${overwrite.length === 1 ? "This file already exists" : `${overwrite.length} files already exist`}:\n${list}${overwrite.length > 8 ? "\n…" : ""}\n\nOverwrite?`, "Overwrite");
        if (!ok)
            return { kind: "warning", text: "Nothing was written.", written: 0 };
    }
    for (const t of targets) {
        await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(t.uri, ".."));
        let content = t.file.content;
        if (t.file.mode === "append" && t.exists) {
            const existing = new TextDecoder().decode(await vscode.workspace.fs.readFile(t.uri));
            content = existing + (existing && !existing.endsWith("\n") ? "\n" : "") + content;
        }
        await vscode.workspace.fs.writeFile(t.uri, new TextEncoder().encode(content));
    }
    const first = targets[0];
    await vscode.window.showTextDocument(first.uri, { preview: targets.length > 1, viewColumn: vscode.ViewColumn.Beside });
    const appended = targets.filter(t => t.file.mode === "append" && t.exists).length;
    return {
        kind: "success",
        text: targets.length === 1 ? `${appended ? "Appended to" : "Wrote"} ${first.file.path}.` : `Wrote ${targets.length} files: ${targets.map(t => t.file.path).slice(0, 6).join(", ")}${targets.length > 6 ? "…" : ""}.`,
        written: targets.length
    };
}
//# sourceMappingURL=runner.js.map