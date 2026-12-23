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
exports.downloadFile = exports.uploadFile = exports.prepareFile = exports.singleMessage = void 0;
const vscode = __importStar(require("vscode"));
const crypto_1 = require("crypto");
const promises_1 = require("fs/promises");
const path_1 = require("path");
const connection_1 = require("./connection");
const chunkSize = 4 * 1048576;
exports.singleMessage = 16 * 1048576;
function checkCancelled(token) {
    if (token.isCancellationRequested)
        throw new vscode.CancellationError();
}
function transfer(client, title, size, room, task) {
    return vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title, cancellable: true }, async (progress, token) => {
        let completed = 0;
        const advance = (bytes) => {
            completed += bytes;
            progress.report({ increment: bytes * 100 / size, message: Math.floor(completed * 100 / size) + "%" });
        };
        const request = async (op, payload) => {
            const deadline = Date.now() + 90000;
            while (true) {
                checkCancelled(token);
                if (client.room !== room)
                    throw new Error("Workspace changed during transfer.");
                try {
                    return await client.call(op, { ...payload, room });
                }
                catch (error) {
                    if (Date.now() >= deadline || !/^(Disconnected|Reconnect before|Relay timed out|Too many requests)/.test(error.message))
                        throw error;
                    progress.report({ message: "Waiting to resume…" });
                    await new Promise(resolve => setTimeout(resolve, 500));
                }
            }
        };
        return task(request, advance, token);
    });
}
async function prepareFile(uri) {
    const stat = await vscode.workspace.fs.stat(uri);
    if (stat.size > connection_1.maxFile)
        throw new Error("File grew past 300 MiB.");
    if (stat.size <= exports.singleMessage) {
        const data = Buffer.from(await vscode.workspace.fs.readFile(uri));
        if (data.length !== stat.size)
            throw new Error("File changed. Try again.");
        return { data, digest: (0, crypto_1.createHash)("sha256").update(data).digest("hex"), size: data.length };
    }
    if (uri.scheme !== "file")
        throw new Error("Choose a local file for streaming above 16 MiB.");
    const hash = (0, crypto_1.createHash)("sha256");
    const handle = await (0, promises_1.open)(uri.fsPath, "r");
    try {
        for await (const part of handle.createReadStream({ highWaterMark: chunkSize, end: stat.size - 1, autoClose: false }))
            hash.update(part);
    }
    finally {
        await handle.close();
    }
    return { digest: hash.digest("hex"), size: stat.size };
}
exports.prepareFile = prepareFile;
async function uploadFile(client, room, item, file) {
    const base = { room, path: item.path, revision: item.revision };
    if (file.data)
        return client.call("write", { ...base, data: file.data.toString("base64") });
    return transfer(client, "Sharing " + item.path, file.size, room, async (request, advance) => {
        const handle = await (0, promises_1.open)(item.uri.fsPath, "r");
        let upload;
        try {
            upload = (await request("begin", { ...base, bytes: file.size, request: (0, crypto_1.randomBytes)(16).toString("hex") })).code;
            if (!upload)
                throw new Error("Update the workspace host to share large files.");
            const buffer = Buffer.alloc(chunkSize);
            for (let position = 0; position < file.size; position += chunkSize) {
                const length = Math.min(chunkSize, file.size - position);
                const { bytesRead } = await handle.read(buffer, 0, length, position);
                if (bytesRead !== length)
                    throw new Error("File changed during upload.");
                await request("append", { ...base, upload, position, data: buffer.toString("base64", 0, length) });
                advance(length);
            }
            if ((await handle.stat()).size !== file.size)
                throw new Error("File changed during upload.");
            return await request("finish", { ...base, upload, digest: file.digest });
        }
        catch (error) {
            if (upload && client.online)
                void client.call("cancelUpload", { ...base, upload }).catch(() => { });
            throw error;
        }
        finally {
            await handle.close();
        }
    });
}
exports.uploadFile = uploadFile;
async function downloadFile(client, room, file) {
    const dest = await vscode.window.showSaveDialog({ saveLabel: "Save a copy" });
    if (!dest)
        return;
    if (dest.scheme !== "file")
        throw new Error("Choose a local destination for large files.");
    await transfer(client, "Downloading " + file.path, file.bytes, room, async (request, advance, token) => {
        const temp = (0, path_1.join)((0, path_1.dirname)(dest.fsPath), ".devsnip-" + (0, crypto_1.randomBytes)(16).toString("hex"));
        const handle = await (0, promises_1.open)(temp, "wx", 0o600);
        try {
            const hash = (0, crypto_1.createHash)("sha256");
            for (let position = 0; position < file.bytes; position += chunkSize) {
                const reply = await request("part", { path: file.path, revision: file.revision, position });
                const part = Buffer.from(reply.data ?? "", "base64");
                if (part.length !== Math.min(chunkSize, file.bytes - position))
                    throw new Error("Incomplete download.");
                hash.update(part);
                await handle.writeFile(part);
                advance(part.length);
            }
            await handle.close();
            checkCancelled(token);
            if (hash.digest("hex") !== file.digest)
                throw new Error("Download verification failed.");
            await (0, promises_1.rename)(temp, dest.fsPath);
        }
        catch (error) {
            await handle.close().catch(() => { });
            await (0, promises_1.unlink)(temp).catch(() => { });
            throw error;
        }
    });
}
exports.downloadFile = downloadFile;
//# sourceMappingURL=transfers.js.map