import { createHash } from "crypto";
import { ProviderAdapter } from "./adapters";
import { live } from "./catalog";
import { redact, redactText } from "./input";
import { estimateRequest, priceUsage } from "./ledger";
import { deadline, providerError, ProviderError, quotaHeaders, readText, responseHeaders, Transport } from "./net";
import { parseResponse, readStream } from "./response";
import { Connection, Credentials, HistoryRow, Model, Parsed, Playground, Quota, Snapshot, Sourced } from "./types";
import { object, string } from "./values";

export const HISTORY_LIMIT = 2000;
const CACHE_MS = 90_000;

export function fingerprint(connection: Connection, credentials?: Credentials): string {
  return createHash("sha256").update(JSON.stringify([connection, credentials?.key, credentials?.admin])).digest("hex");
}

export class Discovery {
  private readonly cache = new Map<string, Snapshot>();

  constructor(private readonly transport: Transport) {}

  async refresh(provider: ProviderAdapter, connection: Connection, creds: Credentials, signal: AbortSignal, force: boolean): Promise<Snapshot> {
    const key = fingerprint(connection, creds);
    const cached = this.cache.get(key);
    const timestamp = cached?.catalog.refreshedAt;
    if (!force && cached && timestamp && Date.now() - Date.parse(timestamp) < CACHE_MS) {
      return { catalog: this.cachedCatalog(cached.catalog), account: cached.account.map(item => this.cached(item)), quotas: this.cached(cached.quotas) };
    }
    const fresh = await provider.discover(connection, creds, this.transport, signal);
    signal.throwIfAborted();
    const useCache = fresh.catalog.status === "unavailable" && fresh.catalog.value === undefined;
    const catalog = useCache && cached?.catalog.value ? this.cachedCatalog(cached.catalog, fresh.catalog.detail) : fresh.catalog;
    const account = fresh.account.map(item => {
      const previous = cached?.account.find(entry => entry.source === item.source && entry.value !== undefined);
      return item.status === "unavailable" && previous ? this.cached(previous, item.detail) : item;
    });
    const snapshot = { ...fresh, catalog, account };
    this.cache.delete(key);
    if (catalog.value) this.cache.set(key, snapshot);
    while (this.cache.size > 12) this.cache.delete(this.cache.keys().next().value!);
    return snapshot;
  }

  clear(): void { this.cache.clear(); }

  private cachedCatalog(data: Sourced<Model[]>, detail?: string): Sourced<Model[]> {
    return { ...this.cached(data, detail), value: data.value?.map(model =>
      model.pricing?.value ? { ...model, pricing: this.cached(model.pricing) } : model) };
  }

  private cached<T>(data: Sourced<T>, detail = data.detail): Sourced<T> {
    return data.value === undefined ? data : { ...data, detail, status: "cached" };
  }
}

export interface TestResult extends HistoryRow {
  text: string;
  sent: boolean;
  tools?: unknown;
  error?: string;
  headers: Record<string, string>;
  quota?: Sourced<Quota[]>;
  raw?: string;
}

export interface RunEvents {
  preview: (data: unknown) => void;
  progress: (text: string) => void;
}

export async function runRequest(transport: Transport, provider: ProviderAdapter, connection: Connection, creds: Credentials, input: Playground,
  model: Model | undefined, custom: Record<string, string>, signal: AbortSignal, events: RunEvents): Promise<TestResult> {
  const started = performance.now();
  const result: TestResult = { at: new Date().toISOString(), provider: provider.id,
    model: input.rawPath ? "Raw API request" : input.model, latencyMs: 0, outcome: "failed", usage: {}, text: "", sent: false, headers: {} };
  const secrets = [creds.key, creds.admin, ...Object.values(custom)].filter((value): value is string => Boolean(value));
  const prices = input.rawPath || input.rawBody || input.parameters ? undefined : model?.pricing?.value;
  const timeout = deadline(signal, 120_000);
  const combined = timeout.signal;
  try {
    const prepared = await provider.prepare(connection, creds, input, custom);
    const request = prepared.request;
    secrets.push(...(prepared.sensitive ?? []));
    if (request.headers) {
      for (const [key, value] of Object.entries(request.headers)) {
        if (key.toLowerCase() === "content-type") continue;
        // Generated SigV4 headers can contain profile credentials.
        if (provider.id === "bedrock") {
          secrets.push(value);
          const awsId = /Credential=([^/]+)/.exec(value)?.[1];
          if (awsId) secrets.push(awsId);
        }
      }
    }
    combined.throwIfAborted();
    events.preview(redact({
      url: request.url, method: request.method, body: request.body,
      headers: Object.fromEntries(Object.entries(request.headers ?? {}).map(([key, value]) => [key, key.toLowerCase() === "content-type" ? value : "[redacted]"])),
      costEstimate: estimateRequest(prices, input)
    }, secrets));
    result.sent = true;
    const response = await transport.request(request, combined);
    result.status = response.status;
    result.headers = responseHeaders(response.headers);
    const quotas = quotaHeaders(provider.id, response.headers);
    if (quotas.length) result.quota = live(request.url, quotas, "Limits reported on this playground response.");
    let parsed: Parsed;
    const contentType = response.headers.get("content-type") ?? "";
    const stream = response.ok && prepared.stream && !/application\/json\b/.test(contentType);
    if (stream) {
      const value = await readStream(response, provider.id, prepared.protocol, text => events.progress(redactText(text, secrets, true).slice(0, 250_000)));
      const echoedCredential = redactText(value.text, secrets) !== value.text;
      result.raw = echoedCredential ? "[Raw stream hidden because it contains a credential]" : value.raw;
      parsed = value;
    } else {
      result.raw = await readText(response);
      let payload: unknown;
      try { payload = JSON.parse(result.raw); } catch { /* Raw response may be non-JSON. */ }
      if (payload !== undefined) {
        const sanitized = redact(payload, secrets);
        if (JSON.stringify(sanitized) !== JSON.stringify(payload)) result.raw = JSON.stringify(sanitized, null, 2);
      }
      if (!response.ok) throw providerError(response, result.raw);
      const value = object(payload);
      if (value.error && (typeof value.error === "object" || typeof value.error === "string")) throw providerError(response, result.raw);
      parsed = parseResponse(provider.id, prepared.protocol, payload);
    }
    Object.assign(result, { usage: parsed.usage, text: parsed.text, tools: parsed.tools, billed: parsed.billed, outcome: "success" });
    result.estimate = priceUsage(prices, parsed.usage);
  } catch (error) {
    result.outcome = signal.aborted ? "cancelled" : "failed";
    result.error = signal.aborted ? "Request cancelled." : timeout.timedOut() ? "The request timed out after 120 seconds." :
      error instanceof ProviderError || (error instanceof Error && !["TypeError", "AbortError"].includes(error.name))
        ? error.message : "The request could not reach the provider. Check the endpoint and network connection.";
  } finally {
    timeout.dispose();
  }
  result.latencyMs = Math.round(performance.now() - started);
  if (result.usage.output !== undefined && result.latencyMs > 0) result.tokensPerSecond = result.usage.output * 1000 / result.latencyMs;
  const safe = redact(result, secrets);
  if (safe.raw && safe.raw.length > 250_000) safe.raw = safe.raw.slice(0, 250_000) + "\n[Response preview truncated]";
  safe.text = safe.text.slice(0, 250_000);
  if (safe.tools && JSON.stringify(safe.tools).length > 250_000) safe.tools = ["[Tool output preview truncated]"];
  if (string(safe.error)) safe.error = safe.error!.slice(0, 4000);
  return safe;
}

export function historyEntry({ at, provider, model, status, outcome, latencyMs, tokensPerSecond, usage, estimate, billed }: HistoryRow): HistoryRow {
  return { at, provider, model: model.slice(0, 512), status, outcome, latencyMs, tokensPerSecond, usage, estimate, billed };
}
