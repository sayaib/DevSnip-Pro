"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.readStream = exports.parseResponse = void 0;
const llm_providers_1 = require("../services/llm-providers");
const net_1 = require("./net");
const values_1 = require("./values");
function sum(input, output) {
    return input !== undefined && output !== undefined ? input + output : undefined;
}
function parseResponse(provider, protocol, payload) {
    const data = (0, values_1.object)(payload);
    if (protocol === "gemini") {
        const usage = (0, values_1.object)(data.usageMetadata);
        const parts = (0, values_1.rows)((0, values_1.object)((0, values_1.rows)(data.candidates)[0]?.content).parts);
        const reasoning = (0, values_1.number)(usage.thoughtsTokenCount);
        return { text: parts.filter(part => part.thought !== true).map(part => (0, values_1.string)(part.text) ?? "").join(""),
            tools: parts.flatMap(part => part.functionCall ? [part.functionCall] : []),
            usage: { input: (0, values_1.number)(usage.promptTokenCount), output: sum((0, values_1.number)(usage.candidatesTokenCount), reasoning ?? 0),
                total: (0, values_1.number)(usage.totalTokenCount), reasoning, cached: (0, values_1.number)(usage.cachedContentTokenCount) } };
    }
    if (protocol === "cohere" || protocol === "bedrock") {
        const cohere = protocol === "cohere";
        const message = (0, values_1.object)(cohere ? data.message : (0, values_1.object)(data.output).message);
        const content = (0, values_1.rows)(message.content);
        const usage = cohere ? (0, values_1.object)((0, values_1.object)(data.usage).tokens) : (0, values_1.object)(data.usage);
        const cached = (0, values_1.number)(usage.cacheReadInputTokens);
        const cacheWrite = (0, values_1.number)(usage.cacheWriteInputTokens);
        const uncached = (0, values_1.number)(cohere ? usage.input_tokens : usage.inputTokens);
        return { text: content.map(part => (0, values_1.string)(part.text) ?? "").join(""),
            usage: { input: uncached === undefined ? undefined : uncached + (cached ?? 0) + (cacheWrite ?? 0),
                output: (0, values_1.number)(cohere ? usage.output_tokens : usage.outputTokens), cached, cacheWrite, total: (0, values_1.number)(usage.totalTokens) },
            tools: cohere ? message.tool_calls : content.flatMap(part => part.toolUse ? [part.toolUse] : []) };
    }
    const core = (0, llm_providers_1.parseChatResponse)(protocol === "openai" ? "openai" : protocol, payload);
    const usage = (0, values_1.object)(data.usage);
    const anth = protocol === "anthropic";
    const cached = (0, values_1.number)(anth ? usage.cache_read_input_tokens :
        (0, values_1.object)(usage.prompt_tokens_details).cached_tokens ?? usage.prompt_cache_hit_tokens);
    const cacheWrite = (0, values_1.number)(anth ? usage.cache_creation_input_tokens : (0, values_1.object)(usage.prompt_tokens_details).cache_write_tokens);
    const cacheWriteLong = anth ? (0, values_1.number)((0, values_1.object)(usage.cache_creation).ephemeral_1h_input_tokens) : undefined;
    const reasoning = (0, values_1.number)(anth ? usage.thinking_tokens : (0, values_1.object)(usage.completion_tokens_details).reasoning_tokens);
    const prompt = (0, values_1.number)(core.usage.promptTokens);
    const input = anth && prompt !== undefined ? prompt + (cached ?? 0) + (cacheWrite ?? 0) : prompt;
    const output = (0, values_1.number)(core.usage.completionTokens);
    const cost = provider === "openrouter" ? (0, values_1.number)(usage.cost) : undefined;
    return {
        text: core.text, tools: protocol === "ollama" ? (0, values_1.object)(data.message).tool_calls : core.toolCalls,
        usage: { input, output, cached, cacheWrite, cacheWriteLong, reasoning, total: anth ? sum(input, output) : (0, values_1.number)(core.usage.totalTokens) ?? sum(input, output) },
        billed: cost === undefined ? undefined : { amount: cost, currency: "USD" }
    };
}
exports.parseResponse = parseResponse;
function mergeUsage(target, update) {
    for (const field of Object.keys(update)) {
        if (update[field] !== undefined)
            target[field] = update[field];
    }
}
function crc32(bytes) {
    let crc = 0xffffffff;
    for (const byte of bytes) {
        crc ^= byte;
        for (let n = 0; n < 8; n++)
            crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
    return (~crc) >>> 0;
}
function awsEvent(frame) {
    const headerLength = frame.readUInt32BE(4);
    const end = 12 + headerLength;
    if (end > frame.length - 4 || crc32(frame.subarray(0, 8)) !== frame.readUInt32BE(8) ||
        crc32(frame.subarray(0, -4)) !== frame.readUInt32BE(frame.length - 4))
        throw new Error("Invalid AWS event-stream frame.");
    const headers = {};
    for (let pos = 12; pos < end;) {
        const length = frame[pos++];
        const key = frame.toString("utf8", pos, pos + length);
        pos += length;
        if (pos + 3 > end || frame[pos++] !== 7)
            throw new Error("Unexpected AWS event-stream header.");
        const size = frame.readUInt16BE(pos);
        pos += 2;
        if (pos + size > end)
            throw new Error("Invalid AWS event-stream header.");
        headers[key] = frame.toString("utf8", pos, pos + size);
        pos += size;
    }
    return { event: headers[":event-type"] ?? headers[":exception-type"] ?? headers[":error-code"] ?? "",
        data: frame.toString("utf8", end, frame.length - 4) };
}
async function readStream(response, provider, protocol, progress) {
    var _a;
    const reader = response.body?.getReader();
    if (!reader)
        throw new Error("The response did not include a readable stream.");
    const binary = protocol === "bedrock";
    const ndjson = protocol === "ollama" || /ndjson/.test(response.headers.get("content-type") ?? "");
    const decoder = new TextDecoder();
    const result = { text: "", usage: {}, raw: "" };
    const tools = [];
    let pending = "";
    let bytes = Buffer.alloc(0);
    let size = 0;
    let terminal = false;
    let lastUpdate = 0;
    function consume(value, event = "") {
        if (value.trim() === "[DONE]") {
            terminal = true;
            return;
        }
        let data;
        try {
            data = (0, values_1.object)(JSON.parse(value));
        }
        catch {
            throw new Error("The provider sent an invalid JSON stream event.");
        }
        const kind = (0, values_1.string)(data.type) ?? event;
        const error = data.error ?? (/(?:error|exception)$/i.test(kind) ? data : undefined);
        if (error)
            throw new net_1.ProviderError((0, values_1.string)((0, values_1.object)(error).message) ?? (0, values_1.string)(error) ?? "The provider reported a streaming error.", response.status);
        const choice = (0, values_1.rows)(data.choices)[0];
        const delta = (0, values_1.object)(data.delta);
        let parsed = parseResponse(provider, protocol, data);
        switch (protocol) {
            case "anthropic": {
                if (kind === "message_start")
                    parsed = parseResponse(provider, protocol, data.message);
                if (kind === "message_stop")
                    terminal = true;
                if (kind === "content_block_delta")
                    parsed.text = (0, values_1.string)(delta.text) ?? "";
                if (kind === "content_block_start" && (0, values_1.object)(data.content_block).type === "tool_use")
                    tools.push(data);
                if (delta.type === "input_json_delta")
                    tools.push(data);
                break;
            }
            case "cohere": {
                if (kind === "message-end") {
                    terminal = true;
                    parsed = parseResponse(provider, protocol, { usage: delta.usage });
                }
                else if (kind === "content-delta")
                    parsed.text = (0, values_1.string)((0, values_1.object)((0, values_1.object)(delta.message).content).text) ?? "";
                else if (kind.startsWith("tool-call-"))
                    tools.push(data);
                break;
            }
            case "bedrock": {
                if (event === "messageStop")
                    terminal = true;
                if (event === "contentBlockDelta")
                    parsed.text = (0, values_1.string)(delta.text) ?? "";
                if ((0, values_1.object)(data.start).toolUse || delta.toolUse)
                    tools.push({ event, ...data });
                break;
            }
            case "openai": {
                if (choice?.finish_reason)
                    terminal = true;
                const change = (0, values_1.object)(choice?.delta);
                if (choice?.delta)
                    parsed.text = (0, values_1.string)(change.content) ?? "";
                if (change.tool_calls)
                    tools.push(change.tool_calls);
                break;
            }
            case "gemini":
                if ((0, values_1.rows)(data.candidates)[0]?.finishReason)
                    terminal = true;
                break;
            case "ollama":
                if (data.done === true)
                    terminal = true;
                break;
        }
        mergeUsage(result.usage, parsed.usage);
        if (parsed.billed)
            result.billed = parsed.billed;
        if (Array.isArray(parsed.tools) && parsed.tools.length)
            tools.push(parsed.tools);
        result.text += parsed.text;
        result.raw += (event ? event + " " : "") + value + "\n";
        if (parsed.text && Date.now() - lastUpdate >= 60) {
            lastUpdate = Date.now();
            progress(result.text);
        }
    }
    function readLine(input) {
        if (ndjson) {
            if (input.trim())
                consume(input);
            return;
        }
        const data = input.split(/\r?\n/).filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n");
        if (data)
            consume(data);
    }
    try {
        for (;;) {
            const part = await reader.read();
            if (part.done)
                break;
            size += part.value.byteLength;
            if (size > 12 * 1024 * 1024)
                throw new Error("The stream exceeded the 12 MB limit.");
            if (binary) {
                bytes = Buffer.concat([bytes, Buffer.from(part.value)]);
                while (bytes.length >= 12) {
                    const length = bytes.readUInt32BE(0);
                    if (length < 16 || length > 12 * 1024 * 1024)
                        throw new Error("Invalid AWS event-stream frame size.");
                    if (length > bytes.length)
                        break;
                    const frame = awsEvent(bytes.subarray(0, length));
                    consume(frame.data, frame.event);
                    bytes = bytes.subarray(length);
                }
            }
            else {
                pending += decoder.decode(part.value, { stream: true });
                const chunks = pending.split(ndjson ? /\r?\n/ : /\r?\n\r?\n/);
                pending = chunks.pop() ?? "";
                for (const chunk of chunks)
                    readLine(chunk);
            }
        }
        if (!binary)
            readLine(pending + decoder.decode());
        if (bytes.length || !terminal)
            throw new Error("The stream ended before the provider signaled completion.");
        (_a = result.usage).total ?? (_a.total = sum(result.usage.input, result.usage.output));
        result.tools = tools;
        return result;
    }
    finally {
        await reader.cancel().catch(() => undefined);
        reader.releaseLock();
    }
}
exports.readStream = readStream;
//# sourceMappingURL=response.js.map