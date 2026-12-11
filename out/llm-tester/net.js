"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.responseHeaders = exports.quotaHeaders = exports.providerError = exports.readText = exports.Transport = exports.deadline = exports.ProviderError = void 0;
const values_1 = require("./values");
class ProviderError extends Error {
    constructor(message, status, headers) {
        super(message);
        this.status = status;
        this.headers = headers;
    }
}
exports.ProviderError = ProviderError;
const FETCH_LIMIT = 12 * 1024 * 1024;
function deadline(parent, ms) {
    const controller = new AbortController();
    let expired = false;
    const stop = () => controller.abort(parent.reason);
    const timer = setTimeout(() => {
        expired = true;
        controller.abort(new DOMException("Operation timed out.", "TimeoutError"));
    }, ms);
    if (parent.aborted)
        stop();
    else
        parent.addEventListener("abort", stop, { once: true });
    return { signal: controller.signal, timedOut: () => expired, dispose: () => {
            clearTimeout(timer);
            parent.removeEventListener("abort", stop);
        } };
}
exports.deadline = deadline;
async function pause(ms, signal) {
    signal.throwIfAborted();
    await new Promise((resolve, reject) => {
        const stop = () => { clearTimeout(timer); reject(signal.reason); };
        const timer = setTimeout(() => { signal.removeEventListener("abort", stop); resolve(); }, ms);
        signal.addEventListener("abort", stop, { once: true });
    });
}
function retryAfter(headers) {
    const value = headers.get("retry-after");
    if (!value)
        return undefined;
    const seconds = Number(value);
    if (Number.isFinite(seconds))
        return Math.max(0, seconds * 1000);
    const date = Date.parse(value);
    return Number.isFinite(date) ? Math.max(0, date - Date.now()) : undefined;
}
class Transport {
    constructor(send = fetch) {
        this.send = send;
    }
    async request(spec, signal) {
        return this.send(spec.url, {
            method: spec.method ?? "GET",
            headers: spec.headers,
            body: spec.body === undefined ? undefined : JSON.stringify(spec.body),
            redirect: "error",
            signal
        });
    }
    async metadata(spec, signal) {
        for (let attempt = 0;; attempt++) {
            const response = await this.request(spec, signal);
            const retryable = [408, 429, 500, 502, 503, 504].includes(response.status);
            const wait = retryAfter(response.headers) ?? (response.status === 429 ? 2000 : 300) * (attempt + 1);
            if (retryable && attempt < 2 && wait <= 10000) {
                await response.body?.cancel();
                await pause(wait, signal);
                continue;
            }
            const body = await readText(response);
            if (!response.ok)
                throw providerError(response, body);
            try {
                const parsed = JSON.parse(body);
                if (!parsed || typeof parsed !== "object")
                    throw new Error();
                return { data: Array.isArray(parsed) ? parsed : (0, values_1.object)(parsed), headers: response.headers };
            }
            catch {
                throw new ProviderError("The provider returned an invalid JSON metadata response.", response.status);
            }
        }
    }
}
exports.Transport = Transport;
async function readText(response) {
    const reader = response.body?.getReader();
    if (!reader)
        return "";
    const decoder = new TextDecoder();
    let size = 0;
    let text = "";
    try {
        for (;;) {
            const part = await reader.read();
            if (part.done)
                return text + decoder.decode();
            size += part.value.byteLength;
            if (size > FETCH_LIMIT)
                throw new ProviderError("The response exceeded the 12 MB limit.", response.status);
            text += decoder.decode(part.value, { stream: true });
        }
    }
    finally {
        await reader.cancel().catch(() => undefined);
        reader.releaseLock();
    }
}
exports.readText = readText;
function providerError(response, body) {
    let detail;
    try {
        const parsed = (0, values_1.object)(JSON.parse(body));
        detail = (0, values_1.string)((0, values_1.object)(parsed.error).message) ?? (0, values_1.string)(parsed.message) ?? (0, values_1.string)(parsed.error);
    }
    catch { /* Keep non-JSON bodies in the raw response view. */ }
    const action = response.status === 401 ? " Check your credentials." : response.status === 403 ? " Check your credential permissions." : response.status === 429 ? " Check the rate-limit headers and retry after the reset." : "";
    return new ProviderError(`HTTP ${response.status}.${action}${detail ? " " + detail : ""}`, response.status, response.headers);
}
exports.providerError = providerError;
function quotaHeaders(provider, headers) {
    const groq = provider === "groq";
    const openai = ["openai", "azure-openai", "groq"].includes(provider);
    const rows = [];
    const add = (resource, prefix, suffix, interval) => {
        const directionFirst = provider === "anthropic";
        const key = (name) => directionFirst ? prefix + suffix + "-" + name : prefix + name + "-" + suffix;
        const limit = (0, values_1.number)(headers.get(key("limit")));
        const remaining = (0, values_1.number)(headers.get(key("remaining")));
        const reset = (0, values_1.string)(headers.get(key("reset")));
        if (limit !== undefined || remaining !== undefined || reset)
            rows.push({ resource, limit, remaining, reset, interval });
    };
    if (provider === "anthropic") {
        add("requests", "anthropic-ratelimit-", "requests", "minute");
        add("tokens", "anthropic-ratelimit-", "tokens", "minute");
        add("input tokens", "anthropic-ratelimit-", "input-tokens", "minute");
        add("output tokens", "anthropic-ratelimit-", "output-tokens", "minute");
    }
    else {
        add("requests", "x-ratelimit-", "requests", groq ? "day" : openai ? "minute" : undefined);
        add("tokens", "x-ratelimit-", "tokens", openai ? "minute" : undefined);
    }
    return rows;
}
exports.quotaHeaders = quotaHeaders;
function responseHeaders(headers) {
    const result = {};
    headers.forEach((value, key) => {
        if (/^(?:(?:x-|anthropic-)ratelimit-|retry-after$|(?:x-)?request-id$|content-type$|x-amzn-requestid$)/i.test(key))
            result[key] = value;
    });
    return result;
}
exports.responseHeaders = responseHeaders;
//# sourceMappingURL=net.js.map