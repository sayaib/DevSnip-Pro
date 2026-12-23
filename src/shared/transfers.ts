import * as vscode from "vscode";
import { createHash, randomBytes } from "crypto";
import { open, rename, unlink } from "fs/promises";
import { dirname, join } from "path";
import { Connection, FileInfo, maxFile } from "./connection";

const chunkSize = 4 * 1048576;
export const singleMessage = 16 * 1048576;

function checkCancelled(token: vscode.CancellationToken) {
  if (token.isCancellationRequested) throw new vscode.CancellationError();
}

function transfer<T>(client: Connection, title: string, size: number, room: string,
  task: (request: Connection["call"], advance: (bytes: number) => void, token: vscode.CancellationToken) => Promise<T>) {
  return vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title, cancellable: true }, async (progress, token) => {
    let completed = 0;
    const advance = (bytes: number) => {
      completed += bytes;
      progress.report({ increment: bytes * 100 / size, message: Math.floor(completed * 100 / size) + "%" });
    };
    const request = async (op: string, payload: object) => {
      const deadline = Date.now() + 90000;
      while (true) {
        checkCancelled(token);
        if (client.room !== room) throw new Error("Workspace changed during transfer.");
        try {
          return await client.call(op, { ...payload, room });
        } catch (error) {
          if (Date.now() >= deadline || !/^(Disconnected|Reconnect before|Relay timed out|Too many requests)/.test((error as Error).message)) throw error;
          progress.report({ message: "Waiting to resume…" });
          await new Promise(resolve => setTimeout(resolve, 500));
        }
      }
    };
    return task(request, advance, token);
  });
}

export async function prepareFile(uri: vscode.Uri) {
  const stat = await vscode.workspace.fs.stat(uri);
  if (stat.size > maxFile) throw new Error("File grew past 300 MiB.");
  if (stat.size <= singleMessage) {
    const data = Buffer.from(await vscode.workspace.fs.readFile(uri));
    if (data.length !== stat.size) throw new Error("File changed. Try again.");
    return { data, digest: createHash("sha256").update(data).digest("hex"), size: data.length };
  }
  if (uri.scheme !== "file") throw new Error("Choose a local file for streaming above 16 MiB.");
  const hash = createHash("sha256");
  const handle = await open(uri.fsPath, "r");
  try {
    for await (const part of handle.createReadStream({ highWaterMark: chunkSize, end: stat.size - 1, autoClose: false })) hash.update(part);
  } finally {
    await handle.close();
  }
  return { digest: hash.digest("hex"), size: stat.size };
}

export async function uploadFile(client: Connection, room: string, item: { uri: vscode.Uri; path: string; revision: string | null },
  file: Awaited<ReturnType<typeof prepareFile>>) {
  const base = { room, path: item.path, revision: item.revision };
  if (file.data) return client.call("write", { ...base, data: file.data.toString("base64") });
  return transfer(client, "Sharing " + item.path, file.size, room, async (request, advance) => {
    const handle = await open(item.uri.fsPath, "r");
    let upload: string | undefined;
    try {
      upload = (await request("begin", { ...base, bytes: file.size, request: randomBytes(16).toString("hex") })).code;
      if (!upload) throw new Error("Update the workspace host to share large files.");
      const buffer = Buffer.alloc(chunkSize);
      for (let position = 0; position < file.size; position += chunkSize) {
        const length = Math.min(chunkSize, file.size - position);
        const { bytesRead } = await handle.read(buffer, 0, length, position);
        if (bytesRead !== length) throw new Error("File changed during upload.");
        await request("append", { ...base, upload, position, data: buffer.toString("base64", 0, length) });
        advance(length);
      }
      if ((await handle.stat()).size !== file.size) throw new Error("File changed during upload.");
      return await request("finish", { ...base, upload, digest: file.digest });
    } catch (error) {
      if (upload && client.online) void client.call("cancelUpload", { ...base, upload }).catch(() => {});
      throw error;
    } finally {
      await handle.close();
    }
  });
}

export async function downloadFile(client: Connection, room: string, file: FileInfo) {
  const dest = await vscode.window.showSaveDialog({ saveLabel: "Save a copy" });
  if (!dest) return;
  if (dest.scheme !== "file") throw new Error("Choose a local destination for large files.");
  await transfer(client, "Downloading " + file.path, file.bytes, room, async (request, advance, token) => {
    const temp = join(dirname(dest.fsPath), ".devsnip-" + randomBytes(16).toString("hex"));
    const handle = await open(temp, "wx", 0o600);
    try {
      const hash = createHash("sha256");
      for (let position = 0; position < file.bytes; position += chunkSize) {
        const reply = await request("part", { path: file.path, revision: file.revision, position });
        const part = Buffer.from(reply.data ?? "", "base64");
        if (part.length !== Math.min(chunkSize, file.bytes - position)) throw new Error("Incomplete download.");
        hash.update(part);
        await handle.writeFile(part);
        advance(part.length);
      }
      await handle.close();
      checkCancelled(token);
      if (hash.digest("hex") !== file.digest) throw new Error("Download verification failed.");
      await rename(temp, dest.fsPath);
    } catch (error) {
      await handle.close().catch(() => {});
      await unlink(temp).catch(() => {});
      throw error;
    }
  });
}
