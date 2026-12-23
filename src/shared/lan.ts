import { createHmac, generateKeyPair, randomBytes, timingSafeEqual } from "crypto";
import { createSocket, Socket } from "dgram";
import { createServer } from "https";
import { networkInterfaces } from "os";
import { promisify } from "util";
import initSqlJs from "sql.js";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { relay, initialize } = require("../../scripts/workspace-server.cjs");
const group = "239.255.71.84";
const discoveryPort = 47832;
export interface Target { url: string; ca?: string }

function addresses() {
  return Object.values(networkInterfaces()).flat().filter(ip => ip?.family === "IPv4" && !ip.internal).map(ip => ip!.address);
}

async function certificate() {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const forge = require("node-forge");
  const { privateKey, publicKey } = await promisify(generateKeyPair)("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" }
  });
  const cert = forge.pki.createCertificate();
  cert.publicKey = forge.pki.publicKeyFromPem(publicKey);
  cert.serialNumber = "01" + randomBytes(15).toString("hex");
  cert.validity.notBefore = new Date(Date.now() - 86400000);
  cert.validity.notAfter = new Date(Date.now() + 365 * 86400000);
  cert.setSubject([{ name: "commonName", value: "workspace.local" }]);
  cert.setIssuer(cert.subject.attributes);
  cert.setExtensions([{ name: "subjectAltName", altNames: [{ type: 2, value: "workspace.local" }] }]);
  cert.sign(forge.pki.privateKeyFromPem(privateKey), forge.md.sha256.create());
  return { key: privateKey, cert: forge.pki.certificateToPem(cert) as string };
}

// Use the bundled SQLite WASM runtime on extension hosts without node:sqlite.
async function localDatabase() {
  const SQL = await initSqlJs();
  const db = new SQL.Database();
  return initialize({
    exec: (sql: string) => db.exec(sql),
    close: () => db.close(),
    prepare(sql: string) {
      return {
        get(...args: initSqlJs.SqlValue[]) { return this.all(...args)[0]; },
        all(...args: initSqlJs.SqlValue[]) {
          const statement = db.prepare(sql, args);
          const rows = [];
          try { while (statement.step()) rows.push(statement.getAsObject()); }
          finally { statement.free(); }
          return rows;
        },
        run(...args: initSqlJs.SqlValue[]) {
          db.run(sql, args);
          return { changes: db.getRowsModified(), lastInsertRowid: db.exec("SELECT last_insert_rowid()")[0].values[0][0] };
        }
      };
    }
  });
}

function proof(password: string, challenge: string, port: number, cert: string) {
  return createHmac("sha256", password).update(JSON.stringify([challenge, port, cert])).digest();
}
function close(socket: Socket) {
  try { socket.close(); } catch { /* binding failed */ }
}
export async function hostWorkspace(password: string, key: string) {
  const credentials = await certificate();
  const db = await localDatabase();
  const server = createServer(credentials, (_, response) => response.writeHead(404).end());
  const { ws } = relay(db, server, key);
  const socket = createSocket({ type: "udp4", reuseAddr: true });
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  function dispose() {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    close(socket);
    for (const client of ws.clients) client.close(4003, "Workspace closed");
    ws.close(() => db.close());
    server.close();
  }
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "0.0.0.0", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") throw Error("Unable to start the workspace.");
    const port = address.port;
    const interfaces = new Set<string>();
    let allowance = 40;
    function refresh() {
      allowance = 40;
      const active = addresses();
      for (const ip of interfaces) if (!active.includes(ip)) interfaces.delete(ip);
      for (const ip of active) {
        if (interfaces.has(ip)) continue;
        try { socket.addMembership(group, ip); interfaces.add(ip); }
        catch { /* retry when the interface becomes available */ }
      }
    }
    socket.on("message", (data, remote) => {
      if (data.length !== 36 || !/^DSW1[0-9a-f]{32}$/.test(data.toString()) || allowance-- <= 0) return;
      const challenge = data.toString();
      const tag = proof(password, challenge, port, credentials.cert).toString("base64");
      socket.send(JSON.stringify({ port, cert: credentials.cert, tag }), remote.port, remote.address, () => undefined);
    });
    await new Promise<void>((resolve, reject) => {
      socket.on("error", reject);
      socket.bind(discoveryPort, resolve);
    });
    refresh();
    timer = setInterval(refresh, 10000);
    return { target: { url: "wss://127.0.0.1:" + port, ca: credentials.cert }, dispose, rotate(next: string) { password = next; } };
  } catch (error) { dispose(); throw error; }
}

export function findWorkspace(password: string, signal?: AbortSignal): Promise<Target> {
  return new Promise((resolve, reject) => {
    const socket = createSocket("udp4");
    const challenge = "DSW1" + randomBytes(16).toString("hex");
    let interval: NodeJS.Timeout | undefined;
    const timeout = setTimeout(() => finish(), 5500);
    const cancel = () => finish();
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) return finish();
    function finish(target?: Target) {
      signal?.removeEventListener("abort", cancel);
      clearTimeout(timeout);
      clearInterval(interval);
      close(socket);
      if (target) resolve(target);
      else reject(Error("Workspace unavailable. Check the password, same Wi-Fi access and the host’s firewall."));
    }
    socket.on("error", () => finish());
    socket.on("message", (data, remote) => {
      if (data.length > 2048) return;
      try {
        const { port, cert, tag } = JSON.parse(data.toString());
        if (!Number.isInteger(port) || port < 1 || port > 65535 || typeof cert !== "string" || typeof tag !== "string") return;
        const actual = Buffer.from(tag, "base64");
        if (actual.length === 32 && timingSafeEqual(proof(password, challenge, port, cert), actual)) {
          finish({ url: "wss://" + remote.address + ":" + port, ca: cert });
        }
      } catch { /* ignore unrelated datagrams */ }
    });
    socket.bind(0, () => {
      if (signal?.aborted) return;
      function query() {
        for (const ip of addresses()) {
          try {
            socket.setMulticastInterface(ip);
            socket.send(challenge, discoveryPort, group, () => undefined);
          } catch { /* try the next interface */ }
        }
      }
      try { socket.setMulticastTTL(1); } catch { finish(); return; }
      query();
      interval = setInterval(query, 1200);
    });
  });
}
