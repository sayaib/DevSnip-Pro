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
exports.openShared = void 0;
const vscode = __importStar(require("vscode"));
const path_1 = require("path");
const crypto_1 = require("crypto");
const webview_ui_1 = require("../utils/webview-ui");
const service_1 = require("../theme/service");
const transfers_1 = require("./transfers");
const connection_1 = require("./connection");
const lan_1 = require("./lan");
const sessionKey = "shared.active.v2";
const digest = (data) => (0, crypto_1.createHash)("sha256").update(data).digest("hex");
async function share(client, folder, report, storage) {
    const room = client.room;
    const selection = await vscode.window.showOpenDialog({ canSelectFiles: !folder, canSelectFolders: folder, canSelectMany: !folder, openLabel: "Review for sharing" });
    if (!selection?.length)
        return;
    const syncKey = "shared.revisions." + digest(Buffer.from(client.url + "/" + room));
    const baseline = storage.get(syncKey, {});
    const files = [];
    let skipped = 0;
    let total = 0;
    const visit = async (uri, path) => {
        const stat = await vscode.workspace.fs.stat(uri);
        if (stat.type === vscode.FileType.Directory && folder) {
            for (const [name, type] of await vscode.workspace.fs.readDirectory(uri)) {
                if (name.startsWith(".") || /^(node_modules|dist|build|out|coverage|vendor|target|__pycache__)$/i.test(name)
                    || /\.(pem|key|p12|pfx|jks|keystore|sqlite|kdbx)$/i.test(name) || /^id_(rsa|ed25519)/i.test(name) || type & vscode.FileType.SymbolicLink) {
                    skipped++;
                    continue;
                }
                await visit(vscode.Uri.joinPath(uri, name), path + "/" + name);
            }
        }
        else if (stat.type === vscode.FileType.File && stat.size <= connection_1.maxFile) {
            const normalized = path.normalize("NFC");
            files.push({ uri, path: normalized, revision: client.files.get(normalized)?.revision ?? null });
            total += stat.size;
            if (files.length > 10000)
                throw new Error("Select a smaller folder. Each workspace supports 10,000 files.");
        }
        else
            skipped++;
    };
    for (const uri of selection) {
        const name = (0, path_1.basename)(uri.path);
        if (!name || (folder && name.startsWith(".")))
            throw new Error("Choose a visible project folder.");
        await visit(uri, name);
    }
    if (!files.length)
        throw new Error("No eligible files. Check permissions, exclusions and the 300 MiB per-file limit.");
    const updates = files.filter(item => item.revision).length;
    const confirmed = await (0, webview_ui_1.confirmAction)(`Share ${files.length} files (${(total / 1048576).toFixed(1)} MiB) with all workspace members?\n${updates} existing paths may be updated. Skipped ${skipped} entries. Check for credentials before sharing.\n\n${files.slice(0, 8).map(item => item.path).join("\n")}${files.length > 8 ? "\n…" : ""}`, "Share Files");
    if (!confirmed)
        return;
    let sent = 0;
    let unchanged = 0;
    let declined = 0;
    const failures = [];
    for (const [i, item] of files.entries()) {
        if (client.room !== room || !client.online)
            break;
        report({ type: "progress", text: `Checking ${i + 1} of ${files.length} · ${item.path}` });
        try {
            const file = await (0, transfers_1.prepareFile)(item.uri);
            const current = client.files.get(item.path);
            const source = digest(Buffer.from(item.uri.toString()));
            if (current && current.digest === file.digest) {
                baseline[source] = current.revision;
                unchanged++;
                continue;
            }
            if (baseline[source] && baseline[source] !== item.revision) {
                if (!await (0, webview_ui_1.confirmAction)(`${item.path} changed remotely since your last upload. Replace the shared version with this local copy?`, "Replace File")) {
                    declined++;
                    continue;
                }
            }
            const result = await (0, transfers_1.uploadFile)(client, room, item, file);
            if (!result.revision || result.path !== item.path)
                throw new Error("Unverified upload. Check the shared file.");
            baseline[source] = result.revision;
            sent++;
            if (files.length > 80)
                await new Promise(resolve => setTimeout(resolve, 25));
        }
        catch (error) {
            if (error instanceof vscode.CancellationError)
                break;
            failures.push(item.path + " · " + error.message);
            if (!client.online)
                break;
        }
    }
    await storage.update(syncKey, baseline);
    const result = `Shared ${sent} · Unchanged ${unchanged} · Skipped ${skipped + declined} · Failed ${failures.length} · Remaining ${files.length - sent - unchanged - declined - failures.length}`;
    report({ type: failures.length ? "error" : "notice", text: [result, ...failures.slice(0, 3)].join("\n") });
}
function openShared(context) {
    const media = vscode.Uri.joinPath(context.extensionUri, "media");
    const icons = vscode.Uri.joinPath(context.extensionUri, "node_modules", "@vscode", "codicons", "dist");
    const { panel, created } = (0, webview_ui_1.openToolPanel)("devsnip.shared", "Shared Workspace", {
        enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [media, icons]
    });
    if (!created)
        return;
    const view = panel.webview;
    const post = (message) => (0, webview_ui_1.safePostMessage)(panel, message);
    let client;
    let disposed = false;
    let busy = false;
    const configured = context.extension?.packageJSON?.workspaceRelay || process.env.DEVSNIP_WORKSPACE_RELAY;
    let host;
    let session;
    let discovery;
    let storageQueue = Promise.resolve();
    function persist(active) {
        const value = active && JSON.stringify(active);
        storageQueue = storageQueue.then(async () => {
            if (value)
                await context.secrets.store(sessionKey, value);
            else
                await context.secrets.delete(sessionKey);
        }).catch(() => post({ type: "error", text: "Could not update the saved workspace session." }));
        return storageQueue;
    }
    function stop() {
        discovery?.abort();
        discovery = undefined;
        if (client) {
            client.room = "";
            client.dispose();
        }
        client = undefined;
        host?.dispose();
        host = undefined;
        session = undefined;
    }
    async function start(active) {
        stop();
        session = active;
        discovery = new AbortController();
        post({ type: "status", state: "Connecting" });
        try {
            const local = active.password.startsWith("L-");
            if (local && active.action === "create") {
                const started = await (0, lan_1.hostWorkspace)(active.password, active.key);
                if (session !== active || disposed) {
                    started.dispose();
                    return;
                }
                host = started;
            }
            const target = host?.target ?? (local ? await (0, lan_1.findWorkspace)(active.password, discovery?.signal) : { url: (0, connection_1.endpoint)(active.relay), ca: undefined });
            if (disposed || session !== active)
                return;
            const notify = (event) => {
                if (session !== active || disposed)
                    return;
                if (event.type === "rotated" && event.password) {
                    active.password = event.password;
                    host?.rotate(active.password);
                }
                if (event.type === "snapshot" || event.type === "rotated") {
                    post({ type: "password", password: active.password, local });
                    if (!local)
                        void persist(active);
                    if (event.type === "rotated")
                        return;
                }
                if (event.state === "Disconnected") {
                    stop();
                    if (!local)
                        void persist();
                }
                post(event);
            };
            client = new connection_1.Connection(target.url, active.key, notify, () => { }, "", {
                action: active.action, workspaceId: active.workspaceId, password: active.password, ca: target.ca,
                rediscover: local && !host ? () => (0, lan_1.findWorkspace)(active.password, discovery?.signal) : undefined
            });
            client.connect();
        }
        catch (error) {
            if (disposed || session !== active)
                return;
            stop();
            post({ type: "status", state: "Disconnected" });
            throw error;
        }
    }
    const subscription = view.onDidReceiveMessage(async (msg) => {
        if (!msg || typeof msg.op !== "string")
            return;
        if (busy && msg.op === "leave" && session && !client) {
            stop();
            post({ type: "logout" });
            return;
        }
        if (busy)
            return;
        busy = true;
        try {
            const op = msg.op;
            if (op === "ready") {
                let active;
                let saved;
                try {
                    saved = await context.secrets.get(sessionKey);
                    if (!saved) {
                        post({ type: "status", state: "Disconnected" });
                        return;
                    }
                    active = JSON.parse(saved);
                    if (!/^R-[\w-]{22}$/.test(active.password) || !/^[\w-]{43}$/.test(active.key)
                        || !["join", "create"].includes(active.action) || !active.relay)
                        throw new Error();
                    if (active.workspaceId !== undefined && (active.action !== "join" || !/^[A-F0-9]{8}$/i.test(active.workspaceId)))
                        throw new Error();
                    (0, connection_1.endpoint)(active.relay);
                }
                catch {
                    if (saved)
                        await persist();
                    post({ type: "status", state: "Disconnected", error: "Could not restore the saved session. Create or join a workspace." });
                    return;
                }
                await start(active);
                return;
            }
            if (op === "create" || op === "join") {
                if (session)
                    return;
                const password = op === "create"
                    ? (configured ? "R-" : "L-") + (0, crypto_1.randomBytes)(16).toString("base64url")
                    : String(msg.code).trim();
                if (!/^[LR]-[\w-]{22}$/.test(password))
                    throw new Error("Check the workspace password and try again.");
                if (password.startsWith("R-") && !configured)
                    throw new Error("This workspace uses a hosted relay. Install the same team build as the host.");
                const workspaceId = op === "join" && msg.workspaceId !== undefined ? String(msg.workspaceId).trim().toUpperCase() : undefined;
                if (workspaceId !== undefined && !/^[A-F0-9]{8}$/.test(workspaceId))
                    throw new Error("Enter the eight-character workspace ID.");
                await start({ action: op, password, workspaceId, key: (0, crypto_1.randomBytes)(32).toString("base64url"), relay: configured || "" });
                return;
            }
            if (op === "leave") {
                if (client?.online && client.room)
                    await client.call("leave", {});
                else if (session?.action === "create" && !host && client?.room)
                    throw new Error("Reconnect to close this workspace and expire its password.");
                stop();
                await persist();
                post({ type: "logout" });
                return;
            }
            if (!client || !session)
                throw new Error("Create or join a workspace first.");
            if (op === "retry") {
                client.connect();
                return;
            }
            if (op === "copyId" && client.room) {
                await vscode.env.clipboard.writeText(client.room.slice(0, 8).toUpperCase());
                post({ type: "notice", text: "Workspace ID copied" });
                return;
            }
            if (op === "copyPassword") {
                await vscode.env.clipboard.writeText(session.password);
                post({ type: "notice", text: "Workspace password copied" });
                return;
            }
            if (!client.room || msg.room !== client.room)
                throw new Error("Workspace connection changed. Try again.");
            const room = client.room;
            if (op === "share" || op === "folder")
                await share(client, op === "folder", post, context.globalState);
            else if (op === "role") {
                if (await (0, webview_ui_1.confirmAction)(`Change access for ${msg.name} to “${msg.role}”?`, "Confirm"))
                    await client.call(op, { room, user: msg.user, role: msg.role });
            }
            else if (op === "delete") {
                if (await (0, webview_ui_1.confirmAction)(`Delete ${msg.path} for everyone in this workspace?`, "Delete File"))
                    await client.call(op, { room, path: msg.path, revision: msg.revision });
            }
            else if (op === "chat" || op === "snippet") {
                await client.call(op, { body: msg.body });
                post({ type: "sent", room, kind: op, body: msg.body });
            }
            else if (op === "read" || op === "download" || op === "refresh") {
                const info = client.files.get(msg.path);
                if (info && info.bytes > transfers_1.singleMessage) {
                    if (op !== "download")
                        throw new Error("Use Download for files above 2 MiB.");
                    await (0, transfers_1.downloadFile)(client, room, info);
                    return;
                }
                const file = await client.call("read", { path: msg.path });
                if (typeof file.data !== "string" || file.path !== msg.path || !file.revision)
                    throw new Error("Invalid file response.");
                const data = Buffer.from(file.data, "base64");
                if (data.length !== file.bytes || data.length > connection_1.maxFile || digest(data) !== file.digest)
                    throw new Error("File verification failed. Retry the download.");
                if (op === "download") {
                    const dest = await vscode.window.showSaveDialog({ saveLabel: "Save a copy" });
                    if (dest)
                        await vscode.workspace.fs.writeFile(dest, data);
                }
                else {
                    if (data.length > 2097152 || data.includes(0) || !Buffer.from(data.toString()).equals(data))
                        throw new Error("Use Download for binary files or text above 2 MiB.");
                    post({ type: op === "refresh" ? "refresh" : "document", path: msg.path, room, revision: file.revision, text: data.toString() });
                }
            }
            else if (op === "write" && typeof msg.text === "string") {
                if (Buffer.byteLength(msg.text) > 2097152)
                    throw new Error("Editor limit is 2 MiB. Share the file from disk instead.");
                const saved = await client.call(op, { path: msg.path, data: Buffer.from(msg.text).toString("base64"), revision: msg.revision });
                if (!saved.revision || saved.path !== msg.path)
                    throw new Error("Save could not be verified. Refresh the workspace.");
                post({ type: "saved", revision: saved.revision, room, path: msg.path, text: msg.text });
            }
        }
        catch (error) {
            if (!(error instanceof vscode.CancellationError))
                post({ type: "error", text: error instanceof Error ? error.message : String(error) });
        }
        finally {
            busy = false;
            post({ type: "done" });
        }
    });
    panel.onDidDispose(() => { disposed = true; subscription.dispose(); stop(); });
    const nonce = (0, webview_ui_1.getNonce)();
    const asset = (root, name) => view.asWebviewUri(vscode.Uri.joinPath(root, name));
    (0, service_1.setWebviewHtml)(view, `<!doctype html><html lang="en"><head><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${view.cspSource} 'nonce-${nonce}'; font-src ${view.cspSource}; script-src 'nonce-${nonce}'">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <link rel="stylesheet" href="${asset(icons, "codicon.css")}"><link rel="stylesheet" href="${asset(media, "shared.css")}">
    </head><body><main id="app"></main><div id="feedback" role="status" aria-live="polite"></div>
    <script nonce="${nonce}" src="${asset(media, "shared.js")}"></script></body></html>`);
}
exports.openShared = openShared;
//# sourceMappingURL=panel.js.map