"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.findWorkspace = exports.hostWorkspace = void 0;
const crypto_1 = require("crypto");
const dgram_1 = require("dgram");
const https_1 = require("https");
const os_1 = require("os");
const util_1 = require("util");
const sql_js_1 = __importDefault(require("sql.js"));
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { relay, initialize } = require("../../scripts/workspace-server.cjs");
const group = "239.255.71.84";
const discoveryPort = 47832;
function addresses() {
    return Object.values((0, os_1.networkInterfaces)()).flat().filter(ip => ip?.family === "IPv4" && !ip.internal).map(ip => ip.address);
}
async function certificate() {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const forge = require("node-forge");
    const { privateKey, publicKey } = await (0, util_1.promisify)(crypto_1.generateKeyPair)("rsa", {
        modulusLength: 2048,
        publicKeyEncoding: { type: "spki", format: "pem" },
        privateKeyEncoding: { type: "pkcs8", format: "pem" }
    });
    const cert = forge.pki.createCertificate();
    cert.publicKey = forge.pki.publicKeyFromPem(publicKey);
    cert.serialNumber = "01" + (0, crypto_1.randomBytes)(15).toString("hex");
    cert.validity.notBefore = new Date(Date.now() - 86400000);
    cert.validity.notAfter = new Date(Date.now() + 365 * 86400000);
    cert.setSubject([{ name: "commonName", value: "workspace.local" }]);
    cert.setIssuer(cert.subject.attributes);
    cert.setExtensions([{ name: "subjectAltName", altNames: [{ type: 2, value: "workspace.local" }] }]);
    cert.sign(forge.pki.privateKeyFromPem(privateKey), forge.md.sha256.create());
    return { key: privateKey, cert: forge.pki.certificateToPem(cert) };
}
// Use the bundled SQLite WASM runtime on extension hosts without node:sqlite.
async function localDatabase() {
    const SQL = await (0, sql_js_1.default)();
    const db = new SQL.Database();
    return initialize({
        exec: (sql) => db.exec(sql),
        close: () => db.close(),
        prepare(sql) {
            return {
                get(...args) { return this.all(...args)[0]; },
                all(...args) {
                    const statement = db.prepare(sql, args);
                    const rows = [];
                    try {
                        while (statement.step())
                            rows.push(statement.getAsObject());
                    }
                    finally {
                        statement.free();
                    }
                    return rows;
                },
                run(...args) {
                    db.run(sql, args);
                    return { changes: db.getRowsModified(), lastInsertRowid: db.exec("SELECT last_insert_rowid()")[0].values[0][0] };
                }
            };
        }
    });
}
function proof(password, challenge, port, cert) {
    return (0, crypto_1.createHmac)("sha256", password).update(JSON.stringify([challenge, port, cert])).digest();
}
function close(socket) {
    try {
        socket.close();
    }
    catch { /* binding failed */ }
}
async function hostWorkspace(password, key) {
    const credentials = await certificate();
    const db = await localDatabase();
    const server = (0, https_1.createServer)(credentials, (_, response) => response.writeHead(404).end());
    const { ws } = relay(db, server, key);
    const socket = (0, dgram_1.createSocket)({ type: "udp4", reuseAddr: true });
    let timer;
    let stopped = false;
    function dispose() {
        if (stopped)
            return;
        stopped = true;
        clearInterval(timer);
        close(socket);
        for (const client of ws.clients)
            client.close(4003, "Workspace closed");
        ws.close(() => db.close());
        server.close();
    }
    try {
        await new Promise((resolve, reject) => {
            server.once("error", reject);
            server.listen(0, "0.0.0.0", resolve);
        });
        const address = server.address();
        if (!address || typeof address === "string")
            throw Error("Unable to start the workspace.");
        const port = address.port;
        const interfaces = new Set();
        let allowance = 40;
        function refresh() {
            allowance = 40;
            const active = addresses();
            for (const ip of interfaces)
                if (!active.includes(ip))
                    interfaces.delete(ip);
            for (const ip of active) {
                if (interfaces.has(ip))
                    continue;
                try {
                    socket.addMembership(group, ip);
                    interfaces.add(ip);
                }
                catch { /* retry when the interface becomes available */ }
            }
        }
        socket.on("message", (data, remote) => {
            if (data.length !== 36 || !/^DSW1[0-9a-f]{32}$/.test(data.toString()) || allowance-- <= 0)
                return;
            const challenge = data.toString();
            const tag = proof(password, challenge, port, credentials.cert).toString("base64");
            socket.send(JSON.stringify({ port, cert: credentials.cert, tag }), remote.port, remote.address, () => undefined);
        });
        await new Promise((resolve, reject) => {
            socket.on("error", reject);
            socket.bind(discoveryPort, resolve);
        });
        refresh();
        timer = setInterval(refresh, 10000);
        return { target: { url: "wss://127.0.0.1:" + port, ca: credentials.cert }, dispose, rotate(next) { password = next; } };
    }
    catch (error) {
        dispose();
        throw error;
    }
}
exports.hostWorkspace = hostWorkspace;
function findWorkspace(password, signal) {
    return new Promise((resolve, reject) => {
        const socket = (0, dgram_1.createSocket)("udp4");
        const challenge = "DSW1" + (0, crypto_1.randomBytes)(16).toString("hex");
        let interval;
        const timeout = setTimeout(() => finish(), 5500);
        const cancel = () => finish();
        signal?.addEventListener("abort", cancel, { once: true });
        if (signal?.aborted)
            return finish();
        function finish(target) {
            signal?.removeEventListener("abort", cancel);
            clearTimeout(timeout);
            clearInterval(interval);
            close(socket);
            if (target)
                resolve(target);
            else
                reject(Error("Workspace unavailable. Check the password, same Wi-Fi access and the host’s firewall."));
        }
        socket.on("error", () => finish());
        socket.on("message", (data, remote) => {
            if (data.length > 2048)
                return;
            try {
                const { port, cert, tag } = JSON.parse(data.toString());
                if (!Number.isInteger(port) || port < 1 || port > 65535 || typeof cert !== "string" || typeof tag !== "string")
                    return;
                const actual = Buffer.from(tag, "base64");
                if (actual.length === 32 && (0, crypto_1.timingSafeEqual)(proof(password, challenge, port, cert), actual)) {
                    finish({ url: "wss://" + remote.address + ":" + port, ca: cert });
                }
            }
            catch { /* ignore unrelated datagrams */ }
        });
        socket.bind(0, () => {
            if (signal?.aborted)
                return;
            function query() {
                for (const ip of addresses()) {
                    try {
                        socket.setMulticastInterface(ip);
                        socket.send(challenge, discoveryPort, group, () => undefined);
                    }
                    catch { /* try the next interface */ }
                }
            }
            try {
                socket.setMulticastTTL(1);
            }
            catch {
                finish();
                return;
            }
            query();
            interval = setInterval(query, 1200);
        });
    });
}
exports.findWorkspace = findWorkspace;
//# sourceMappingURL=lan.js.map