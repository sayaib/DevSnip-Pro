"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.historyEntry = exports.runRequest = exports.Discovery = exports.fingerprint = exports.HISTORY_LIMIT = void 0;
const crypto_1 = require("crypto");
const catalog_1 = require("./catalog");
const input_1 = require("./input");
const ledger_1 = require("./ledger");
const net_1 = require("./net");
const response_1 = require("./response");
const values_1 = require("./values");
exports.HISTORY_LIMIT = 2000;
const CACHE_MS = 90000;
function fingerprint(connection, credentials) {
    return (0, crypto_1.createHash)("sha256").update(JSON.stringify([connection, credentials?.key, credentials?.admin])).digest("hex");
}
exports.fingerprint = fingerprint;
class Discovery {
    constructor(transport) {
        this.transport = transport;
        this.cache = new Map();
    }
    async refresh(provider, connection, creds, signal, force) {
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
        if (catalog.value)
            this.cache.set(key, snapshot);
        while (this.cache.size > 12)
            this.cache.delete(this.cache.keys().next().value);
        return snapshot;
    }
    clear() { this.cache.clear(); }
    cachedCatalog(data, detail) {
        return { ...this.cached(data, detail), value: data.value?.map(model => model.pricing?.value ? { ...model, pricing: this.cached(model.pricing) } : model) };
    }
    cached(data, detail = data.detail) {
        return data.value === undefined ? data : { ...data, detail, status: "cached" };
    }
}
exports.Discovery = Discovery;
async function runRequest(transport, provider, connection, creds, input, model, custom, signal, events) {
    const started = performance.now();
    const result = { at: new Date().toISOString(), provider: provider.id,
        model: input.rawPath ? "Raw API request" : input.model, latencyMs: 0, outcome: "failed", usage: {}, text: "", sent: false, headers: {} };
    const secrets = [creds.key, creds.admin, ...Object.values(custom)].filter((value) => Boolean(value));
    const prices = input.rawPath || input.rawBody || input.parameters ? undefined : model?.pricing?.value;
    const timeout = (0, net_1.deadline)(signal, 120000);
    const combined = timeout.signal;
    try {
        const prepared = await provider.prepare(connection, creds, input, custom);
        const request = prepared.request;
        secrets.push(...(prepared.sensitive ?? []));
        if (request.headers) {
            for (const [key, value] of Object.entries(request.headers)) {
                if (key.toLowerCase() === "content-type")
                    continue;
                // Generated SigV4 headers can contain profile credentials.
                if (provider.id === "bedrock") {
                    secrets.push(value);
                    const awsId = /Credential=([^/]+)/.exec(value)?.[1];
                    if (awsId)
                        secrets.push(awsId);
                }
            }
        }
        combined.throwIfAborted();
        events.preview((0, input_1.redact)({
            url: request.url, method: request.method, body: request.body,
            headers: Object.fromEntries(Object.entries(request.headers ?? {}).map(([key, value]) => [key, key.toLowerCase() === "content-type" ? value : "[redacted]"])),
            costEstimate: (0, ledger_1.estimateRequest)(prices, input)
        }, secrets));
        result.sent = true;
        const response = await transport.request(request, combined);
        result.status = response.status;
        result.headers = (0, net_1.responseHeaders)(response.headers);
        const quotas = (0, net_1.quotaHeaders)(provider.id, response.headers);
        if (quotas.length)
            result.quota = (0, catalog_1.live)(request.url, quotas, "Limits reported on this playground response.");
        let parsed;
        const contentType = response.headers.get("content-type") ?? "";
        const stream = response.ok && prepared.stream && !/application\/json\b/.test(contentType);
        if (stream) {
            const value = await (0, response_1.readStream)(response, provider.id, prepared.protocol, text => events.progress((0, input_1.redactText)(text, secrets, true).slice(0, 250000)));
            const echoedCredential = (0, input_1.redactText)(value.text, secrets) !== value.text;
            result.raw = echoedCredential ? "[Raw stream hidden because it contains a credential]" : value.raw;
            parsed = value;
        }
        else {
            result.raw = await (0, net_1.readText)(response);
            let payload;
            try {
                payload = JSON.parse(result.raw);
            }
            catch { /* Raw response may be non-JSON. */ }
            if (payload !== undefined) {
                const sanitized = (0, input_1.redact)(payload, secrets);
                if (JSON.stringify(sanitized) !== JSON.stringify(payload))
                    result.raw = JSON.stringify(sanitized, null, 2);
            }
            if (!response.ok)
                throw (0, net_1.providerError)(response, result.raw);
            const value = (0, values_1.object)(payload);
            if (value.error && (typeof value.error === "object" || typeof value.error === "string"))
                throw (0, net_1.providerError)(response, result.raw);
            parsed = (0, response_1.parseResponse)(provider.id, prepared.protocol, payload);
        }
        Object.assign(result, { usage: parsed.usage, text: parsed.text, tools: parsed.tools, billed: parsed.billed, outcome: "success" });
        result.estimate = (0, ledger_1.priceUsage)(prices, parsed.usage);
    }
    catch (error) {
        result.outcome = signal.aborted ? "cancelled" : "failed";
        result.error = signal.aborted ? "Request cancelled." : timeout.timedOut() ? "The request timed out after 120 seconds." :
            error instanceof net_1.ProviderError || (error instanceof Error && !["TypeError", "AbortError"].includes(error.name))
                ? error.message : "The request could not reach the provider. Check the endpoint and network connection.";
    }
    finally {
        timeout.dispose();
    }
    result.latencyMs = Math.round(performance.now() - started);
    if (result.usage.output !== undefined && result.latencyMs > 0)
        result.tokensPerSecond = result.usage.output * 1000 / result.latencyMs;
    const safe = (0, input_1.redact)(result, secrets);
    if (safe.raw && safe.raw.length > 250000)
        safe.raw = safe.raw.slice(0, 250000) + "\n[Response preview truncated]";
    safe.text = safe.text.slice(0, 250000);
    if (safe.tools && JSON.stringify(safe.tools).length > 250000)
        safe.tools = ["[Tool output preview truncated]"];
    if ((0, values_1.string)(safe.error))
        safe.error = safe.error.slice(0, 4000);
    return safe;
}
exports.runRequest = runRequest;
function historyEntry({ at, provider, model, status, outcome, latencyMs, tokensPerSecond, usage, estimate, billed }) {
    return { at, provider, model: model.slice(0, 512), status, outcome, latencyMs, tokensPerSecond, usage, estimate, billed };
}
exports.historyEntry = historyEntry;
//# sourceMappingURL=session.js.map