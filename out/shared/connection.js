"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.Connection = exports.maxFile = exports.endpoint = void 0;
const dgram_1 = require("dgram");
const os_1 = require("os");
// Only the Node host loads the WebSocket transport.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const WebSocketClient = require("ws");
function endpoint(raw) {
    const url = new URL(raw);
    const local = ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
    if ((url.protocol !== "wss:" && !(local && url.protocol === "ws:")) || url.username || url.password || url.search || url.hash) {
        throw new Error("Use wss:// with a trusted certificate. Plain ws:// is limited to loopback.");
    }
    return url.href;
}
exports.endpoint = endpoint;
exports.maxFile = 300 * 1048576;
function string(value) { return typeof value === "string" && value.length > 0; }
function file(value) {
    return value && string(value.path) && string(value.revision) && /^[a-f0-9]{64}$/.test(value.digest)
        && Number.isSafeInteger(value.bytes) && value.bytes >= 0 && value.bytes <= exports.maxFile;
}
function member(value) {
    return value && string(value.id) && string(value.name) && ["owner", "editor", "viewer", "pending"].includes(value.role);
}
function entry(value) {
    return value && Number.isSafeInteger(value.id) && string(value.author) && string(value.body) &&
        Number.isSafeInteger(value.at) && ["activity", "snippet", "chat"].includes(value.kind);
}
// LAN beacons carry only an ephemeral random identifier. Membership comes from the relay.
function discover(beacon, notify) {
    const group = "239.255.71.83";
    const port = 47831;
    const socket = (0, dgram_1.createSocket)({ type: "udp4", reuseAddr: true });
    const seen = new Map();
    let timer;
    let stopped = false;
    const close = () => {
        if (stopped)
            return;
        stopped = true;
        clearInterval(timer);
        try {
            socket.close();
        }
        catch { /* unavailable interface */ }
    };
    socket.on("error", close);
    socket.on("message", data => {
        if (data.length !== 43 || seen.size > 512)
            return;
        const id = data.toString();
        if (!seen.has(id))
            notify([...seen.keys(), id]);
        seen.set(id, Date.now());
    });
    socket.bind(port, () => {
        if (stopped)
            return;
        try {
            socket.setMulticastTTL(1);
        }
        catch {
            close();
            return;
        }
        const interfaces = new Set();
        function announce() {
            const active = Object.values((0, os_1.networkInterfaces)()).flat().filter(ip => ip && !ip.internal && ip.family === "IPv4");
            for (const ip of active) {
                if (!ip)
                    continue;
                try {
                    if (!interfaces.has(ip.address)) {
                        socket.addMembership(group, ip.address);
                        interfaces.add(ip.address);
                    }
                    socket.setMulticastInterface(ip.address);
                    socket.send(beacon, port, group, () => undefined);
                }
                catch {
                    interfaces.delete(ip.address);
                }
            }
            for (const [id, time] of seen)
                if (Date.now() - time > 26000)
                    seen.delete(id);
            notify([...seen.keys()]);
        }
        announce();
        timer = setInterval(announce, 10000);
    });
    return close;
}
class Connection {
    get online() { return this.authenticated; }
    constructor(url, key, post, remember, preferred = "", session) {
        this.url = url;
        this.key = key;
        this.post = post;
        this.remember = remember;
        this.preferred = preferred;
        this.session = session;
        this.sequence = 0;
        this.attempts = 0;
        this.pending = new Map();
        this.authenticated = false;
        this.room = "";
        this.files = new Map();
    }
    connect() {
        this.dispose();
        this.post({ type: "status", state: "Connecting", url: this.url });
        const tls = this.session?.ca ? { ca: this.session.ca, servername: "workspace.local" } : {};
        const socket = this.socket = new WebSocketClient(endpoint(this.url), { ...tls, handshakeTimeout: 10000, maxPayload: 24 * 1024 * 1024, perMessageDeflate: false });
        let reason = "Connection lost. Check Wi-Fi, VPN or firewall access to the relay.";
        let ping = 0;
        let refused = false;
        let throttled = false;
        socket.on("error", error => { reason = String(error.message).slice(0, 220); });
        socket.on("open", () => {
            if (this.socket !== socket)
                return;
            this.loginTimeout = setTimeout(() => {
                reason = "No sign-in response. Check that this is a DevSnip workspace relay.";
                socket.terminate();
            }, 12000);
            const login = this.session
                ? { op: this.session.workspaceId ? "joinById" : "start", workspaceId: this.session.workspaceId, action: this.session.action, password: this.session.password }
                : { op: "auth" };
            socket.send(JSON.stringify({ ...login, id: 0, key: this.key }));
            const beat = () => {
                if (ping || socket.readyState !== 1)
                    return socket.terminate();
                ping = Date.now();
                socket.ping();
            };
            this.timer = setInterval(beat, 12000);
            beat();
        });
        socket.on("pong", () => {
            if (this.socket === socket)
                this.post({ type: "latency", ms: Date.now() - ping });
            ping = 0;
        });
        socket.on("message", data => {
            if (socket !== this.socket)
                return;
            try {
                const packet = JSON.parse(data.toString());
                if (packet.type === "reply" && packet.id === 0 && packet.error) {
                    throttled = packet.retry === true;
                    refused = !throttled;
                    reason = String(packet.error);
                    socket.terminate();
                    return;
                }
                this.receive(packet);
            }
            catch {
                reason = "Invalid relay response. Check the relay version.";
                socket.terminate();
            }
        });
        socket.on("close", code => {
            if (socket !== this.socket)
                return;
            this.dispose();
            if (refused || code === 4003 || code === 4001) {
                this.post({ type: "status", state: "Disconnected", url: this.url, error: refused ? reason : "Workspace closed or access expired." });
                return;
            }
            const delay = throttled ? 60000 : Math.min(30000, 1000 * 2 ** this.attempts++) + Math.random() * 500;
            this.post({ type: "status", state: "Offline", error: throttled ? reason : reason + " Retrying automatically.", url: this.url });
            this.retry = setTimeout(() => this.reconnect(), delay);
        });
    }
    async reconnect() {
        const retry = this.retry;
        if (this.session?.rediscover) {
            try {
                const target = await this.session.rediscover();
                if (retry !== this.retry)
                    return;
                // Only follow an address change when it is the original TLS host.
                if (target.ca === this.session.ca)
                    this.url = target.url;
            }
            catch {
                // A password rotation can hide the host from discovery. The existing
                // certificate and device credential still authenticate a returning member.
                if (retry !== this.retry)
                    return;
            }
        }
        this.connect();
    }
    receive(msg) {
        if (msg.type === "reply" && Number.isSafeInteger(msg.id)) {
            const task = this.pending.get(msg.id);
            this.pending.delete(msg.id);
            if (msg.error)
                task?.reject(new Error(String(msg.error)));
            else
                task?.resolve(msg.result ?? {});
            return;
        }
        if (msg.type === "directory" && string(msg.user.id) && string(msg.user.name) && Array.isArray(msg.rooms) &&
            msg.rooms.every(member) && /^[\w-]{43}$/.test(msg.beacon)) {
            const first = !this.authenticated;
            clearTimeout(this.loginTimeout);
            this.authenticated = true;
            this.attempts = 0;
            if (first)
                this.endDiscovery = discover(msg.beacon, peers => this.post({ type: "lan", peers }));
            const available = msg.rooms.filter(room => room.role !== "pending");
            if (!available.some(room => room.id === this.room)) {
                this.room = "";
                this.files.clear();
            }
            this.post({ type: "status", state: "Online", url: this.url });
            this.post(msg);
            if (first && !this.session && available.length) {
                const room = available.find(item => item.id === this.preferred) ?? available[0];
                void this.call("open", { room: room.id }).catch(error => this.post({ type: "error", text: error.message }));
            }
            return;
        }
        if (!this.authenticated || !string(msg.room))
            throw Error();
        if (msg.type === "request")
            return this.post(msg);
        if (msg.type === "snapshot" && msg.files.every(file) && msg.members.every(member) && msg.events.every(entry)) {
            this.room = this.preferred = msg.room;
            this.remember(msg.room);
            this.files = new Map(msg.files.map(item => [item.path, item]));
        }
        else if (msg.room !== this.room)
            return;
        else if (msg.type === "rotated" && this.session && msg.password && /^[LR]-[\w-]{22}$/.test(msg.password)) {
            this.session.password = msg.password;
        }
        else if (msg.type === "file" && file(msg.file))
            this.files.set(msg.file.path, msg.file);
        else if (msg.type === "deleted" && string(msg.path))
            this.files.delete(msg.path);
        else if (!(msg.type === "members" && msg.members.every(member)) && !(msg.type === "event" && entry(msg.event)))
            throw Error();
        this.post(msg);
    }
    call(op, payload) {
        const socket = this.socket;
        if (!socket || socket.readyState !== 1 || !this.authenticated)
            return Promise.reject(new Error("Reconnect before continuing."));
        const id = ++this.sequence;
        return new Promise((resolve, reject) => {
            const timeout = setTimeout(() => {
                this.pending.delete(id);
                reject(new Error("Relay timed out. Check the latest results before retrying."));
                socket.terminate();
            }, 45000);
            this.pending.set(id, {
                resolve: reply => { clearTimeout(timeout); resolve(reply); },
                reject: error => { clearTimeout(timeout); reject(error); }
            });
            socket.send(JSON.stringify({ id, op, room: this.room, ...payload }));
        });
    }
    dispose() {
        clearTimeout(this.retry);
        this.retry = undefined;
        clearTimeout(this.loginTimeout);
        clearInterval(this.timer);
        this.endDiscovery?.();
        this.authenticated = false;
        const socket = this.socket;
        this.socket = undefined;
        socket?.terminate();
        for (const task of this.pending.values())
            task.reject(new Error("Disconnected. Check the latest version before retrying."));
        this.pending.clear();
    }
}
exports.Connection = Connection;
//# sourceMappingURL=connection.js.map