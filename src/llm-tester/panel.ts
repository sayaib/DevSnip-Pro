import * as vscode from "vscode";
import { noteToolRun } from "../onboarding/activation";
import { setWebviewHtml } from "../theme/service";
import { openToolPanel } from "../utils/webview-ui";
import { adapterFor, adapters, connectionBase, ProviderAdapter } from "./adapters";
import { connectionInput, InputError, playgroundInput, redact, validateHeaders } from "./input";
import { exportHistory, selectHistory } from "./ledger";
import { deadline, Transport } from "./net";
import { renderPage } from "./page";
import { Discovery, fingerprint, HISTORY_LIMIT, historyEntry, runRequest } from "./session";
import { Connection, Credentials, HistoryRow, Snapshot } from "./types";
import { object, string } from "./values";

const HISTORY_KEY = "llmTester.history.v1";
const REFRESH_KEY = "llmTester.refreshSeconds";
const WATCH_INTERVALS = [0, 60, 300, 900];
const transport = new Transport();
let historyWrite = Promise.resolve();

function keyName(provider: ProviderAdapter, connection: Connection, admin: boolean): string {
  const scoped = provider.configure === "azure" || provider.configure === "endpoint"
    ? "." + fingerprint({ provider: provider.id, endpoint: connectionBase(provider, connection) }) : "";
  return "devsnip.llm." + provider.id + scoped + (admin ? ".admin" : ".key");
}

function readHistory(context: vscode.ExtensionContext): HistoryRow[] {
  return context.globalState.get<HistoryRow[]>(HISTORY_KEY, []);
}

export async function openLlmTester(context: vscode.ExtensionContext): Promise<void> {
  const media = vscode.Uri.joinPath(context.extensionUri, "media");
  const { panel, created } = openToolPanel("devsnip.tool.ai.llm-tester", "LLM API Tester", {
    enableScripts: true, localResourceRoots: [media], retainContextWhenHidden: true
  });
  if (!created) return;
  const discovery = new Discovery(transport);
  let connection: Connection = { provider: "openai" };
  let snapshot: Snapshot | undefined;
  let refreshing: AbortController | undefined;
  let request: AbortController | undefined;
  let detail: AbortController | undefined;
  let custom: Record<string, string> = {};
  let generation = 0;
  let prompting = false;
  let closed = false;
  let interval: NodeJS.Timeout | undefined;
  let refreshSeconds = context.globalState.get(REFRESH_KEY, 0);
  if (!WATCH_INTERVALS.includes(refreshSeconds)) refreshSeconds = 0;

  function post(type: string, fields: object = {}): void {
    if (!closed) void panel.webview.postMessage({ type, ...fields }).then(undefined, () => undefined);
  }

  async function credentials(provider: ProviderAdapter, config: Connection): Promise<Credentials> {
    const key = await context.secrets.get(keyName(provider, config, false)) ??
      (provider.id === "bedrock" && config.profile ? undefined : provider.environment.map(name => process.env[name]?.trim()).find(Boolean));
    const admin = provider.admin ? await context.secrets.get(keyName(provider, config, true)) : undefined;
    return { key, admin };
  }

  function cancelMetadata(): void {
    refreshing?.abort();
    detail?.abort();
    refreshing = undefined;
    detail = undefined;
  }

  async function refresh(force: boolean): Promise<void> {
    refreshing?.abort();
    const controller = refreshing = new AbortController();
    const config = connection;
    const provider = adapterFor(config.provider);
    let creds: Credentials = {};
    post("connecting");
    const timeout = deadline(controller.signal, 40_000);
    try {
      creds = await credentials(provider, config);
      if (controller.signal.aborted) return;
      if (!creds.key && !provider.optionalKey) {
        snapshot = undefined;
        post("connection", { status: "Set an API key to connect.", state: "idle" });
        return;
      }
      const result = await discovery.refresh(provider, config, creds, timeout.signal, force);
      if (controller.signal.aborted) return;
      snapshot = redact(result, [creds.key ?? "", creds.admin ?? ""]);
      post("connection", { snapshot, state: snapshot.catalog.status,
        status: snapshot.catalog.status === "live" ? "Model catalog connected" : snapshot.catalog.status === "cached" ? "Showing cached model data" : "Model discovery needs attention" });
    } catch (error) {
      if (!controller.signal.aborted) post("connection", { snapshot,
        status: error instanceof Error && error.name !== "TimeoutError"
          ? redact(error.message, [creds.key ?? "", creds.admin ?? ""]).slice(0, 1000) : "The metadata request timed out.", state: "unavailable" });
    } finally {
      timeout.dispose();
      if (refreshing === controller) refreshing = undefined;
    }
  }

  function schedule(): void {
    if (interval) clearInterval(interval);
    interval = refreshSeconds ? setInterval(() => {
      if (panel.visible && !refreshing && !prompting) void refresh(true);
    }, refreshSeconds * 1000) : undefined;
  }

  async function prompt(kind: "key" | "admin" | "headers" | "clear"): Promise<void> {
    if (prompting) return;
    const config = connection;
    const token = generation;
    const provider = adapterFor(config.provider);
    if (kind === "admin" && !provider.admin) return;
    if (kind !== "headers" && (provider.configure === "azure" || provider.configure === "endpoint")) {
      try { connectionBase(provider, config); } catch (error) {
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
        if (!choice) return;
        await context.secrets.delete(keyName(provider, config, choice !== "API key"));
      } else {
        const label = kind === "admin" ? provider.admin! : kind === "headers" ? "Custom request headers (JSON object)" : provider.name + " API key";
        const value = await vscode.window.showInputBox({ title: label, password: true, ignoreFocusOut: true,
          prompt: kind === "headers" ? 'Enter a JSON object of headers for this connection. Use {} to clear it.' : "The credential is stored in VS Code SecretStorage.",
          validateInput: value => value.length > 16_000 ? "The input is too long." :
            kind !== "headers" && (!value.trim() || /[^\x21-\x7e]/.test(value.trim())) ? "Enter a single-line credential without spaces." : undefined });
        if (value === undefined || closed) return;
        if (kind === "headers") {
          if (token === generation) {
            custom = validateHeaders(value);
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
    } finally {
      prompting = false;
    }
  }

  async function send(input: unknown): Promise<void> {
    if (request) return;
    const values = playgroundInput(input);
    const provider = adapterFor(connection.provider);
    const config = connection;
    const headers = custom;
    const model = snapshot?.catalog.value?.find(entry => entry.id === values.model);
    const token = generation;
    const controller = request = new AbortController();
    post("running");
    try {
      const creds = await credentials(provider, config);
      controller.signal.throwIfAborted();
      const result = await runRequest(transport, provider, config, creds, values, model, headers, controller.signal, {
        preview: preview => { if (token === generation) post("preview", { preview }); },
        progress: text => { if (token === generation) post("progress", { text }); }
      });
      if (token === generation) post("result", { result });
      if (result.sent) {
        historyWrite = historyWrite.catch(() => undefined).then(() =>
          context.globalState.update(HISTORY_KEY, [historyEntry(result), ...readHistory(context)].slice(0, HISTORY_LIMIT)));
        await historyWrite;
        post("history", { history: readHistory(context) });
      }
      noteToolRun("ai", result.outcome === "success" ? "success" : "error");
    } finally {
      if (request === controller) request = undefined;
      post("runEnded");
    }
  }

  async function modelDetails(id: string): Promise<void> {
    detail?.abort();
    const provider = adapterFor(connection.provider);
    const model = snapshot?.catalog.value?.find(item => item.id === id);
    if (!provider.details || !model) return;
    const controller = detail = new AbortController();
    const config = connection;
    const creds = await credentials(provider, config);
    const timeout = deadline(controller.signal, 12_000);
    try {
      const value = await provider.details(config, creds, model, transport, timeout.signal);
      if (!controller.signal.aborted) post("modelDetails", { model: redact(value, [creds.key ?? "", creds.admin ?? ""]),
        source: connectionBase(provider, config) + "/api/show", refreshedAt: new Date().toISOString() });
    } catch {
      if (!controller.signal.aborted) post("notice", { text: "Ollama model details could not be loaded." });
    } finally {
      timeout.dispose();
    }
  }

  async function handle(message: unknown): Promise<void> {
    const data = object(message);
    switch (data.type) {
      case "ready":
        post("init", { history: readHistory(context), refreshSeconds });
        await refresh(false);
        schedule();
        break;
      case "connection": {
        const next = connectionInput(data.connection);
        adapterFor(next.provider);
        if (fingerprint(next) !== fingerprint(connection)) {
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
      case "key": case "admin": case "headers": case "clear":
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
        if (typeof data.id === "string") await modelDetails(data.id);
        break;
      case "send":
        try { await send(data.input); } catch (error) {
          if (error instanceof InputError) post("inputError", { text: error.message });
          else throw error;
        }
        break;
      case "cancel":
        request?.abort();
        break;
      case "export": {
        const format = data.format === "csv" ? "csv" : "json";
        const query = object(data.query);
        const filtered = selectHistory(readHistory(context), { provider: string(query.provider), model: string(query.model), outcome: string(query.outcome) },
          typeof query.after === "number" ? query.after : 0);
        const target = await vscode.window.showSaveDialog({
          defaultUri: vscode.Uri.file("devsnip-llm-history." + format),
          filters: { [format.toUpperCase()]: [format] }, saveLabel: "Export history"
        });
        if (!target) return;
        await vscode.workspace.fs.writeFile(target, Buffer.from(exportHistory(filtered, format)));
        post("notice", { text: "Exported " + filtered.length + " request records." });
        break;
      }
    }
  }

  const subscription = panel.webview.onDidReceiveMessage(message => {
    void handle(message).catch(error => post("notice", {
      text: error instanceof InputError ? error.message : "The action could not be completed. Check connection settings and try again.",
      error: true
    }));
  });
  panel.onDidDispose(() => {
    closed = true;
    cancelMetadata();
    request?.abort();
    if (interval) clearInterval(interval);
    subscription.dispose();
  });
  setWebviewHtml(panel.webview, renderPage(panel.webview.cspSource,
    panel.webview.asWebviewUri(vscode.Uri.joinPath(media, "llm-tester.js")).toString(),
    panel.webview.asWebviewUri(vscode.Uri.joinPath(media, "llm-tester.css")).toString(),
    adapters.map(({ id, name, base, admin, configure, pricing }) => ({ id, name, base, admin, configure, pricing }))));
}
