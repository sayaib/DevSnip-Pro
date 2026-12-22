import { execFile } from "child_process";
import { connect } from "net";
import { promisify } from "util";
import type { PortCheck, PortListener, ToolContext } from "../toolkits/types";

const exec = promisify(execFile);
const options = { timeout: 8000, maxBuffer: 4 * 1024 * 1024, windowsHide: true };
type Listener = PortListener & { port: number };

const windowsListeners = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$processes = @{}
Get-NetTCPConnection -State Listen | ForEach-Object {
  $ownerId = [int]$_.OwningProcess
  if (!$processes.ContainsKey($ownerId)) {
    $owner = Get-Process -Id $ownerId -ErrorAction SilentlyContinue
    $start = $null
    try { if ($owner.StartTime) { $start = $owner.StartTime.ToUniversalTime().Ticks.ToString() } } catch {}
    $processes[$ownerId] = @{ name = $owner.ProcessName; started = $start }
  }
  $owner = $processes[$ownerId]
  @{ port = [int]$_.LocalPort; pid = $ownerId; name = $owner.name; started = $owner.started } | ConvertTo-Json -Compress
}
`;

async function unixListeners(ports: Set<number>): Promise<Listener[]> {
  // lsof returns exit code 1 with no output when it finds no matching sockets.
  const { stdout } = await exec("lsof", ["-nP", "+c", "0", "-iTCP", "-sTCP:LISTEN", "-F0pcn"], options).catch(error => {
    if (error.code === 1 && !error.stdout && !error.stderr) return { stdout: "" };
    throw error;
  });
  const listeners: Listener[] = [];
  let pid = 0;
  let name = "";
  for (const field of stdout.split("\0")) {
    const value = field.replace(/^\n/, "");
    if (value.startsWith("p")) {
      pid = Number(value.slice(1));
      name = "";
    } else if (value.startsWith("c")) {
      name = value.slice(1);
    } else if (value.startsWith("n")) {
      const port = Number(/:(\d+)$/.exec(value)?.[1]);
      if (ports.has(port)) listeners.push({ port, pid, name });
    }
  }
  if (listeners.length === 0) return listeners;
  const pids = [...new Set(listeners.map(listener => listener.pid))];
  // ps can return partial results when a listener exits between the two lookups.
  const times = await exec("ps", ["-p", pids.join(","), "-o", "pid=", "-o", "lstart="], options)
    .then(result => result.stdout, error => typeof error.stdout === "string" ? error.stdout : "");
  const started = new Map<number, string>();
  for (const line of times.split("\n")) {
    const match = /^\s*(\d+)\s+(\S.*)$/.exec(line);
    if (match) started.set(Number(match[1]), match[2].trim());
  }
  return listeners.map(listener => ({ ...listener, started: started.get(listener.pid) }));
}

function canStop(pid: number): boolean {
  return Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid && !(process.platform === "win32" && pid === 4);
}

async function listenersByPort(ports: number[]): Promise<Map<number, PortListener[]>> {
  const requested = new Set(ports);
  const found = process.platform === "win32"
    ? (await exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", windowsListeners], options))
      .stdout.split(/\r?\n/).filter(line => line.trim()).map(line => JSON.parse(line) as Listener)
    : await unixListeners(requested);
  const owners = new Map<number, Map<number, PortListener>>();
  for (const { port, pid, name, started } of found) {
    if (!requested.has(port) || !Number.isSafeInteger(pid) || pid < 0) continue;
    let listeners = owners.get(port);
    if (!listeners) owners.set(port, listeners = new Map());
    listeners.set(pid, { pid, name: name || "Unknown process", started: name && canStop(pid) ? started || undefined : undefined });
  }
  return new Map([...owners].map(([port, listeners]) => [port, [...listeners.values()].sort((a, b) => a.pid - b.pid)]));
}

function probe(port: number, host: string): Promise<PortCheck["status"]> {
  return new Promise(resolve => {
    const socket = connect({ port, host });
    const done = (status: PortCheck["status"]) => { socket.destroy(); resolve(status); };
    socket.setTimeout(400, () => done("unknown"));
    socket.once("connect", () => done("busy"));
    socket.once("error", (error: NodeJS.ErrnoException) => {
      done(["ECONNREFUSED", "EAFNOSUPPORT", "EADDRNOTAVAIL"].includes(error.code ?? "") ? "free" : "unknown");
    });
  });
}

async function inspectPorts(ports: number[]): Promise<{ checks: PortCheck[]; warning?: string }> {
  const owners = await listenersByPort(ports).catch(() => undefined);
  const checks: PortCheck[] = [];
  // Limit concurrent sockets when the user checks wide ranges.
  for (let i = 0; i < ports.length; i += 64) {
    checks.push(...await Promise.all(ports.slice(i, i + 64).map(async (port): Promise<PortCheck> => {
      const listeners = owners?.get(port) ?? [];
      if (listeners.length) return { port, status: "busy" as const, listeners };
      // A loopback connection can reveal a listener hidden by OS permissions.
      const answers = await Promise.all([probe(port, "127.0.0.1"), probe(port, "::1")]);
      const status = answers.includes("busy") ? "busy" : owners && answers.every(answer => answer === "free") ? "free" : "unknown";
      return { port, status, listeners };
    })));
  }
  return { checks, warning: owners ? undefined : "Process lookup failed. Only TCP listeners reachable over loopback could be confirmed." };
}

async function stopListener(port: number, listener: PortListener): Promise<void> {
  if (!listener.started || !canStop(listener.pid)) throw new Error("This process cannot be stopped from the toolkit.");
  const current = (await listenersByPort([port])).get(port)?.find(owner => owner.pid === listener.pid);
  if (!current || current.started !== listener.started || current.name !== listener.name) {
    throw new Error(`The process listening on port ${port} changed after the scan. Check the refreshed results.`);
  }
  try {
    process.kill(listener.pid, "SIGTERM");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EPERM" || code === "EACCES") throw new Error(`Permission denied stopping ${listener.name} (PID ${listener.pid}).`);
    if (code === "ESRCH") throw new Error(`${listener.name} (PID ${listener.pid}) already exited.`);
    throw error;
  }
}

export const toolNetwork: NonNullable<ToolContext["network"]> = { inspectPorts, stopListener };
