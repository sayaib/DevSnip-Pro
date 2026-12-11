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
exports.openLlmTester = void 0;
const vscode = __importStar(require("vscode"));
const activation_1 = require("../onboarding/activation");
const service_1 = require("../theme/service");
const webview_ui_1 = require("../utils/webview-ui");
const adapters_1 = require("./adapters");
const input_1 = require("./input");
const ledger_1 = require("./ledger");
const net_1 = require("./net");
const page_1 = require("./page");
const session_1 = require("./session");
const values_1 = require("./values");
const HISTORY_KEY = "llmTester.history.v1";
const REFRESH_KEY = "llmTester.refreshSeconds";
const WATCH_INTERVALS = [0, 60, 300, 900];
const transport = new net_1.Transport();
let historyWrite = Promise.resolve();
function keyName(provider, connection, admin) {
    const scoped = provider.configure === "azure" || provider.configure === "endpoint"
        ? "." + (0, session_1.fingerprint)({ provider: provider.id, endpoint: (0, adapters_1.connectionBase)(provider, connection) }) : "";
    return "devsnip.llm." + provider.id + scoped + (admin ? ".admin" : ".key");
}
function readHistory(context) {
    return context.globalState.get(HISTORY_KEY, []);
}
async function openLlmTester(context) {
    const media = vscode.Uri.joinPath(context.extensionUri, "media");
    const { panel, created } = (0, webview_ui_1.openToolPanel)("devsnip.tool.ai.llm-tester", "LLM API Tester", {
        enableScripts: true, localResourceRoots: [media], retainContextWhenHidden: true
    });
    if (!created)
        return;
    const discovery = new session_1.Discovery(transport);
    let connection = { provider: "openai" };
    let snapshot;
    let refreshing;
    let request;
    let detail;
    let custom = {};
    let generation = 0;
    let prompting = false;
    let closed = false;
    let interval;
    let refreshSeconds = context.globalState.get(REFRESH_KEY, 0);
    if (!WATCH_INTERVALS.includes(refreshSeconds))
        refreshSeconds = 0;
    function post(type, fields = {}) {
        if (!closed)
            void panel.webview.postMessage({ type, ...fields }).then(undefined, () => undefined);
    }
    async function credentials(provider, config) {
        const key = await context.secrets.get(keyName(provider, config, false)) ??
            (provider.id === "bedrock" && config.profile ? undefined : provider.environment.map(name => process.env[name]?.trim()).find(Boolean));
        const admin = provider.admin ? await context.secrets.get(keyName(provider, config, true)) : undefined;
        return { key, admin };
    }
    function cancelMetadata() {
        refreshing?.abort();
        detail?.abort();
        refreshing = undefined;
        detail = undefined;
    }
    async function refresh(force) {
        refreshing?.abort();
        const controller = refreshing = new AbortController();
        const config = connection;
        const provider = (0, adapters_1.adapterFor)(config.provider);
        let creds = {};
        post("connecting");
        const timeout = (0, net_1.deadline)(controller.signal, 40000);
        try {
            creds = await credentials(provider, config);
            if (controller.signal.aborted)
                return;
            if (!creds.key && !provider.optionalKey) {
                snapshot = undefined;
                post("connection", { status: "Set an API key to connect.", state: "idle" });
                return;
            }
            const result = await discovery.refresh(provider, config, creds, timeout.signal, force);
            if (controller.signal.aborted)
                return;
            snapshot = (0, input_1.redact)(result, [creds.key ?? "", creds.admin ?? ""]);
            post("connection", { snapshot, state: snapshot.catalog.status,
                status: snapshot.catalog.status === "live" ? "Model catalog connected" : snapshot.catalog.status === "cached" ? "Showing cached model data" : "Model discovery needs attention" });
        }
        catch (error) {
            if (!controller.signal.aborted)
                post("connection", { snapshot,
                    status: error instanceof Error && error.name !== "TimeoutError"
                        ? (0, input_1.redact)(error.message, [creds.key ?? "", creds.admin ?? ""]).slice(0, 1000) : "The metadata request timed out.", state: "unavailable" });
        }
        finally {
            timeout.dispose();
            if (refreshing === controller)
                refreshing = undefined;
        }
    }
    function schedule() {
        if (interval)
            clearInterval(interval);
        interval = refreshSeconds ? setInterval(() => {
            if (panel.visible && !refreshing && !prompting)
                void refresh(true);
        }, refreshSeconds * 1000) : undefined;
    }
    async function prompt(kind) {
        if (prompting)
            return;
        const config = connection;
        const token = generation;
        const provider = (0, adapters_1.adapterFor)(config.provider);
        if (kind === "admin" && !provider.admin)
            return;
        if (kind !== "headers" && (provider.configure === "azure" || provider.configure === "endpoint")) {
            try {
                (0, adapters_1.connectionBase)(provider, config);
            }
            catch (error) {
                post("notice", { text: error instanceof Error ? error.message : "Enter the connection URL first.", error: true });
                return;
            }
        }
        prompting = true;
        try {
            if (kind === "clear") {
                const choice = await vscode.window.showQuickPick(provider.admin ? ["API key", provider.admin] : ["API key"], {
                    placeHolder: "Remove a stored credential for " + provider.name
                });
                if (!choice)
                    return;
                await context.secrets.delete(keyName(provider, config, choice !== "API key"));
            }
            else {
                const label = kind === "admin" ? provider.admin : kind === "headers" ? "Custom request headers (JSON object)" : provider.name + " API key";
                const value = await vscode.window.showInputBox({ title: label, password: true, ignoreFocusOut: true,
                    prompt: kind === "headers" ? 'Enter a JSON object of headers for this connection. Use {} to clear it.' : "The credential is stored in VS Code SecretStorage.",
                    validateInput: value => value.length > 16000 ? "The input is too long." :
                        kind !== "headers" && (!value.trim() || /[^\x21-\x7e]/.test(value.trim())) ? "Enter a single-line credential without spaces." : undefined });
                if (value === undefined || closed)
                    return;
                if (kind === "headers") {
                    if (token === generation) {
                        custom = (0, input_1.validateHeaders)(value);
                        post("notice", { text: "Custom headers updated for this connection." });
                    }
                    return;
                }
                await context.secrets.store(keyName(provider, config, kind === "admin"), value.trim());
            }
            discovery.clear();
            if (token === generation && !closed) {
                snapshot = undefined;
                await refresh(true);
            }
        }
        finally {
            prompting = false;
        }
    }
    async function send(input) {
        if (request)
            return;
        const values = (0, input_1.playgroundInput)(input);
        const provider = (0, adapters_1.adapterFor)(connection.provider);
        const config = connection;
        const headers = custom;
        const model = snapshot?.catalog.value?.find(entry => entry.id === values.model);
        const token = generation;
        const controller = request = new AbortController();
        post("running");
        try {
            const creds = await credentials(provider, config);
            controller.signal.throwIfAborted();
            const result = await (0, session_1.runRequest)(transport, provider, config, creds, values, model, headers, controller.signal, {
                preview: preview => { if (token === generation)
                    post("preview", { preview }); },
                progress: text => { if (token === generation)
                    post("progress", { text }); }
            });
            if (token === generation)
                post("result", { result });
            if (result.sent) {
                historyWrite = historyWrite.catch(() => undefined).then(() => context.globalState.update(HISTORY_KEY, [(0, session_1.historyEntry)(result), ...readHistory(context)].slice(0, session_1.HISTORY_LIMIT)));
                await historyWrite;
                post("history", { history: readHistory(context) });
            }
            (0, activation_1.noteToolRun)("ai", result.outcome === "success" ? "success" : "error");
        }
        finally {
            if (request === controller)
                request = undefined;
            post("runEnded");
        }
    }
    async function modelDetails(id) {
        detail?.abort();
        const provider = (0, adapters_1.adapterFor)(connection.provider);
        const model = snapshot?.catalog.value?.find(item => item.id === id);
        if (!provider.details || !model)
            return;
        const controller = detail = new AbortController();
        const config = connection;
        const creds = await credentials(provider, config);
        const timeout = (0, net_1.deadline)(controller.signal, 12000);
        try {
            const value = await provider.details(config, creds, model, transport, timeout.signal);
            if (!controller.signal.aborted)
                post("modelDetails", { model: (0, input_1.redact)(value, [creds.key ?? "", creds.admin ?? ""]),
                    source: (0, adapters_1.connectionBase)(provider, config) + "/api/show", refreshedAt: new Date().toISOString() });
        }
        catch {
            if (!controller.signal.aborted)
                post("notice", { text: "Ollama model details could not be loaded." });
        }
        finally {
            timeout.dispose();
        }
    }
    async function handle(message) {
        const data = (0, values_1.object)(message);
        switch (data.type) {
            case "ready":
                post("init", { history: readHistory(context), refreshSeconds });
                await refresh(false);
                schedule();
                break;
            case "connection": {
                const next = (0, input_1.connectionInput)(data.connection);
                (0, adapters_1.adapterFor)(next.provider);
                if ((0, session_1.fingerprint)(next) !== (0, session_1.fingerprint)(connection)) {
                    connection = next;
                    generation++;
                    cancelMetadata();
                    snapshot = undefined;
                    custom = {};
                    request?.abort();
                }
                await refresh(false);
                break;
            }
            case "key":
            case "admin":
            case "headers":
            case "clear":
                await prompt(data.type);
                break;
            case "refresh":
                await refresh(true);
                break;
            case "cancel-refresh":
                cancelMetadata();
                post("connection", { snapshot, status: "Refresh cancelled", state: snapshot?.catalog.status });
                break;
            case "interval":
                if (typeof data.seconds === "number" && WATCH_INTERVALS.includes(data.seconds)) {
                    refreshSeconds = data.seconds;
                    schedule();
                    await context.globalState.update(REFRESH_KEY, refreshSeconds);
                }
                break;
            case "model":
                if (typeof data.id === "string")
                    await modelDetails(data.id);
                break;
            case "send":
                try {
                    await send(data.input);
                }
                catch (error) {
                    if (error instanceof input_1.InputError)
                        post("inputError", { text: error.message });
                    else
                        throw error;
                }
                break;
            case "cancel":
                request?.abort();
                break;
            case "export": {
                const format = data.format === "csv" ? "csv" : "json";
                const query = (0, values_1.object)(data.query);
                const filtered = (0, ledger_1.selectHistory)(readHistory(context), { provider: (0, values_1.string)(query.provider), model: (0, values_1.string)(query.model), outcome: (0, values_1.string)(query.outcome) }, typeof query.after === "number" ? query.after : 0);
                const target = await vscode.window.showSaveDialog({
                    defaultUri: vscode.Uri.file("devsnip-llm-history." + format),
                    filters: { [format.toUpperCase()]: [format] }, saveLabel: "Export history"
                });
                if (!target)
                    return;
                await vscode.workspace.fs.writeFile(target, Buffer.from((0, ledger_1.exportHistory)(filtered, format)));
                post("notice", { text: "Exported " + filtered.length + " request records." });
                break;
            }
        }
    }
    const subscription = panel.webview.onDidReceiveMessage(message => {
        void handle(message).catch(error => post("notice", {
            text: error instanceof input_1.InputError ? error.message : "The action could not be completed. Check connection settings and try again.",
            error: true
        }));
    });
    panel.onDidDispose(() => {
        closed = true;
        cancelMetadata();
        request?.abort();
        if (interval)
            clearInterval(interval);
        subscription.dispose();
    });
    (0, service_1.setWebviewHtml)(panel.webview, (0, page_1.renderPage)(panel.webview.cspSource, panel.webview.asWebviewUri(vscode.Uri.joinPath(media, "llm-tester.js")).toString(), panel.webview.asWebviewUri(vscode.Uri.joinPath(media, "llm-tester.css")).toString(), adapters_1.adapters.map(({ id, name, base, admin, configure, pricing }) => ({ id, name, base, admin, configure, pricing }))));
}
exports.openLlmTester = openLlmTester;
//# sourceMappingURL=panel.js.map