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
const assert = __importStar(require("assert"));
const adapters_1 = require("../../llm-tester/adapters");
const catalog_1 = require("../../llm-tester/catalog");
const input_1 = require("../../llm-tester/input");
const ledger_1 = require("../../llm-tester/ledger");
const net_1 = require("../../llm-tester/net");
const published_pricing_1 = require("../../llm-tester/published-pricing");
const response_1 = require("../../llm-tester/response");
const session_1 = require("../../llm-tester/session");
const run_unit_tests_1 = require("./run-unit-tests");
const signal = () => new AbortController().signal;
const key = "test-provider-credential";
const messages = [{ role: "system", content: "Be concise." }, { role: "user", content: "Hello" }];
const input = { model: "test/model", messages, maxTokens: 20, json: false, stream: false };
function json(value, status = 200, headers = {}) {
    return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json", ...headers } });
}
(0, run_unit_tests_1.suite)("LLM Tester adapters", () => {
    (0, run_unit_tests_1.test)("builds all supported runtime routes and authenticates with the native header", async () => {
        const expected = [
            ["openai", "https://api.openai.com/v1/chat/completions", "authorization"],
            ["anthropic", "https://api.anthropic.com/v1/messages", "x-api-key"],
            ["gemini", "https://generativelanguage.googleapis.com/v1beta/models/test%2Fmodel:generateContent", "x-goog-api-key"],
            ["groq", "https://api.groq.com/openai/v1/chat/completions", "authorization"],
            ["deepseek", "https://api.deepseek.com/chat/completions", "authorization"],
            ["mistral", "https://api.mistral.ai/v1/chat/completions", "authorization"],
            ["openrouter", "https://openrouter.ai/api/v1/chat/completions", "authorization"],
            ["xai", "https://api.x.ai/v1/chat/completions", "authorization"],
            ["cohere", "https://api.cohere.com/v2/chat", "authorization"],
            ["together", "https://api.together.xyz/v1/chat/completions", "authorization"],
            ["bedrock", "https://bedrock-runtime.eu-west-1.amazonaws.com/model/test%2Fmodel/converse", "authorization"],
            ["azure-openai", "https://example.openai.azure.com/openai/deployments/test%2Fmodel/chat/completions?api-version=2024-10-21", "api-key"],
            ["ollama", "http://127.0.0.1:11434/api/chat", "authorization"],
            ["custom", "http://localhost:8000/v1/chat/completions", "authorization"]
        ];
        assert.strictEqual(adapters_1.adapters.length, expected.length);
        for (const [provider, url, auth] of expected) {
            const adapter = (0, adapters_1.adapterFor)(provider);
            const configured = { provider, endpoint: provider === "azure-openai" ? "https://example.openai.azure.com" : undefined, region: "eu-west-1" };
            const { request } = await adapter.prepare(configured, { key }, input, {});
            assert.strictEqual(request.url, url);
            assert.match(new Headers(request.headers).get(auth) ?? "", /test-provider-credential$/);
            assert.ok(!request.url.includes(key));
        }
    });
    (0, run_unit_tests_1.test)("uses authenticated pagination and never makes an inference call during discovery", async () => {
        const locations = [];
        const net = new net_1.Transport(async (url, init) => {
            locations.push(String(url));
            assert.strictEqual(init?.method, "GET");
            assert.strictEqual(init?.redirect, "error");
            assert.strictEqual(new Headers(init?.headers).get("x-goog-api-key"), key);
            if (locations.length === 1)
                return json({ models: [{ name: "models/first", inputTokenLimit: 1000, outputTokenLimit: 200, supportedGenerationMethods: ["generateContent"] }], nextPageToken: "cursor+" });
            return json({ models: [{ name: "models/embed", supportedGenerationMethods: ["embedContent"] }] });
        });
        const result = await (0, adapters_1.adapterFor)("gemini").discover({ provider: "gemini" }, { key }, net, signal());
        assert.strictEqual(locations.length, 2);
        assert.strictEqual(new URL(locations[1]).searchParams.get("pageToken"), "cursor+");
        assert.deepStrictEqual(result.catalog.value?.map(model => [model.id, model.capabilities]), [["first", ["text"]], ["embed", ["embeddings"]]]);
        assert.strictEqual(result.catalog.value?.[0].outputLimit, 200);
        assert.strictEqual(result.account[0].status, "unavailable");
    });
    (0, run_unit_tests_1.test)("reports permission errors, retries metadata throttles, and caches only within a credential scope", async () => {
        let calls = 0;
        const net = new net_1.Transport(async (url, init) => {
            if (new URL(String(url)).hostname === "developers.openai.com") {
                assert.strictEqual(new Headers(init?.headers).get("authorization"), null);
                return new Response("Pricing unavailable", { status: 404 });
            }
            calls++;
            const isValid = new Headers(init?.headers).get("authorization") === "Bearer " + key;
            if (!isValid)
                return json({ error: { message: "Bad credential" } }, 401);
            return calls === 1 ? json({}, 429, { "retry-after": "0" }) : json({ data: [{ id: "live" }] });
        });
        const discovery = new session_1.Discovery(net);
        const connection = { provider: "openai" };
        const provider = (0, adapters_1.adapterFor)(connection.provider);
        const first = await discovery.refresh(provider, connection, { key }, signal(), false);
        assert.strictEqual(first.catalog.value?.[0].id, "live");
        assert.ok(first.catalog.refreshedAt);
        assert.ok(first.account.every(report => report.status === "permission restricted"));
        const cached = await discovery.refresh(provider, connection, { key }, signal(), false);
        assert.strictEqual(cached.catalog.status, "cached");
        assert.strictEqual(calls, 2);
        const rejected = await discovery.refresh(provider, connection, { key: "invalid" }, signal(), false);
        assert.strictEqual(rejected.catalog.status, "permission restricted");
        assert.strictEqual(rejected.catalog.value, undefined);
        assert.strictEqual(calls, 3);
    });
    (0, run_unit_tests_1.test)("keeps administrative credentials scoped to organization reports and preserves billing adjustments", async () => {
        const net = new net_1.Transport(async (url, init) => {
            const target = new URL(String(url));
            const auth = new Headers(init?.headers).get("authorization");
            if (target.hostname === "developers.openai.com") {
                assert.strictEqual(auth, null);
                return new Response("", { status: 404 });
            }
            if (target.pathname === "/v1/models") {
                assert.strictEqual(auth, "Bearer " + key);
                return json({ data: [{ id: "model" }] });
            }
            assert.strictEqual(auth, "Bearer admin-test-token");
            if (target.pathname.endsWith("/costs"))
                return json({
                    data: [{ results: [{ amount: { currency: "usd", value: 10 } }, { amount: { currency: "usd", value: -2 } }] }],
                    has_more: false
                });
            return json({ data: [], has_more: false });
        });
        const snapshot = await (0, adapters_1.adapterFor)("openai").discover({ provider: "openai" }, { key, admin: "admin-test-token" }, net, signal());
        assert.deepStrictEqual(snapshot.account[1].value?.spend, [{ amount: 8, currency: "USD" }]);
    });
    (0, run_unit_tests_1.test)("uses an ARM token only for Azure deployment discovery and never follows another origin", async () => {
        const net = new net_1.Transport(async (url, init) => {
            assert.strictEqual(new URL(String(url)).origin, "https://management.azure.com");
            assert.strictEqual(new Headers(init?.headers).get("authorization"), "Bearer arm-test-token");
            assert.strictEqual(new Headers(init?.headers).get("api-key"), null);
            return json({ value: [], nextLink: "https://other.invalid/steal-token" });
        });
        const connection = { provider: "azure-openai", endpoint: "https://sample.openai.azure.com",
            azureResource: "/subscriptions/abc/resourceGroups/rg/providers/Microsoft.CognitiveServices/accounts/sample" };
        const result = await (0, adapters_1.adapterFor)(connection.provider).discover(connection, { key, admin: "arm-test-token" }, net, signal());
        assert.strictEqual(result.catalog.status, "unavailable");
        assert.match(result.catalog.detail ?? "", /invalid or repeated/i);
    });
    (0, run_unit_tests_1.test)("protects credential headers, raw request routes and insecure credentialed endpoints", async () => {
        assert.throws(() => (0, input_1.validateHeaders)('{"Authorization":"credential"}'), /managed/);
        assert.throws(() => (0, input_1.validateHeaders)('{"x-sample":"line\\nbreak"}'), /single-line/);
        const custom = (0, adapters_1.adapterFor)("custom");
        await assert.rejects(custom.prepare({ provider: "custom", endpoint: "http://example.org/v1" }, { key }, input, {}), /HTTPS/);
        const openai = (0, adapters_1.adapterFor)("openai");
        for (const rawPath of ["//elsewhere.test", "/../chat", "/models?api_key=secret"]) {
            await assert.rejects(openai.prepare({ provider: "openai" }, { key }, { ...input, rawPath }, {}));
        }
        const raw = await openai.prepare({ provider: "openai" }, { key }, { ...input, rawPath: "/models", rawMethod: "GET" }, {});
        assert.strictEqual(raw.request.body, undefined);
    });
    (0, run_unit_tests_1.test)("maps multi-turn tool results and JSON Schema into native request bodies", async () => {
        const turns = [{ role: "assistant", content: "", toolCalls: [{ id: "call1", name: "lookup", arguments: { q: "item" } }] },
            { role: "tool", content: "Found", toolCallId: "call1", name: "lookup" }];
        const schema = { type: "object" };
        const options = (0, input_1.playgroundInput)({ model: "model", user: "Continue", turns: JSON.stringify(turns), schema: JSON.stringify(schema) });
        const provider = (0, adapters_1.adapterFor)("anthropic");
        const { request } = await provider.prepare({ provider: "anthropic" }, { key }, options, {});
        assert.deepStrictEqual(JSON.parse(JSON.stringify(request.body)).messages.slice(0, 2), [
            { role: "assistant", content: [{ type: "tool_use", id: "call1", name: "lookup", input: { q: "item" } }] },
            { role: "user", content: [{ type: "tool_result", tool_use_id: "call1", content: "Found" }] }
        ]);
        assert.deepStrictEqual(request.body.output_config, { format: { type: "json_schema", schema } });
    });
});
(0, run_unit_tests_1.suite)("LLM Tester pricing and usage", () => {
    (0, run_unit_tests_1.test)("normalizes price units and charges cached/reasoning tokens once", () => {
        const model = (0, catalog_1.normalizeModel)({ id: "test", pricing: { prompt: "0.000004", completion: "0.00001", input_cache_read: "0.000001", internal_reasoning: "0.00002" } }, "openrouter", "https://openrouter.ai/api/v1/models/user", "https://openrouter.ai/models");
        const rates = model?.pricing?.value;
        const usage = { input: 10, output: 20, cached: 3, reasoning: 5 };
        assert.ok(Math.abs((0, ledger_1.priceUsage)(rates, usage).amount - 0.000281) < 1e-10);
        assert.strictEqual((0, ledger_1.priceUsage)(rates, { output: 10 }), undefined);
        assert.strictEqual((0, ledger_1.estimateRequest)(rates, { ...input, rawPath: "/embeddings" }), undefined);
        const xai = (0, catalog_1.normalizeModel)({ id: "test", prompt_text_token_price: 20000, completion_text_token_price: 60000,
            long_context_threshold: 128000, prompt_text_token_price_long_context: 40000 }, "xai", "source", "pricing");
        assert.strictEqual(xai?.pricing?.value?.input, 0.000002);
        assert.strictEqual(xai?.pricing?.value?.longContext?.input, 0.000004);
        assert.strictEqual((0, ledger_1.priceUsage)(xai?.pricing?.value, { input: 128000, output: 0 })?.amount, 0.512);
    });
    (0, run_unit_tests_1.test)("parses official pricing markup only when the units and columns are recognized", () => {
        const table = "| Model | Base input tokens | 5m cache writes | 1h cache writes | Cache hits and refreshes | Output tokens |\n" +
            "| --- | --- | --- | --- | --- | --- |\n" +
            "| Example | $3 / MTok | $3.75 / MTok | $6 / MTok | $0.30 / MTok<sup>1</sup> | $15 / MTok |";
        const rates = (0, published_pricing_1.parseClaudePrices)(table).get("example");
        assert.strictEqual(rates.cacheWriteLong, 0.000006);
        assert.strictEqual((0, published_pricing_1.parseClaudePrices)(table.replace(/MTok/g, "images")).size, 0);
        assert.strictEqual((0, ledger_1.priceUsage)(rates, { input: 9, output: 4, cacheWrite: 2 }), undefined);
        assert.ok((0, ledger_1.priceUsage)(rates, { input: 9, output: 4, cacheWrite: 2, cacheWriteLong: 1 }));
    });
    (0, run_unit_tests_1.test)("uses standard OpenAI prices and Groq prices matched by model ID", () => {
        const markdown = [
            "### Standard pricing data",
            "| Model | Short context input | Short context output | Short context cached input | Short context 30m write | Short context 12h write | Long context input | Long context output | Long context cached input | Long context 30m write | Long context 12h write |",
            "| example-model | $1 | $2 | - | - | - | $3 | $4 | - | - | - |",
            "| Model | Input | Output | Cached input |",
            "| another-model | $5 | $10 | $1 |",
            "Short context: ≤272K input tokens. Long context: >272K input tokens.",
            "### Batch pricing data",
            "| Model | Input | Output | Cached input |",
            "| another-model | $2.50 | $5 | $0.50 |"
        ].join("\n");
        const prices = (0, published_pricing_1.parseOpenAIPrices)(markdown);
        assert.strictEqual(prices.get("example-model")?.longContext?.threshold, 272001);
        assert.strictEqual(prices.get("another-model")?.input, 0.000005);
        const groq = (0, published_pricing_1.parseGroqPrices)("| MODEL ID | SPEED (T/SEC) | PRICE PER 1M TOKENS |\n" +
            "| [Example](/docs/model/org/model)org/model | 900 | $0.33 input$0.71 output |");
        assert.strictEqual(groq.get("org/model")?.output, 0.00000071);
    });
    (0, run_unit_tests_1.test)("normalizes cache, reasoning, and provider-reported cost independently", () => {
        const anth = (0, response_1.parseResponse)("anthropic", "anthropic", { usage: { input_tokens: 4, output_tokens: 7, cache_read_input_tokens: 10, cache_creation_input_tokens: 5 } });
        assert.deepStrictEqual([anth.usage.input, anth.usage.cached, anth.usage.total], [19, 10, 26]);
        const parsed = (0, response_1.parseResponse)("openrouter", "openai", { usage: { prompt_tokens: 12, completion_tokens: 6, cost: 0,
                prompt_tokens_details: { cached_tokens: 7 }, completion_tokens_details: { reasoning_tokens: 2 } } });
        assert.deepStrictEqual(parsed.billed, { currency: "USD", amount: 0 });
        assert.strictEqual(parsed.usage.reasoning, 2);
        const rate = (0, net_1.quotaHeaders)("groq", new Headers({ "x-ratelimit-limit-requests": "11", "x-ratelimit-remaining-tokens": "22" }));
        assert.deepStrictEqual(rate.map(value => value.interval), ["day", "minute"]);
    });
});
(0, run_unit_tests_1.suite)("LLM Tester request pipeline", () => {
    (0, run_unit_tests_1.test)("streams split events, sanitizes credentials, and tracks only usage metadata", async () => {
        const frames = [
            'data: {"choices":[{"delta":{"content":"test-provider-"}}]}\r\n\r\n',
            'data: {"choices":[{"delta":{"content":"credential"}}]}\n\n',
            'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
            'data: {"usage":{"prompt_tokens":21,"completion_tokens":3}}\n\n',
            "data: [DONE]\n\n"
        ].join("");
        const stream = new ReadableStream({
            start(controller) {
                for (let i = 0; i < frames.length; i += 7)
                    controller.enqueue(new TextEncoder().encode(frames.slice(i, i + 7)));
                controller.close();
            }
        });
        const net = new net_1.Transport(async (_url, init) => {
            assert.strictEqual(new Headers(init?.headers).get("authorization"), "Bearer " + key);
            return new Response(stream, { headers: { "content-type": "text/event-stream" } });
        });
        const seen = [];
        const result = await (0, session_1.runRequest)(net, (0, adapters_1.adapterFor)("openai"), { provider: "openai" }, { key }, { ...input, stream: true }, undefined, { "x-custom-secret": "header-value" }, signal(), { preview: data => seen.push(data), progress: data => seen.push(data) });
        assert.strictEqual(result.text, "[redacted]");
        assert.strictEqual(result.usage.output, 3);
        const exported = (0, ledger_1.exportHistory)([(0, session_1.historyEntry)(result)], "json");
        assert.ok(!JSON.stringify(seen).includes(key));
        assert.ok(!JSON.stringify(seen).includes("header-value"));
        assert.ok(!exported.includes("Hello") && !exported.includes(key));
        assert.strictEqual((0, input_1.redactText)("reply test-provider-", [key], true), "reply ");
    });
    (0, run_unit_tests_1.test)("never resends inference on rate limits and returns a sanitized error", async () => {
        let calls = 0;
        const net = new net_1.Transport(async () => {
            calls++;
            return json({ error: { message: "Please retry " + key } }, 429, { "retry-after": "1" });
        });
        const result = await (0, session_1.runRequest)(net, (0, adapters_1.adapterFor)("openai"), { provider: "openai" }, { key }, input, undefined, {}, signal(), { preview() { }, progress() { } });
        assert.strictEqual(calls, 1);
        assert.strictEqual(result.outcome, "failed");
        assert.strictEqual(result.headers["retry-after"], "1");
        assert.match(result.error ?? "", /429.*\[redacted\]/);
        assert.ok(!JSON.stringify(result).includes(key));
    });
    (0, run_unit_tests_1.test)("decodes Bedrock AWS binary event frames across chunk boundaries", async () => {
        const frames = [
            "AAAAYAAAADYzqj29DTptZXNzYWdlLXR5cGUHAAVldmVudAs6ZXZlbnQtdHlwZQcAEWNvbnRlbnRCbG9ja0RlbHRheyJkZWx0YSI6eyJ0ZXh0IjoiaGVsbG8ifX3D675f",
            "AAAAWQAAADB2+EJ/DTptZXNzYWdlLXR5cGUHAAVldmVudAs6ZXZlbnQtdHlwZQcAC21lc3NhZ2VTdG9weyJzdG9wUmVhc29uIjoiZW5kX3R1cm4ife9PAsc=",
            "AAAAewAAAC2u/1LCDTptZXNzYWdlLXR5cGUHAAVldmVudAs6ZXZlbnQtdHlwZQcACG1ldGFkYXRheyJ1c2FnZSI6eyJpbnB1dFRva2VucyI6NDAsIm91dHB1dFRva2VucyI6MiwidG90YWxUb2tlbnMiOjQyfX0YSqoN"
        ].map(value => Buffer.from(value, "base64"));
        const bytes = Buffer.concat(frames);
        const stream = new ReadableStream({
            start(controller) {
                for (let i = 0; i < bytes.length; i += 11)
                    controller.enqueue(bytes.subarray(i, i + 11));
                controller.close();
            }
        });
        const parsed = await (0, response_1.readStream)(new Response(stream), "bedrock", "bedrock", () => undefined);
        assert.strictEqual(parsed.text, "hello");
        assert.deepStrictEqual(parsed.usage, { input: 40, output: 2, total: 42 });
    });
    (0, run_unit_tests_1.test)("rejects a truncated stream and propagates cancellation and timeout", async () => {
        await assert.rejects((0, response_1.readStream)(new Response('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'), "openai", "openai", () => undefined), /before.*completion/);
        const controller = new AbortController();
        const maxTime = (0, net_1.deadline)(controller.signal, 50);
        controller.abort();
        assert.strictEqual(maxTime.signal.aborted, true);
        assert.strictEqual(maxTime.timedOut(), false);
        maxTime.dispose();
        const expires = (0, net_1.deadline)(signal(), 1);
        await new Promise(resolve => expires.signal.addEventListener("abort", () => resolve(), { once: true }));
        assert.strictEqual(expires.timedOut(), true);
        expires.dispose();
    });
});
//# sourceMappingURL=llm-tester.unit.js.map