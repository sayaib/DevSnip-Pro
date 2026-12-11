"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.redact = exports.redactText = exports.validateHeaders = exports.playgroundInput = exports.objectInput = exports.jsonInput = exports.connectionInput = exports.InputError = void 0;
const values_1 = require("./values");
class InputError extends Error {
}
exports.InputError = InputError;
function limited(value, label, max) {
    const text = typeof value === "string" ? value : "";
    if (text.length > max)
        throw new InputError(`${label} exceeds ${max.toLocaleString()} characters.`);
    return text;
}
function connectionInput(value) {
    const data = (0, values_1.object)(value);
    return {
        provider: limited(data.provider, "Provider", 30),
        endpoint: limited(data.endpoint, "Endpoint", 2000).trim() || undefined,
        apiVersion: limited(data.apiVersion, "API version", 40).trim() || undefined,
        region: limited(data.region, "AWS region", 40).trim() || undefined,
        profile: limited(data.profile, "AWS profile", 100).trim() || undefined,
        azureResource: limited(data.azureResource, "Azure resource ID", 400).trim() || undefined
    };
}
exports.connectionInput = connectionInput;
function jsonInput(value, label) {
    const text = limited(value, label, 500000).trim();
    if (!text)
        return undefined;
    try {
        return JSON.parse(text);
    }
    catch {
        throw new InputError(`${label} must contain valid JSON.`);
    }
}
exports.jsonInput = jsonInput;
function objectInput(value, label) {
    const json = jsonInput(value, label);
    if (json === undefined)
        return undefined;
    if (!json || typeof json !== "object" || Array.isArray(json))
        throw new InputError(`${label} must be a JSON object.`);
    return json;
}
exports.objectInput = objectInput;
function optionalNumber(value, label, min, max, integer = false) {
    if (value === "" || value === undefined)
        return undefined;
    const parsed = typeof value === "number" || typeof value === "string" ? Number(value) : NaN;
    if (!Number.isFinite(parsed) || parsed < min || parsed > max || (integer && !Number.isInteger(parsed))) {
        throw new InputError(`${label} must be ${integer ? "a whole number" : "a number"} between ${min} and ${max}.`);
    }
    return parsed;
}
function playgroundInput(value) {
    const data = (0, values_1.object)(value);
    const model = limited(data.model, "Model", 2048).trim();
    const rawPath = limited(data.rawPath, "Relative API path", 2000).trim() || undefined;
    const rawBody = objectInput(data.rawBody, "Raw JSON body");
    const stream = data.stream === true;
    if (rawPath)
        return { rawPath, rawBody, rawMethod: data.rawMethod === "GET" ? "GET" : "POST", model, stream, json: false, messages: [] };
    if (!model)
        throw new InputError("Select or enter a model or deployment ID.");
    if (rawBody)
        return { rawBody, model, stream, json: false, messages: [] };
    const turns = jsonInput(data.turns, "Conversation turns");
    if (turns !== undefined && (!Array.isArray(turns) || turns.length > 100))
        throw new InputError("Conversation turns must be a JSON array with up to 100 messages.");
    const messages = [];
    const system = limited(data.system, "System prompt", 250000);
    const user = limited(data.user, "User prompt", 500000);
    if (system.trim())
        messages.push({ role: "system", content: system });
    if (Array.isArray(turns)) {
        for (const value of turns) {
            const turn = (0, values_1.object)(value);
            if (typeof turn.content !== "string" || (turn.role !== "system" && turn.role !== "user" && turn.role !== "assistant" && turn.role !== "tool")) {
                throw new InputError("Each turn needs a system, user, assistant or tool role and text content.");
            }
            const calls = turn.toolCalls;
            if (calls !== undefined && (!Array.isArray(calls) || calls.some(call => {
                const entry = (0, values_1.object)(call);
                return !(0, values_1.string)(entry.id) || !(0, values_1.string)(entry.name) || !entry.arguments || typeof entry.arguments !== "object" || Array.isArray(entry.arguments);
            })))
                throw new InputError("Each tool call needs an ID, a name and a JSON arguments object.");
            messages.push({ role: turn.role, content: turn.content, toolCallId: (0, values_1.string)(turn.toolCallId), name: (0, values_1.string)(turn.name),
                toolCalls: calls });
        }
    }
    if (user.trim())
        messages.push({ role: "user", content: user });
    if (!messages.some(message => message.role === "user" || message.role === "tool"))
        throw new InputError("Enter a user prompt or conversation turns.");
    const tools = jsonInput(data.tools, "Tool definitions");
    if (tools !== undefined && (!Array.isArray(tools) || tools.length > 64 || tools.some(value => {
        const tool = (0, values_1.object)(value);
        return !(0, values_1.string)(tool.name) || !tool.parameters || typeof tool.parameters !== "object" || Array.isArray(tool.parameters);
    })))
        throw new InputError("Tool definitions must be an array of up to 64 objects with a name and a parameters JSON Schema.");
    return {
        model, messages, stream, json: data.json === true, schema: objectInput(data.schema, "Output JSON Schema"), tools: tools,
        maxTokens: optionalNumber(data.maxTokens, "Max output tokens", 1, 10000000, true),
        temperature: optionalNumber(data.temperature, "Temperature", 0, 2),
        topP: optionalNumber(data.topP, "Top-p", 0, 1),
        reasoning: ["minimal", "low", "medium", "high"].find(value => value === data.reasoning),
        parameters: objectInput(data.parameters, "Request parameters")
    };
}
exports.playgroundInput = playgroundInput;
function validateHeaders(text) {
    const raw = objectInput(text, "Custom headers") ?? {};
    const headers = Object.create(null);
    for (const [name, value] of Object.entries(raw)) {
        if (!/^[!#$%&'*+.^_`|~\w-]+$/.test(name) || typeof value !== "string" || /[^\t\x20-\x7e]/.test(value)) {
            throw new InputError("Custom headers must use valid HTTP names and single-line ASCII values.");
        }
        if (/^(?:authorization|proxy-authorization|cookie|host|content-type|content-length|transfer-encoding|connection|upgrade|accept-encoding|x-api-key|api-key|x-goog-api-key|anthropic-version|x-amz-.*)$/i.test(name)) {
            throw new InputError("Provider authentication and transport headers are managed by DevSnip Pro.");
        }
        headers[name.toLowerCase()] = value;
    }
    return headers;
}
exports.validateHeaders = validateHeaders;
function redactText(text, secrets, partial = false) {
    const forms = [...new Set(secrets.filter(Boolean).flatMap(secret => [secret, encodeURIComponent(secret), JSON.stringify(secret).slice(1, -1)]))]
        .sort((first, second) => second.length - first.length);
    if (partial) {
        let tail = 0;
        for (const form of forms) {
            for (let size = Math.min(form.length - 1, text.length); size > tail; size--) {
                if (text.endsWith(form.slice(0, size))) {
                    tail = size;
                    break;
                }
            }
        }
        if (tail)
            text = text.slice(0, -tail);
    }
    for (const form of forms) {
        if (form.length >= 4)
            text = text.split(form).join("[redacted]");
        else if (form === text)
            text = "[redacted]";
    }
    return text;
}
exports.redactText = redactText;
function redact(value, secrets) {
    if (typeof value === "string")
        return redactText(value, secrets);
    if (Array.isArray(value))
        return value.map(item => redact(item, secrets));
    if (!value || typeof value !== "object")
        return value;
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [redactText(key, secrets),
        /^(?:authorization|proxy-authorization|cookie|set-cookie|x-amz-security-token|password|(?:x-|x-goog-)?api[-_]?key|access[-_]?token|secret[-_]?key)$/i.test(key)
            ? "[redacted]" : redact(item, secrets)]));
}
exports.redact = redact;
//# sourceMappingURL=input.js.map