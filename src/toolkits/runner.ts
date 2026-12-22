import { canWriteResource, outputCapabilities } from "../platform/workspace";
import * as vscode from "vscode";
import { toolNetwork } from "../platform/network";
import { hostPlatform, resourceName } from "../platform/environment";
import { isCommandSupported } from "../platform/capabilities";
import { GeneratedFile, Output, ToolContext, ToolDefinition, ToolExample, ToolInputError, ToolResult, Values, describe } from "./types";
import { openDesktopTool } from "./desktop";
import { TOOLKIT_COMMANDS } from "./commands";
import { renderToolPage } from "./page";
import { COMMAND_PREFIX, registerTrackedCommand } from "../utils/command-registry";
import { confirmAction, openToolPanel, safePostMessage } from "../utils/webview-ui";
import { trackToolUsed } from "../analytics";
import { setWebviewHtml } from "../theme/service";
import { noteToolRun } from "../onboarding/activation";

/**
 * Hosts the toolkit tools: one command and one panel per tool. The webview
 * (media/toolkit.js) renders the form and results; everything that touches
 * VS Code - running the tool, the clipboard, editors and files - happens here.
 */

const RUN_TIMEOUT_MS = 90_000;
const MAX_READ_BYTES = 5 * 1024 * 1024;
const SEARCH_EXCLUDE = "**/{node_modules,.git,dist,build,out,.next,.venv,venv,__pycache__,target,vendor,coverage}/**";
type PortOutput = Extract<Output, { kind: "ports" }>;
const isPortOutput = (output: Output): output is PortOutput => output.kind === "ports";

/** The panel steals focus, so remember the editor the user was last working in. */
let lastEditor: vscode.TextEditor | undefined;

export function registerToolkitCommands(context: vscode.ExtensionContext): void {
  lastEditor = vscode.window.activeTextEditor;
  context.subscriptions.push(vscode.window.onDidChangeActiveTextEditor(editor => { if (editor) lastEditor = editor; }));
  for (const entry of TOOLKIT_COMMANDS.filter(e => isCommandSupported(e.command))) {
    context.subscriptions.push(registerTrackedCommand(COMMAND_PREFIX + entry.command, async (arg?: unknown) => {
      // Tool definitions and their engines load on first use, not at activation.
      const { findTool } = await import("./registry");
      const tool = findTool(entry.tool);
      if (!tool) throw new Error(`Unknown tool ${entry.tool}`);
      // Alias presets (e.g. a mode) and the editor text when run from the context menu both apply.
      const fromEditor = initialFromInvocation(tool, arg);
      await openTool(context, tool, entry.values || fromEditor ? { ...(entry.values ?? {}), ...(fromEditor ?? {}) } : undefined);
    }));
  }
}

/**
 * Run from the editor context menu (VS Code passes the file's Uri), a tool
 * starts with the selection - or the whole file - in its main input.
 */
function initialFromInvocation(tool: ToolDefinition, arg: unknown): Values | undefined {
  if (!(arg instanceof vscode.Uri)) return undefined;
  const editor = vscode.window.activeTextEditor;
  const field = tool.fields.find(f => f.fromEditor);
  if (!editor || !field) return undefined;
  const text = editor.selection.isEmpty ? editor.document.getText() : editor.document.getText(editor.selection);
  if (text.length > MAX_READ_BYTES) return undefined;
  const values: Values = { [field.id]: text };
  // A field shown only in one mode (e.g. the Dockerfile linter's input) switches the tool to that mode.
  if (field.showIf) values[field.showIf.field] = field.showIf.equals[0];
  return values;
}

export async function openTool(context: vscode.ExtensionContext, tool: ToolDefinition, initial?: Values): Promise<void> {
  if (await openDesktopTool(tool.id, context)) return;
  const mediaRoot = vscode.Uri.joinPath(context.extensionUri, "media");
  const { panel, created } = openToolPanel(`devsnip.tool.${tool.id}`, tool.title, { enableScripts: true, localResourceRoots: [mediaRoot] });
  if (!created) {
    if (initial) safePostMessage(panel, { type: "setValues", values: initial });
    return;
  }
  const ctx = createToolContext(context);
  const { SECTIONS } = await import("./registry");
  const section = SECTIONS.find(s => s.id === tool.section)!;
  const capabilities = outputCapabilities(lastEditor);
  const descriptor = describe(tool);
  descriptor.actions = descriptor.actions?.filter(action => !action.requiresSaveDestination || capabilities.saveAs);
  setWebviewHtml(panel.webview, renderToolPage({
    cspSource: panel.webview.cspSource,
    scriptUri: panel.webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, "toolkit.js")).toString(),
    tool: descriptor,
    outputCapabilities: capabilities,
    section: { id: section.id, title: section.title },
    examples: await allExamples(tool, ctx),
    initial: initial ?? {},
    platform: hostPlatform()
  }));

  let latestRequest = 0;
  let portRun: { requestId: number; values: Values; output: PortOutput } | undefined;
  let stopping = false;
  let disposed = false;
  const feature = tool.command;
  const subscription = panel.webview.onDidReceiveMessage(async message => {
    if (!message || typeof message !== "object") return;
    try {
      await handleMessage(message);
    } catch (error) {
      // Insert, open and save touch the editor and the disk; a failure must reach the user, not vanish.
      console.error(`DevSnip Pro: ${tool.id} action failed.`, error);
      safePostMessage(panel, { type: "notice", kind: "error", text: `That did not work: ${error instanceof Error ? error.message : String(error)}` });
    }
  });
  async function handleMessage(message: any): Promise<void> {
    switch (message.type) {
      case "run": {
        if (stopping) return;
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
        if (requestId < latestRequest && trigger === "live") return;
        const ports = outcome.result?.outputs?.find(isPortOutput);
        if (ports && requestId === latestRequest) portRun = { requestId, values, output: ports };
        safePostMessage(panel, { type: "result", requestId, durationMs, ...outcome });
        if (action) safePostMessage(panel, { type: "examples", examples: await allExamples(tool, ctx) });
        // Live results re-run on every edit; analytics counts a tool once per few minutes.
        if (outcome.outcome === "success") trackToolUsed(feature);
        noteToolRun(tool.section, outcome.outcome);
        return;
      }
      case "stopPortProcess": {
        if (tool.id !== "devops.network" || !ctx.network || stopping) return;
        const run = portRun;
        const row = run && Number.isSafeInteger(message.row) && message.row >= 0 ? run.output.rows[message.row] : undefined;
        const listener = row?.listener;
        if (!run || message.requestId !== run.requestId || !row || !listener?.started) {
          safePostMessage(panel, { type: "portStopFinished", requestId: message.requestId, error: "Run the port search again to select a current process." });
          return;
        }
        stopping = true;
        try {
          const processLabel = `${listener.name} (PID ${listener.pid})`;
          const detail = hostPlatform() === "win32"
            ? "Windows will end this process immediately."
            : "A termination signal will ask the process to exit.";
          const confirmed = await confirmAction(`Stop ${processLabel} listening on TCP port ${row.port}?\n\n${detail} This affects the entire process and any other work it is running.`, "Stop Process");
          if (disposed) return;
          if (!confirmed) {
            safePostMessage(panel, { type: "portStopFinished", requestId: run.requestId });
            return;
          }
          const started = Date.now();
          let failure: string | undefined;
          try {
            await ctx.network.stopListener(row.port, listener);
          } catch (error) {
            failure = error instanceof Error ? error.message : String(error);
          }
          const outcome = await runTool(tool, run.values, ctx);
          const ports = outcome.result?.outputs?.find(isPortOutput);
          portRun = ports ? { ...run, output: ports } : undefined;
          const released = ports?.rows.some(current => current.port === row.port && current.status === "free");
          const feedback: NonNullable<ToolResult["messages"]>[number] = failure
            ? { kind: "error", text: failure }
            : released
              ? { kind: "success", text: `TCP port ${row.port} is now free.` }
              : { kind: "info", text: `Stop requested for ${processLabel}. Refresh the results if the process is still shutting down.` };
          if (outcome.result) outcome.result.messages = [feedback, ...(outcome.result.messages ?? [])];
          else safePostMessage(panel, { type: "notice", ...feedback });
          safePostMessage(panel, { type: "result", requestId: run.requestId, durationMs: Date.now() - started, ...outcome });
        } finally {
          stopping = false;
        }
        return;
      }
      case "readEditor": {
        const editor = lastEditor && !lastEditor.document.isClosed ? lastEditor : vscode.window.visibleTextEditors[0];
        if (!editor) {
          safePostMessage(panel, { type: "notice", kind: "warning", text: "Open a file in an editor first." });
          return;
        }
        const text = editor.selection.isEmpty ? editor.document.getText() : editor.document.getText(editor.selection);
        if (text.length > MAX_READ_BYTES) {
          safePostMessage(panel, { type: "notice", kind: "warning", text: "That file is larger than 5 MB; select the part you need first." });
          return;
        }
        safePostMessage(panel, { type: "editorText", field: String(message.field), text, source: `${editor.selection.isEmpty ? "all of" : "selection in"} ${resourceName(editor.document.uri)}` });
        return;
      }
      case "copy":
        await vscode.env.clipboard.writeText(String(message.text ?? ""));
        safePostMessage(panel, { type: "notice", kind: "success", text: "Copied to the clipboard." });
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
        if (!outputCapabilities(lastEditor).saveAs) {
          const document = await vscode.workspace.openTextDocument({ content: String(message.text ?? ""), language: editorLanguage(message.language) });
          await vscode.window.showTextDocument(document, { preview: false });
          return;
        }
        const saved = await saveAs(String(message.text ?? ""), typeof message.language === "string" ? message.language : undefined, typeof message.fileName === "string" ? message.fileName : "");
        if (saved) {
          safePostMessage(panel, { type: "notice", kind: "success", text: `Saved ${saved.split("/").pop() ?? saved}.` });
        }
        return;
      }
      case "save":
      case "writeAll": {
        const files = (Array.isArray(message.files) ? message.files : []).filter((f: unknown): f is GeneratedFile => !!f && typeof (f as GeneratedFile).path === "string" && typeof (f as GeneratedFile).content === "string");
        if (!files.length) return;
        const result = await writeFiles(files);
        safePostMessage(panel, { type: "notice", kind: result.kind, text: result.text });
        return;
      }
    }
  }
  panel.onDidDispose(() => {
    disposed = true;
    subscription.dispose();
  });
}

async function allExamples(tool: ToolDefinition, ctx: ToolContext): Promise<ToolExample[]> {
  let dynamic: ToolExample[] = [];
  try {
    dynamic = tool.dynamicExamples ? await tool.dynamicExamples(ctx) : [];
  } catch (error) {
    console.warn(`DevSnip Pro: could not load presets for ${tool.id}.`, error);
  }
  return [...(tool.examples ?? []), ...dynamic];
}

/** Only plain string / number / boolean values reach a tool. */
function sanitizeValues(raw: unknown): Values {
  const values: Values = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return values;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") values[key] = value;
  }
  return values;
}

/**
 * A select can only hold one of its options. A blank or retired value (for
 * example from state saved by an older version) falls back to the field's
 * default, so no tool ever receives a choice it does not know.
 */
export function normalizeSelects(tool: ToolDefinition, values: Values): Values {
  const out: Values = { ...values };
  for (const field of tool.fields) {
    if (field.kind !== "select" || !field.options?.length) continue;
    const value = out[field.id];
    if (value === undefined || field.options.some(option => option.value === String(value))) continue;
    out[field.id] = field.default !== undefined ? field.default : field.options[0].value;
  }
  return out;
}

export async function runTool(tool: ToolDefinition, values: Values, ctx: ToolContext, action?: string): Promise<{ outcome: "success" | "input_error" | "error" | "timeout"; result?: ToolResult; error?: string }> {
  let timer: NodeJS.Timeout | undefined;
  values = normalizeSelects(tool, values);
  try {
    const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new TimeoutError()), RUN_TIMEOUT_MS); });
    const result = await Promise.race([Promise.resolve().then(() => tool.run(values, ctx, action)), timeout]);
    return { outcome: "success", result };
  } catch (error) {
    if (error instanceof ToolInputError) return { outcome: "input_error", error: error.message };
    if (error instanceof TimeoutError) return { outcome: "timeout", error: "The tool did not finish within 90 seconds." };
    console.error(`DevSnip Pro: ${tool.id} failed.`, error);
    return { outcome: "error", error: `Something went wrong: ${error instanceof Error ? error.message : String(error)}` };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

class TimeoutError extends Error {}

// ---------------------------------------------------------------------------
// Environment for tools
// ---------------------------------------------------------------------------

/** Accepts plain workspace-relative paths only: no absolute paths, no "..". */
export function safeRelativePath(input: string): string | undefined {
  const normalized = input.replace(/\\/g, "/").replace(/^\.\/+/, "").trim();
  if (!normalized || normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized)) return undefined;
  const parts = normalized.split("/");
  if (parts.some(p => p === ".." || p === "")) return undefined;
  return parts.join("/");
}

function workspaceRoot(): vscode.Uri | undefined {
  return vscode.workspace.workspaceFolders?.[0]?.uri;
}

export function createToolContext(context: vscode.ExtensionContext): ToolContext {
  const root = workspaceRoot();
  const resolve = (relative: string): vscode.Uri => {
    const safe = safeRelativePath(relative);
    if (!safe || !root) throw new ToolInputError(`Invalid workspace path: ${relative}`);
    return vscode.Uri.joinPath(root, ...safe.split("/"));
  };
  return {
    workspace: root ? {
      name: vscode.workspace.workspaceFolders![0].name,
      async exists(relative) {
        try { await vscode.workspace.fs.stat(resolve(relative)); return true; } catch { return false; }
      },
      async readFile(relative) {
        try {
          const uri = resolve(relative);
          const stat = await vscode.workspace.fs.stat(uri);
          if (stat.size > MAX_READ_BYTES) return undefined;
          return new TextDecoder().decode(await vscode.workspace.fs.readFile(uri));
        } catch {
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
    network: toolNetwork,
    files: {
      async pick({ title, filters, maxBytes }) {
        const picked = await vscode.window.showOpenDialog({ canSelectMany: false, openLabel: "Choose", title, filters, defaultUri: root });
        const uri = picked?.[0];
        if (!uri) return undefined;
        const stat = await vscode.workspace.fs.stat(uri);
        if (stat.size > maxBytes) throw new ToolInputError(`${resourceName(uri)} is ${(stat.size / 1024 / 1024).toFixed(0)} MB; files up to ${Math.round(maxBytes / 1024 / 1024)} MB can be converted.`);
        return { name: resourceName(uri), path: uri.toString(), bytes: await vscode.workspace.fs.readFile(uri) };
      },
      async save(content, { suggestedName, near }) {
        const folder = near ? vscode.Uri.joinPath(vscode.Uri.parse(near), "..") : root;
        const target = await vscode.window.showSaveDialog({ defaultUri: folder ? vscode.Uri.joinPath(folder, suggestedName.replace(/[\\/:*?"<>|]+/g, "-")) : undefined, saveLabel: "Save" });
        if (!target) return undefined;
        await vscode.workspace.fs.writeFile(target, new TextEncoder().encode(content));
        return target.toString();
      }
    },
    now: () => new Date()
  };
}


// ---------------------------------------------------------------------------
// Output actions
// ---------------------------------------------------------------------------

const LANGUAGE_IDS: Record<string, string> = {
  dockerfile: "dockerfile", yaml: "yaml", json: "json", jsonl: "jsonl", python: "python", typescript: "typescript", javascript: "javascript",
  shell: "shellscript", sql: "sql", markdown: "markdown", go: "go", java: "java", groovy: "groovy", nginx: "nginx", terraform: "terraform",
  dotenv: "dotenv", properties: "properties", csv: "csv", tsv: "tsv", diff: "diff", log: "log", ignore: "ignore", helm: "helm", http: "http", text: "plaintext",
  tsx: "typescriptreact", jsx: "javascriptreact", dart: "dart", kotlin: "kotlin", swift: "swift", xml: "xml", html: "html", css: "css", graphql: "graphql",
  php: "php", ruby: "ruby", prisma: "prisma"
};

function editorLanguage(language: unknown): string {
  return (typeof language === "string" && LANGUAGE_IDS[language]) || "plaintext";
}

const EXTENSIONS: Record<string, string> = {
  typescript: "ts", javascript: "js", tsx: "tsx", jsx: "jsx", json: "json", jsonl: "jsonl", yaml: "yaml", python: "py", shell: "sh", sql: "sql",
  markdown: "md", go: "go", java: "java", kotlin: "kt", swift: "swift", dart: "dart", xml: "xml", html: "html", css: "css", graphql: "graphql",
  dockerfile: "Dockerfile", nginx: "conf", terraform: "tf", dotenv: "env", properties: "properties", csv: "csv", tsv: "tsv", diff: "diff",
  http: "http", php: "php", ruby: "rb", groovy: "gradle", prisma: "prisma", ignore: "gitignore", log: "log", text: "txt"
};

/** "Save as…": the user picks the location, so any path they choose is allowed. */
async function saveAs(text: string, language: string | undefined, suggested: string): Promise<string | undefined> {
  const ext = (language && EXTENSIONS[language]) || "txt";
  const base = suggested.split(/[\\/]/).pop()!.replace(/[^\w.@ -]+/g, " ").replace(/\s+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80) || "output";
  const name = /\.[A-Za-z0-9]{1,12}$/.test(base) || base === "Dockerfile" ? base : `${base}.${ext}`;
  const root = workspaceRoot();
  const target = await vscode.window.showSaveDialog({
    defaultUri: root ? vscode.Uri.joinPath(root, name) : undefined,
    saveLabel: "Save"
  });
  if (!target) return undefined;
  await vscode.workspace.fs.writeFile(target, new TextEncoder().encode(text));
  return target.toString();
}

async function insertAtCursor(text: string, language?: string): Promise<void> {
  const editor = lastEditor && !lastEditor.document.isClosed ? lastEditor : undefined;
  if (!editor || !canWriteResource(editor.document.uri)) {
    const document = await vscode.workspace.openTextDocument({ content: text, language: editorLanguage(language) });
    await vscode.window.showTextDocument(document, { preview: false });
    return;
  }
  const shown = await vscode.window.showTextDocument(editor.document, { viewColumn: editor.viewColumn, preserveFocus: false });
  await shown.edit(builder => { for (const selection of shown.selections) builder.replace(selection, text); });
}

async function writeFiles(files: GeneratedFile[]): Promise<{ kind: "success" | "warning" | "error"; text: string; written: number }> {
  const root = workspaceRoot();
  if (!root) return { kind: "error", text: "Open a folder first: files are written into the workspace.", written: 0 };
  if (!canWriteResource(root)) return { kind: "warning", text: "This repository is read-only. Copy the generated files or open them in an editor instead.", written: 0 };
  const targets: Array<{ file: GeneratedFile; uri: vscode.Uri; exists: boolean }> = [];
  for (const file of files) {
    const safe = safeRelativePath(file.path);
    if (!safe) return { kind: "error", text: `Refused to write "${file.path}": only paths inside the workspace are allowed.`, written: 0 };
    const uri = vscode.Uri.joinPath(root, ...safe.split("/"));
    let exists = false;
    try { await vscode.workspace.fs.stat(uri); exists = true; } catch { /* new file */ }
    targets.push({ file: { ...file, path: safe }, uri, exists });
  }
  const overwrite = targets.filter(t => t.exists && t.file.mode !== "append");
  if (overwrite.length) {
    const list = overwrite.slice(0, 8).map(t => t.file.path).join("\n");
    const ok = await confirmAction(`${overwrite.length === 1 ? "This file already exists" : `${overwrite.length} files already exist`}:\n${list}${overwrite.length > 8 ? "\n…" : ""}\n\nOverwrite?`, "Overwrite");
    if (!ok) return { kind: "warning", text: "Nothing was written.", written: 0 };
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
