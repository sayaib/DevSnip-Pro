"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.ollamaDetails = exports.normalizeModel = exports.usdPrices = exports.live = void 0;
const values_1 = require("./values");
function live(source, value, detail) {
    return { source, value, detail, status: "live", refreshedAt: new Date().toISOString() };
}
exports.live = live;
function capabilities(row) {
    const declared = (0, values_1.object)(row.capabilities);
    const modalities = [...(0, values_1.list)(row.inputModalities), ...(0, values_1.list)(row.outputModalities),
        ...(0, values_1.list)(row.input_modalities), ...(0, values_1.list)(row.output_modalities),
        ...(0, values_1.list)((0, values_1.object)(row.architecture).input_modalities), ...(0, values_1.list)((0, values_1.object)(row.architecture).output_modalities),
        ...(0, values_1.list)(row.modalities)].map(value => value.toLowerCase());
    const methods = [...(0, values_1.list)(row.supportedGenerationMethods), ...(0, values_1.list)(row.endpoints), ...(0, values_1.list)(row.supported_parameters), ...(0, values_1.list)(row.features)];
    const flag = (key) => declared[key] === true || declared[key] === "true" || (0, values_1.object)(declared[key]).supported === true;
    const result = [];
    if (modalities.includes("text") || flag("completion_chat") || flag("chat_completion") ||
        methods.some(method => ["chat", "generateContent"].includes(method)) || row.type === "chat")
        result.push("text");
    if (modalities.includes("image") || flag("vision") || flag("image_input") ||
        (0, values_1.object)((0, values_1.object)(declared.input).image).supported === true)
        result.push("vision");
    if (modalities.includes("audio") || flag("audio") || flag("audio_input") || flag("audio_output"))
        result.push("audio");
    if ((0, values_1.list)(declared.reasoning_effort).length || flag("reasoning") || flag("thinking") || methods.includes("reasoning"))
        result.push("reasoning");
    if (flag("function_calling") || flag("tools") || flag("tool_use") || methods.includes("tools"))
        result.push("function calling");
    if (row.responseStreamingSupported === true || flag("streaming") || methods.includes("streamGenerateContent"))
        result.push("streaming");
    if (flag("completion_embed") || modalities.includes("embedding") || modalities.includes("embeddings") || flag("embeddings") || row.type === "embedding" || methods.some(method => ["embed", "embedContent", "batchEmbedContents"].includes(method)))
        result.push("embeddings");
    return result;
}
function usdPrices(row, provider) {
    const p = (0, values_1.object)(row.pricing);
    const fields = provider === "openrouter" ? {
        input: (0, values_1.number)(p.prompt), output: (0, values_1.number)(p.completion), cached: (0, values_1.number)(p.input_cache_read),
        cacheWrite: (0, values_1.number)(p.input_cache_write), reasoning: (0, values_1.number)(p.internal_reasoning),
        image: (0, values_1.number)(p.image), audio: (0, values_1.number)(p.audio), embedding: (0, values_1.number)(p.embedding)
    } : provider === "together" ? {
        input: perMillion(p.input), output: perMillion(p.output), cached: perMillion(p.cached_input)
    } : provider === "xai" ? {
        input: centsPerHundredMillion(row.prompt_text_token_price), cached: centsPerHundredMillion(row.cached_prompt_text_token_price),
        output: centsPerHundredMillion(row.completion_text_token_price), image: centsPerHundredMillion(row.image_price)
    } : {};
    if (!Object.values(fields).some(value => value !== undefined))
        return undefined;
    const threshold = provider === "xai" ? (0, values_1.number)(row.long_context_threshold) : undefined;
    return { currency: "USD", ...fields, longContext: threshold ? {
            threshold, input: centsPerHundredMillion(row.prompt_text_token_price_long_context) || fields.input,
            output: centsPerHundredMillion(row.completion_text_token_price_long_context) || fields.output,
            cached: centsPerHundredMillion(row.cached_prompt_text_token_price_long_context) || fields.cached
        } : undefined };
}
exports.usdPrices = usdPrices;
function perMillion(value) {
    const price = (0, values_1.number)(value);
    return price === undefined ? undefined : price / 1000000;
}
function centsPerHundredMillion(value) {
    const price = (0, values_1.number)(value);
    return price === undefined ? undefined : price / 10000000000;
}
function normalizeModel(row, provider, source, pricingUrl) {
    const model = (0, values_1.object)(row.model);
    const id = (0, values_1.string)(row.id) ?? (0, values_1.string)(row.modelId) ?? (0, values_1.string)(row.inferenceProfileArn) ?? (0, values_1.string)(row.name);
    if (!id)
        return undefined;
    const pricing = usdPrices(row, provider);
    const deprecation = (0, values_1.string)(row.deprecation_date) ?? (0, values_1.string)(row.deprecated_at) ??
        (row.is_deprecated === true || row.deprecated === true ? "Deprecated" : ((0, values_1.object)(row.modelLifecycle).status === "LEGACY" ? "Legacy" : undefined));
    return {
        id: provider === "gemini" ? id.replace(/^models\//, "") : id,
        name: (0, values_1.string)(row.displayName) ?? (0, values_1.string)(row.display_name) ?? (0, values_1.string)(row.modelName) ?? (0, values_1.string)(row.inferenceProfileName) ?? (0, values_1.string)(model.name) ?? (0, values_1.string)(row.name) ?? id,
        version: (0, values_1.string)(row.version) ?? (0, values_1.string)(model.version),
        context: (0, values_1.number)(row.context_length) ?? (0, values_1.number)(row.context_window) ?? (0, values_1.number)(row.max_context_length),
        inputLimit: (0, values_1.number)(row.inputTokenLimit) ?? (0, values_1.number)(row.max_input_tokens),
        outputLimit: (0, values_1.number)(row.outputTokenLimit) ?? (0, values_1.number)(row.max_output_tokens) ?? (0, values_1.number)(row.max_completion_tokens) ??
            (provider === "anthropic" ? (0, values_1.number)(row.max_tokens) : undefined) ??
            (0, values_1.number)((0, values_1.object)(row.top_provider).max_completion_tokens),
        capabilities: capabilities(row),
        availability: (0, values_1.string)(row.lifecycle) ?? (0, values_1.string)((0, values_1.object)(row.modelLifecycle).status) ?? (0, values_1.string)(row.provisioningState) ?? (0, values_1.string)(row.status) ?? (row.active === true ? "Active" : row.active === false ? "Inactive" : undefined),
        deprecation,
        freeTier: (0, values_1.boolean)(row.free_tier),
        pricing: pricing ? live(source, pricing, provider === "openrouter" ? "Catalog rates can vary by route and exclude ancillary fees." : undefined) :
            { status: "unavailable", source: pricingUrl, detail: "The model API did not return machine-readable prices." }
    };
}
exports.normalizeModel = normalizeModel;
function ollamaDetails(model, data, source) {
    const caps = (0, values_1.list)(data.capabilities);
    const info = (0, values_1.object)(data.model_info);
    const architecture = (0, values_1.string)(info["general.architecture"]);
    const capabilities = new Set(model.capabilities);
    if (caps.includes("completion")) {
        capabilities.add("text");
        capabilities.add("streaming");
    }
    if (caps.includes("vision"))
        capabilities.add("vision");
    if (caps.includes("thinking"))
        capabilities.add("reasoning");
    if (caps.includes("embedding"))
        capabilities.add("embeddings");
    if (caps.includes("tools"))
        capabilities.add("function calling");
    return {
        ...model, capabilities: [...capabilities],
        context: architecture ? (0, values_1.number)(info[architecture + ".context_length"]) : undefined,
        version: model.version,
        pricing: { source, status: "unavailable", detail: "The server did not publish pricing." }
    };
}
exports.ollamaDetails = ollamaDetails;
//# sourceMappingURL=catalog.js.map