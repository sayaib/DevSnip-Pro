import { JsonObject, Quota, RequestSpec } from "./types";
import { number, object, string } from "./values";

export class ProviderError extends Error {
  constructor(message: string, readonly status?: number, readonly headers?: Headers) { super(message); }
}

export type Fetch = typeof fetch;
const FETCH_LIMIT = 12 * 1024 * 1024;

export function deadline(parent: AbortSignal, ms: number): { signal: AbortSignal; timedOut: () => boolean; dispose: () => void } {
  const controller = new AbortController();
  let expired = false;
  const stop = () => controller.abort(parent.reason);
  const timer = setTimeout(() => {
    expired = true;
    controller.abort(new DOMException("Operation timed out.", "TimeoutError"));
  }, ms);
  if (parent.aborted) stop();
  else parent.addEventListener("abort", stop, { once: true });
  return { signal: controller.signal, timedOut: () => expired, dispose: () => {
    clearTimeout(timer);
    parent.removeEventListener("abort", stop);
  } };
}

async function pause(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const stop = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => { signal.removeEventListener("abort", stop); resolve(); }, ms);
    signal.addEventListener("abort", stop, { once: true });
  });
}

function retryAfter(headers: Headers): number | undefined {
  const value = headers.get("retry-after");
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : undefined;
}

export class Transport {
  constructor(private readonly send: Fetch = fetch) {}

  async request(spec: RequestSpec, signal: AbortSignal): Promise<Response> {
    return this.send(spec.url, {
      method: spec.method ?? "GET",
      headers: spec.headers,
      body: spec.body === undefined ? undefined : JSON.stringify(spec.body),
      redirect: "error",
      signal
    });
  }

  async metadata(spec: RequestSpec, signal: AbortSignal): Promise<{ data: JsonObject | unknown[]; headers: Headers }> {
    for (let attempt = 0; ; attempt++) {
      const response = await this.request(spec, signal);
      const retryable = [408, 429, 500, 502, 503, 504].includes(response.status);
      const wait = retryAfter(response.headers) ?? (response.status === 429 ? 2000 : 300) * (attempt + 1);
      if (retryable && attempt < 2 && wait <= 10_000) {
        await response.body?.cancel();
        await pause(wait, signal);
        continue;
      }
      const body = await readText(response);
      if (!response.ok) throw providerError(response, body);
      try {
        const parsed: unknown = JSON.parse(body);
        if (!parsed || typeof parsed !== "object") throw new Error();
        return { data: Array.isArray(parsed) ? parsed : object(parsed), headers: response.headers };
      } catch {
        throw new ProviderError("The provider returned an invalid JSON metadata response.", response.status);
      }
    }
  }
}

export async function readText(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  let size = 0;
  let text = "";
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) return text + decoder.decode();
      size += part.value.byteLength;
      if (size > FETCH_LIMIT) throw new ProviderError("The response exceeded the 12 MB limit.", response.status);
      text += decoder.decode(part.value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export function providerError(response: Response, body: string): ProviderError {
  let detail: string | undefined;
  try {
    const parsed = object(JSON.parse(body));
    detail = string(object(parsed.error).message) ?? string(parsed.message) ?? string(parsed.error);
  } catch { /* Keep non-JSON bodies in the raw response view. */ }
  const action = response.status === 401 ? " Check your credentials." : response.status === 403 ? " Check your credential permissions." : response.status === 429 ? " Check the rate-limit headers and retry after the reset." : "";
  return new ProviderError(`HTTP ${response.status}.${action}${detail ? " " + detail : ""}`, response.status, response.headers);
}

export function quotaHeaders(provider: string, headers: Headers): Quota[] {
  const groq = provider === "groq";
  const openai = ["openai", "azure-openai", "groq"].includes(provider);
  const rows: Quota[] = [];
  const add = (resource: Quota["resource"], prefix: string, suffix: string, interval?: Quota["interval"]) => {
    const directionFirst = provider === "anthropic";
    const key = (name: string) => directionFirst ? prefix + suffix + "-" + name : prefix + name + "-" + suffix;
    const limit = number(headers.get(key("limit")));
    const remaining = number(headers.get(key("remaining")));
    const reset = string(headers.get(key("reset")));
    if (limit !== undefined || remaining !== undefined || reset) rows.push({ resource, limit, remaining, reset, interval });
  };
  if (provider === "anthropic") {
    add("requests", "anthropic-ratelimit-", "requests", "minute");
    add("tokens", "anthropic-ratelimit-", "tokens", "minute");
    add("input tokens", "anthropic-ratelimit-", "input-tokens", "minute");
    add("output tokens", "anthropic-ratelimit-", "output-tokens", "minute");
  } else {
    add("requests", "x-ratelimit-", "requests", groq ? "day" : openai ? "minute" : undefined);
    add("tokens", "x-ratelimit-", "tokens", openai ? "minute" : undefined);
  }
  return rows;
}

export function responseHeaders(headers: Headers): Record<string, string> {
  const result: Record<string, string> = {};
  headers.forEach((value, key) => {
    if (/^(?:(?:x-|anthropic-)ratelimit-|retry-after$|(?:x-)?request-id$|content-type$|x-amzn-requestid$)/i.test(key)) result[key] = value;
  });
  return result;
}
