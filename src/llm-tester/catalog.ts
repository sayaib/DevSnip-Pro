import { Capability, JsonObject, Model, Prices, Sourced } from "./types";
import { boolean, list, number, object, string } from "./values";

export function live<T>(source: string, value: T, detail?: string): Sourced<T> {
  return { source, value, detail, status: "live", refreshedAt: new Date().toISOString() };
}

function capabilities(row: JsonObject): Capability[] {
  const declared = object(row.capabilities);
  const modalities = [...list(row.inputModalities), ...list(row.outputModalities),
    ...list(row.input_modalities), ...list(row.output_modalities),
    ...list(object(row.architecture).input_modalities), ...list(object(row.architecture).output_modalities),
    ...list(row.modalities)].map(value => value.toLowerCase());
  const methods = [...list(row.supportedGenerationMethods), ...list(row.endpoints), ...list(row.supported_parameters), ...list(row.features)];
  const flag = (key: string) => declared[key] === true || declared[key] === "true" || object(declared[key]).supported === true;
  const result: Capability[] = [];
  if (modalities.includes("text") || flag("completion_chat") || flag("chat_completion") ||
    methods.some(method => ["chat", "generateContent"].includes(method)) || row.type === "chat") result.push("text");
  if (modalities.includes("image") || flag("vision") || flag("image_input") ||
    object(object(declared.input).image).supported === true) result.push("vision");
  if (modalities.includes("audio") || flag("audio") || flag("audio_input") || flag("audio_output")) result.push("audio");
  if (list(declared.reasoning_effort).length || flag("reasoning") || flag("thinking") || methods.includes("reasoning")) result.push("reasoning");
  if (flag("function_calling") || flag("tools") || flag("tool_use") || methods.includes("tools")) result.push("function calling");
  if (row.responseStreamingSupported === true || flag("streaming") || methods.includes("streamGenerateContent")) result.push("streaming");
  if (flag("completion_embed") || modalities.includes("embedding") || modalities.includes("embeddings") || flag("embeddings") || row.type === "embedding" || methods.some(method => ["embed", "embedContent", "batchEmbedContents"].includes(method))) result.push("embeddings");
  return result;
}

export function usdPrices(row: JsonObject, provider: string): Prices | undefined {
  const p = object(row.pricing);
  const fields: Omit<Prices, "currency"> = provider === "openrouter" ? {
    input: number(p.prompt), output: number(p.completion), cached: number(p.input_cache_read),
    cacheWrite: number(p.input_cache_write), reasoning: number(p.internal_reasoning),
    image: number(p.image), audio: number(p.audio), embedding: number(p.embedding)
  } : provider === "together" ? {
    input: perMillion(p.input), output: perMillion(p.output), cached: perMillion(p.cached_input)
  } : provider === "xai" ? {
    input: centsPerHundredMillion(row.prompt_text_token_price), cached: centsPerHundredMillion(row.cached_prompt_text_token_price),
    output: centsPerHundredMillion(row.completion_text_token_price), image: centsPerHundredMillion(row.image_price)
  } : {};
  if (!Object.values(fields).some(value => value !== undefined)) return undefined;
  const threshold = provider === "xai" ? number(row.long_context_threshold) : undefined;
  return { currency: "USD", ...fields, longContext: threshold ? {
    threshold, input: centsPerHundredMillion(row.prompt_text_token_price_long_context) || fields.input,
    output: centsPerHundredMillion(row.completion_text_token_price_long_context) || fields.output,
    cached: centsPerHundredMillion(row.cached_prompt_text_token_price_long_context) || fields.cached
  } : undefined };
}

function perMillion(value: unknown): number | undefined {
  const price = number(value);
  return price === undefined ? undefined : price / 1_000_000;
}

function centsPerHundredMillion(value: unknown): number | undefined {
  const price = number(value);
  return price === undefined ? undefined : price / 10_000_000_000;
}

export function normalizeModel(row: JsonObject, provider: string, source: string, pricingUrl: string): Model | undefined {
  const model = object(row.model);
  const id = string(row.id) ?? string(row.modelId) ?? string(row.inferenceProfileArn) ?? string(row.name);
  if (!id) return undefined;
  const pricing = usdPrices(row, provider);
  const deprecation = string(row.deprecation_date) ?? string(row.deprecated_at) ??
    (row.is_deprecated === true || row.deprecated === true ? "Deprecated" : (object(row.modelLifecycle).status === "LEGACY" ? "Legacy" : undefined));
  return {
    id: provider === "gemini" ? id.replace(/^models\//, "") : id,
    name: string(row.displayName) ?? string(row.display_name) ?? string(row.modelName) ?? string(row.inferenceProfileName) ?? string(model.name) ?? string(row.name) ?? id,
    version: string(row.version) ?? string(model.version),
    context: number(row.context_length) ?? number(row.context_window) ?? number(row.max_context_length),
    inputLimit: number(row.inputTokenLimit) ?? number(row.max_input_tokens),
    outputLimit: number(row.outputTokenLimit) ?? number(row.max_output_tokens) ?? number(row.max_completion_tokens) ??
      (provider === "anthropic" ? number(row.max_tokens) : undefined) ??
      number(object(row.top_provider).max_completion_tokens),
    capabilities: capabilities(row),
    availability: string(row.lifecycle) ?? string(object(row.modelLifecycle).status) ?? string(row.provisioningState) ?? string(row.status) ?? (row.active === true ? "Active" : row.active === false ? "Inactive" : undefined),
    deprecation,
    freeTier: boolean(row.free_tier),
    pricing: pricing ? live(source, pricing, provider === "openrouter" ? "Catalog rates can vary by route and exclude ancillary fees." : undefined) :
      { status: "unavailable", source: pricingUrl, detail: "The model API did not return machine-readable prices." }
  };
}

export function ollamaDetails(model: Model, data: JsonObject, source: string): Model {
  const caps = list(data.capabilities);
  const info = object(data.model_info);
  const architecture = string(info["general.architecture"]);
  const capabilities = new Set(model.capabilities);
  if (caps.includes("completion")) { capabilities.add("text"); capabilities.add("streaming"); }
  if (caps.includes("vision")) capabilities.add("vision");
  if (caps.includes("thinking")) capabilities.add("reasoning");
  if (caps.includes("embedding")) capabilities.add("embeddings");
  if (caps.includes("tools")) capabilities.add("function calling");
  return {
    ...model, capabilities: [...capabilities],
    context: architecture ? number(info[architecture + ".context_length"]) : undefined,
    version: model.version,
    pricing: { source, status: "unavailable", detail: "The server did not publish pricing." }
  };
}
