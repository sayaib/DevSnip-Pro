import { resolveAwsCredentials, signRequest } from "../database/cloud-auth/aws";
import { buildChatRequest, ProviderId } from "../services/llm-providers";
import { accounts } from "./accounts";
import { live, normalizeModel, ollamaDetails } from "./catalog";
import { redact } from "./input";
import { addPublishedPrices } from "./published-pricing";
import { deadline, ProviderError, quotaHeaders, Transport } from "./net";
import { Connection, Credentials, JsonObject, Model, Playground, Prepared, RequestSpec, Snapshot, Sourced } from "./types";
import { object, rows, string } from "./values";

type Protocol = Prepared["protocol"];
interface Page {
  field?: string;
  token?: { request: string; response: string; more?: string };
  offsetPageSize?: number;
}
type Authorize = (request: RequestSpec) => RequestSpec;

export interface ProviderAdapter {
  id: string;
  name: string;
  base: string;
  pricing: string;
  environment: string[];
  protocol: Protocol;
  admin?: string;
  configure?: "azure" | "aws" | "endpoint";
  optionalKey?: boolean;
  discover(connection: Connection, credentials: Credentials, transport: Transport, signal: AbortSignal): Promise<Snapshot>;
  prepare(connection: Connection, credentials: Credentials, input: Playground, custom: Record<string, string>): Promise<Prepared>;
  details?(connection: Connection, credentials: Credentials, model: Model, transport: Transport, signal: AbortSignal): Promise<Model>;
}

type Descriptor = Omit<ProviderAdapter, "discover" | "prepare" | "details"> & {
  catalog?: string;
  page?: Page;
};

function catalogError(error: unknown, source: string): Sourced<Model[]> {
  const known = error instanceof ProviderError;
  return { source, status: known && [401, 403, 498].includes(error.status ?? 0) ? "permission restricted" : "unavailable",
    detail: known ? error.message : "The metadata request failed. Check the endpoint and network connection." };
}

export function connectionBase(provider: ProviderAdapter, connection: Connection, key?: string): string {
  if (provider.configure !== "endpoint" && provider.configure !== "azure") return provider.base;
  const defaultUrl = provider.base;
  if (provider.configure === "azure" && !connection.endpoint) throw new Error("Enter the Azure OpenAI resource endpoint.");
  let url: URL;
  try { url = new URL(connection.endpoint || defaultUrl); } catch { throw new Error("Enter a valid endpoint URL."); }
  if (url.username || url.password || url.search || url.hash) throw new Error("Endpoint URLs must omit credentials, query strings and fragments.");
  if (provider.configure === "azure") {
    if (url.protocol !== "https:" || !/^[a-z\d-]+\.(openai\.azure\.com|cognitiveservices\.azure\.com)$/.test(url.hostname)
      || url.pathname !== "/" || url.port) throw new Error("Use an HTTPS Azure OpenAI resource endpoint without a path or port.");
  } else if (url.protocol !== "https:") {
    const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if (url.protocol !== "http:" || (key && !loopback)) throw new Error("Use HTTPS for authenticated endpoints outside loopback.");
  }
  const base = url.toString().replace(/\/+$/, "");
  return provider.id === "ollama" ? base.replace(/\/v1$/, "") : base;
}

function headers(provider: Descriptor, key?: string): Record<string, string> {
  const result: Record<string, string> = {};
  if (provider.protocol === "anthropic") result["anthropic-version"] = "2023-06-01";
  if (!key) return result;
  if (provider.protocol === "anthropic") result["x-api-key"] = key;
  else if (provider.protocol === "gemini") result["x-goog-api-key"] = key;
  else if (provider.configure === "azure") result["api-key"] = key;
  else result.Authorization = `Bearer ${key}`;
  return result;
}

function identity(request: RequestSpec): RequestSpec { return request; }

function awsRegion(connection: Connection): string {
  const region = connection.region || process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || "us-east-1";
  if (!/^[a-z]{2}(?:-[a-z]+)+-\d$/.test(region) || region.startsWith("cn-") || region.startsWith("us-gov-")) {
    throw new Error("Enter a commercial AWS region, such as us-east-1.");
  }
  return region;
}

async function awsAuthorization(connection: Connection, credentials: Credentials): Promise<{ authorize: Authorize; sensitive: string[] }> {
  if (credentials.key) return {
    sensitive: [credentials.key],
    authorize: request => ({ ...request, headers: { ...request.headers, Authorization: `Bearer ${credentials.key}` } })
  };
  const aws = await resolveAwsCredentials({
    kind: "dynamodb", ssl: true, options: connection.profile ? { auth: "profile", profile: connection.profile } : {}
  }).catch(() => { throw new Error("AWS credentials could not be loaded. Check your AWS environment or profile and renew any expired session."); });
  const region = awsRegion(connection);
  return { sensitive: [aws.accessKeyId, aws.secretAccessKey, aws.sessionToken ?? ""], authorize: request => ({
    ...request,
    headers: signRequest({ method: request.method ?? "GET", url: request.url, headers: request.headers ?? {},
      body: request.body === undefined ? "" : JSON.stringify(request.body), region, service: "bedrock", credentials: aws })
  }) };
}

async function pages(net: Transport, start: string, headers: Record<string, string>, config: Page, signal: AbortSignal,
  authorize: Authorize = identity): Promise<{ entries: JsonObject[]; headers: Headers }> {
  const url = new URL(start);
  const entries: JsonObject[] = [];
  if (config.offsetPageSize) url.searchParams.set("limit", String(config.offsetPageSize));
  const seen = new Set<string>();
  let lastHeaders: Headers | undefined;
  for (let page = 0; page < 100; page++) {
    const result = await net.metadata(authorize({ url: url.toString(), headers }), signal);
    lastHeaders = result.headers;
    const data = object(result.data);
    const items = config.field ? data[config.field] : result.data;
    if (!Array.isArray(items)) throw new ProviderError("The provider did not return the expected model list.");
    if (config.offsetPageSize && items.length >= config.offsetPageSize) {
      const signature = JSON.stringify([object(items[0]).id, object(items[items.length - 1]).id]);
      if (seen.has(signature)) throw new ProviderError("The provider returned the same catalog page twice.");
      seen.add(signature);
      entries.push(...rows(items));
      url.searchParams.set("offset", String(entries.length));
      continue;
    }
    entries.push(...rows(items));
    const token = config.token;
    const next = token && (!token.more || data[token.more] === true) ? string(data[token.response]) : undefined;
    if (!next || !token) {
      if (token?.more && data[token.more] === true) throw new ProviderError("The model catalog omitted its next page cursor.");
      return { entries, headers: lastHeaders };
    }
    if (seen.has(next)) break;
    seen.add(next);
    url.searchParams.set(token.request, next);
  }
  throw new ProviderError("The provider did not finish paging the model catalog.");
}

async function azureModels(net: Transport, resource: string, key: string, signal: AbortSignal): Promise<JsonObject[]> {
  if (!/^\/subscriptions\/[a-z\d-]+\/resourceGroups\/[\w.()-]+\/providers\/Microsoft\.CognitiveServices\/accounts\/[\w-]+$/i.test(resource)) {
    throw new Error("Enter the full Azure resource ID for the Cognitive Services account.");
  }
  const start = new URL("https://management.azure.com" + resource + "/deployments?api-version=2024-10-01");
  const models: JsonObject[] = [];
  const seen = new Set<string>();
  let current = start;
  while (seen.size < 100 && !seen.has(current.href)) {
    seen.add(current.href);
    const { data: payload } = await net.metadata({ url: current.href, headers: { Authorization: `Bearer ${key}` } }, signal);
    const data = object(payload);
    if (!Array.isArray(data.value)) throw new ProviderError("Azure did not return the expected deployments list.");
    models.push(...rows(data.value).map(row => ({ ...object(row.properties), id: row.name, name: object(object(row.properties).model).name ?? row.name })));
    const link = string(data.nextLink);
    if (!link) return models;
    current = new URL(link);
    if (current.origin !== start.origin || current.pathname !== start.pathname || current.username || current.password) break;
  }
  throw new ProviderError("Azure deployments pagination returned an invalid or repeated link.");
}

async function discover(provider: ProviderAdapter & Descriptor, connection: Connection, credentials: Credentials, net: Transport, signal: AbortSignal): Promise<Snapshot> {
  if (!credentials.key && !provider.optionalKey) throw new Error("Set an API key to connect, or configure the provider's environment variable.");
  const base = connectionBase(provider, connection, credentials.key);
  let source = base + (provider.catalog ?? "/models");
  let catalog: Snapshot["catalog"];
  let rateHeaders: Headers | undefined;
  let sensitive: string[] = [];
  try {
    let entries: JsonObject[];
    let detail: string | undefined;
    if (provider.configure === "aws") {
      source = `https://bedrock.${awsRegion(connection)}.amazonaws.com/foundation-models`;
      const { authorize, sensitive: awsSecrets } = await awsAuthorization(connection, credentials);
      sensitive = awsSecrets;
      const profileUrl = source.replace("/foundation-models", "/inference-profiles");
      const [foundation, profiles] = await Promise.allSettled([
        pages(net, source, {}, { field: "modelSummaries" }, signal, authorize),
        pages(net, profileUrl, {}, { field: "inferenceProfileSummaries", token: { request: "nextToken", response: "nextToken" } }, signal, authorize)
      ]);
      entries = [];
      if (foundation.status === "fulfilled") entries.push(...foundation.value.entries);
      if (profiles.status === "fulfilled") entries.push(...profiles.value.entries);
      if (foundation.status === "rejected" && profiles.status === "rejected") throw foundation.reason;
      if (foundation.status === "rejected") source = profileUrl;
      detail = [foundation.status === "rejected" ? "Regional foundation catalog unavailable." : "Regional foundation catalog.",
        profiles.status === "rejected" ? "Inference profiles unavailable." : "Visible inference profiles.",
        "Invocation access depends on IAM and model access."].join(" ");
    } else if (provider.configure === "azure" && connection.azureResource && credentials.admin) {
      source = "https://management.azure.com" + connection.azureResource + "/deployments";
      entries = await azureModels(net, connection.azureResource, credentials.admin, signal);
      detail = "Azure Resource Manager deployment catalog. Runtime key permissions are checked on inference.";
    } else {
      if (provider.configure === "azure") {
        source = base + "/openai/models?api-version=" + encodeURIComponent(connection.apiVersion || "2024-10-21");
        detail = "Resource model catalog. Enter a deployment name for inference, or configure Azure Resource Manager deployment discovery.";
      }
      const result = await pages(net, source, headers(provider, credentials.key), provider.page ?? { field: "data" }, signal);
      entries = result.entries;
      if (provider.id === "xai") {
        try {
          const language = await pages(net, base + "/language-models", headers(provider, credentials.key), { field: "models" }, signal);
          const enriched = new Map(language.entries.map(row => [row.id, row]));
          entries = entries.map(row => ({ ...row, ...enriched.get(row.id) }));
        } catch {
          signal.throwIfAborted();
          detail = "The general catalog was available. Extended language-model metadata could not be retrieved.";
        }
      }
      rateHeaders = result.headers;
    }
    const models = entries.map(row => normalizeModel({ ...row, version: row.version ?? (provider.id === "ollama" ? row.digest : undefined) }, provider.id, source, provider.pricing))
      .filter((model): model is Model => Boolean(model));
    if (["anthropic", "openai", "groq", "deepseek"].includes(provider.id)) {
      const pricingWindow = deadline(signal, 5000);
      try { await addPublishedPrices(provider.id, models, net, pricingWindow.signal); }
      catch { signal.throwIfAborted(); }
      finally { pricingWindow.dispose(); }
    }
    catalog = live(source, [...new Map(models.map(model => [model.id, model])).values()], detail);
  } catch (error) {
    signal.throwIfAborted();
    if (!(error instanceof ProviderError) && provider.configure === "aws") throw error;
    catalog = catalogError(error, source);
    if (error instanceof ProviderError) rateHeaders = error.headers;
  }

  const quotas = rateHeaders ? quotaHeaders(provider.id, rateHeaders) : [];
  return redact({ catalog, account: await accounts(provider.id, provider.pricing, credentials, net, signal),
    quotas: quotas.length ? live(source, quotas, "Limits reported on the metadata response.") :
      { status: "unavailable", source, detail: "Rate-limit headers can be available after a playground request." } } as Snapshot, sensitive);
}

function endpointPath(base: string, path: string): string {
  if (!path.startsWith("/") || path.startsWith("//") || /[\\#]/.test(path) || /(?:^|\/)(?:\.|%2e){1,2}(?:\/|\?|$)/i.test(path)) {
    throw new Error("Enter a relative API path beginning with a single slash.");
  }
  const url = new URL(base + path);
  if (url.origin !== new URL(base).origin) throw new Error("The request path must stay on the selected endpoint.");
  for (const name of url.searchParams.keys()) {
    if (/key|token|secret|credential|signature|authorization|password/i.test(name)) throw new Error("Enter credentials through the secure connection controls.");
  }
  return url.toString();
}

async function prepare(provider: ProviderAdapter & Descriptor, connection: Connection, credentials: Credentials,
  input: Playground, custom: Record<string, string>): Promise<Prepared> {
  if (!credentials.key && !provider.optionalKey) throw new Error("Set an API key before sending a request.");
  const base = provider.configure === "aws" ? `https://bedrock-runtime.${awsRegion(connection)}.amazonaws.com` :
    connectionBase(provider, connection, credentials.key ?? Object.values(custom).find(Boolean));
  const protocol = provider.protocol;
  let request: RequestSpec;
  if (input.rawPath) {
    request = { url: endpointPath(base, input.rawPath), method: input.rawMethod ?? "POST",
      body: input.rawMethod === "GET" ? undefined : input.rawBody ?? {} };
  } else if (protocol === "bedrock" || protocol === "cohere") {
    const { model, messages, temperature, maxTokens, topP } = input;
    const dialog = messages.filter(message => message.role !== "system");
    const cohere = protocol === "cohere";
    const body: JsonObject = cohere
      ? { model, messages, stream: input.stream, temperature, p: topP, max_tokens: maxTokens }
      : { messages: dialog.map(message => ({
        role: message.role === "assistant" ? "assistant" : "user",
        content: message.role === "tool"
          ? [{ toolResult: { toolUseId: message.toolCallId, content: [{ text: message.content }] } }]
          : [{ text: message.content }]
      })), inferenceConfig: { temperature, topP, maxTokens } };
    if (cohere) body.messages = messages.map(message => ({ role: message.role, content: message.content, tool_call_id: message.toolCallId,
      tool_calls: message.toolCalls?.map(call => ({ id: call.id, type: "function", function: { name: call.name, arguments: JSON.stringify(call.arguments) } })) }));
    else (body.messages as JsonObject[]).forEach((entry, index) => {
      const calls = dialog[index].toolCalls;
      if (calls?.length) (entry.content as unknown[]).push(...calls.map(call => ({ toolUse: { toolUseId: call.id, name: call.name, input: call.arguments } })));
    });
    if (!cohere) {
      const system = messages.filter(message => message.role === "system").map(message => ({ text: message.content }));
      if (system.length) body.system = system;
      if (input.json && !input.schema) throw new Error("Enter an Output JSON Schema for Bedrock structured output.");
      if (input.reasoning || input.schema) body.outputConfig = {
        effort: input.reasoning,
        textFormat: input.schema ? { type: "json_schema", structure: { jsonSchema: { name: "result", schema: JSON.stringify(input.schema) } } } : undefined
      };
    }
    if (cohere && input.reasoning && !input.parameters?.thinking) {
      throw new Error("Set Cohere thinking options with the provider’s thinking request parameter.");
    }
    if ((input.json || input.schema) && cohere) body.response_format = { type: "json_object", schema: input.schema };
    if (input.tools?.length) {
      if (cohere) body.tools = input.tools.map(tool => ({ type: "function", function: tool }));
      else body.toolConfig = { tools: input.tools.map(tool => ({ toolSpec: {
        name: tool.name, description: tool.description, inputSchema: { json: tool.parameters }
      } })) };
    }
    request = { url: cohere ? base + "/v2/chat" : `${base}/model/${encodeURIComponent(model)}/converse${input.stream ? "-stream" : ""}`,
      method: "POST", body };
  } else {
    const native: ProviderId = provider.configure === "azure" ? "azure-openai" :
      protocol === "anthropic" || protocol === "gemini" || protocol === "ollama" ? protocol : "custom";
    request = buildChatRequest({ ...input, provider: native, baseUrl: base, apiVersion: connection.apiVersion, jsonMode: input.json, tools: undefined });
    const body = object(request.body);
    if (protocol === "anthropic" && input.json && !input.schema && !input.rawBody && !input.parameters?.output_config) {
      throw new Error("Enter an Output JSON Schema for Anthropic structured output.");
    }
    const dialog = input.messages.filter(message => message.role !== "system");
    if (protocol === "anthropic") body.messages = dialog.map(message => ({
      role: message.role === "assistant" ? "assistant" : "user",
      content: message.role === "tool" ? [{ type: "tool_result", tool_use_id: message.toolCallId, content: message.content }] :
        [...(message.content ? [{ type: "text", text: message.content }] : []),
          ...(message.toolCalls ?? []).map(call => ({ type: "tool_use", id: call.id, name: call.name, input: call.arguments }))]
    }));
    if (protocol === "gemini") body.contents = dialog.map(message => ({
      role: message.role === "assistant" ? "model" : "user",
      parts: message.role === "tool" ? [{ functionResponse: { id: message.toolCallId, name: message.name, response: { result: message.content } } }] :
        [...(message.content ? [{ text: message.content }] : []),
          ...(message.toolCalls ?? []).map(call => ({ functionCall: { id: call.id, name: call.name, args: call.arguments } }))]
    }));
    if (protocol === "openai" || protocol === "ollama") body.messages = input.messages.map(message => ({
      role: message.role, content: message.content, tool_call_id: message.toolCallId,
      ...(protocol === "ollama" ? { tool_name: message.name } : {}),
      tool_calls: message.toolCalls?.map(call => ({ ...(protocol === "openai" ? { id: call.id } : {}), type: "function",
        function: { name: call.name, arguments: protocol === "openai" ? JSON.stringify(call.arguments) : call.arguments } }))
    }));
    if (input.schema) {
      if (protocol === "openai") body.response_format = { type: "json_schema", json_schema: { name: "result", schema: input.schema, strict: true } };
      else if (protocol === "anthropic") body.output_config = { format: { type: "json_schema", schema: input.schema } };
      else if (protocol === "gemini") Object.assign(object(body.generationConfig), { responseMimeType: "application/json", responseJsonSchema: input.schema });
      else if (protocol === "ollama") body.format = input.schema;
    }
    if (input.topP !== undefined) {
      if (protocol === "gemini") object(body.generationConfig).topP = input.topP;
      else if (protocol === "ollama") object(body.options).top_p = input.topP;
      else body.top_p = input.topP;
    }
    if (input.reasoning) {
      if (protocol === "gemini") object(body.generationConfig).thinkingConfig = { thinkingLevel: input.reasoning.toUpperCase() };
      else if (protocol === "ollama") body.think = input.reasoning === "high" || input.reasoning === "medium";
      else if (protocol === "anthropic") {
        body.thinking = { type: "adaptive" };
        body.output_config = { ...object(body.output_config), effort: input.reasoning };
      } else if (protocol === "openai") body.reasoning_effort = input.reasoning;
    }
    if (protocol === "openai") {
      if (provider.id === "openai" || provider.id === "azure-openai" || provider.id === "groq") {
        delete body.max_tokens;
        if (input.maxTokens !== undefined) body.max_completion_tokens = input.maxTokens;
      }
      if (!["openai", "azure-openai", "openrouter", "deepseek", "together", "custom"].includes(provider.id)) delete body.stream_options;
      if (provider.id === "openrouter") body.usage = { include: true };
    }
    if (input.tools?.length) {
      if (protocol === "anthropic") body.tools = input.tools.map(tool => ({ name: tool.name, description: tool.description, input_schema: tool.parameters }));
      else if (protocol === "gemini") body.tools = [{ functionDeclarations: input.tools }];
      else body.tools = input.tools.map(tool => ({ type: "function", function: tool }));
    }
  }
  const body = input.rawBody ?? (request.body === undefined ? undefined : { ...object(request.body), ...input.parameters });
  request.body = request.method === "GET" ? undefined : body;
  const wire = object(request.body);
  const stream = protocol === "gemini" || protocol === "bedrock" || input.rawPath ? input.stream :
    typeof wire.stream === "boolean" ? wire.stream : input.stream;
  request.headers = { ...(request.body === undefined ? {} : { "Content-Type": "application/json" }), ...custom, ...headers(provider, credentials.key) };
  if (provider.configure === "aws") {
    const { authorize, sensitive } = await awsAuthorization(connection, credentials);
    return { request: authorize(request), sensitive, protocol, stream };
  }
  return { request, protocol, stream };
}

function adapter(config: Descriptor): ProviderAdapter {
  const provider: ProviderAdapter & Descriptor = {
    ...config,
    discover: (connection, credentials, net, signal) => discover(provider, connection, credentials, net, signal),
    prepare: (connection, credentials, input, custom) => prepare(provider, connection, credentials, input, custom)
  };
  if (config.id === "ollama") {
    provider.details = async (connection, credentials, model, net, signal) => {
      const source = connectionBase(provider, connection, credentials.key) + "/api/show";
      const { data } = await net.metadata({ url: source, method: "POST", headers: { "Content-Type": "application/json", ...headers(provider, credentials.key) }, body: { model: model.id } }, signal);
      return ollamaDetails(model, object(data), source);
    };
  }
  return provider;
}

export const adapters: ProviderAdapter[] = [
  adapter({ id: "openai", name: "OpenAI", protocol: "openai", base: "https://api.openai.com/v1", pricing: "https://openai.com/api/pricing/", environment: ["OPENAI_API_KEY"], admin: "OpenAI organization admin key" }),
  adapter({ id: "anthropic", name: "Anthropic", protocol: "anthropic", base: "https://api.anthropic.com/v1", pricing: "https://platform.claude.com/docs/en/about-claude/pricing", environment: ["ANTHROPIC_API_KEY"], admin: "Anthropic organization admin key",
    page: { field: "data", token: { request: "after_id", response: "last_id", more: "has_more" } } }),
  adapter({ id: "gemini", name: "Google Gemini", protocol: "gemini", base: "https://generativelanguage.googleapis.com/v1beta", pricing: "https://ai.google.dev/gemini-api/docs/pricing", environment: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
    page: { field: "models", token: { request: "pageToken", response: "nextPageToken" } } }),
  adapter({ id: "groq", name: "Groq", protocol: "openai", base: "https://api.groq.com/openai/v1", pricing: "https://groq.com/pricing", environment: ["GROQ_API_KEY"] }),
  adapter({ id: "deepseek", name: "DeepSeek", protocol: "openai", base: "https://api.deepseek.com", pricing: "https://api-docs.deepseek.com/quick_start/pricing", environment: ["DEEPSEEK_API_KEY"] }),
  adapter({ id: "mistral", name: "Mistral AI", protocol: "openai", base: "https://api.mistral.ai/v1", pricing: "https://docs.mistral.ai/inference/pricing", environment: ["MISTRAL_API_KEY"] }),
  adapter({ id: "openrouter", name: "OpenRouter", protocol: "openai", base: "https://openrouter.ai/api/v1", pricing: "https://openrouter.ai/models", environment: ["OPENROUTER_API_KEY"], admin: "OpenRouter management key", catalog: "/models/user?output_modalities=all", page: { field: "data", offsetPageSize: 100 } }),
  adapter({ id: "xai", name: "xAI", protocol: "openai", base: "https://api.x.ai/v1", pricing: "https://docs.x.ai/developers/pricing", environment: ["XAI_API_KEY"] }),
  adapter({ id: "cohere", name: "Cohere", protocol: "cohere", base: "https://api.cohere.com", pricing: "https://cohere.com/pricing", environment: ["COHERE_API_KEY"], catalog: "/v1/models",
    page: { field: "models", token: { request: "page_token", response: "next_page_token" } } }),
  adapter({ id: "together", name: "Together AI", protocol: "openai", base: "https://api.together.xyz/v1", pricing: "https://www.together.ai/pricing", environment: ["TOGETHER_API_KEY"], page: {} }),
  adapter({ id: "bedrock", name: "AWS Bedrock", protocol: "bedrock", base: "", pricing: "https://aws.amazon.com/bedrock/pricing/", environment: ["AWS_BEARER_TOKEN_BEDROCK"], configure: "aws", optionalKey: true }),
  adapter({ id: "azure-openai", name: "Azure OpenAI", protocol: "openai", base: "", pricing: "https://azure.microsoft.com/en-us/pricing/details/cognitive-services/openai-service/", environment: ["AZURE_OPENAI_API_KEY"],
    admin: "Azure Resource Manager access token", configure: "azure" }),
  adapter({ id: "ollama", name: "Ollama", protocol: "ollama", base: "http://127.0.0.1:11434", pricing: "https://ollama.com/pricing", environment: ["OLLAMA_API_KEY"], catalog: "/api/tags", page: { field: "models" }, configure: "endpoint", optionalKey: true }),
  adapter({ id: "custom", name: "Custom OpenAI-compatible", protocol: "openai", base: "http://localhost:8000/v1", pricing: "", environment: ["LLM_API_KEY"], configure: "endpoint", optionalKey: true })
];

export function adapterFor(id: string): ProviderAdapter {
  const provider = adapters.find(adapter => adapter.id === id);
  if (!provider) throw new Error("Select a supported provider.");
  return provider;
}
