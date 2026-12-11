import { Connection, JsonObject, Message, Playground } from "./types";
import { object, string } from "./values";

export class InputError extends Error {}

function limited(value: unknown, label: string, max: number): string {
  const text = typeof value === "string" ? value : "";
  if (text.length > max) throw new InputError(`${label} exceeds ${max.toLocaleString()} characters.`);
  return text;
}

export function connectionInput(value: unknown): Connection {
  const data = object(value);
  return {
    provider: limited(data.provider, "Provider", 30),
    endpoint: limited(data.endpoint, "Endpoint", 2000).trim() || undefined,
    apiVersion: limited(data.apiVersion, "API version", 40).trim() || undefined,
    region: limited(data.region, "AWS region", 40).trim() || undefined,
    profile: limited(data.profile, "AWS profile", 100).trim() || undefined,
    azureResource: limited(data.azureResource, "Azure resource ID", 400).trim() || undefined
  };
}

export function jsonInput(value: unknown, label: string): unknown {
  const text = limited(value, label, 500_000).trim();
  if (!text) return undefined;
  try { return JSON.parse(text); } catch { throw new InputError(`${label} must contain valid JSON.`); }
}

export function objectInput(value: unknown, label: string): JsonObject | undefined {
  const json = jsonInput(value, label);
  if (json === undefined) return undefined;
  if (!json || typeof json !== "object" || Array.isArray(json)) throw new InputError(`${label} must be a JSON object.`);
  return json as JsonObject;
}

function optionalNumber(value: unknown, label: string, min: number, max: number, integer = false): number | undefined {
  if (value === "" || value === undefined) return undefined;
  const parsed = typeof value === "number" || typeof value === "string" ? Number(value) : NaN;
  if (!Number.isFinite(parsed) || parsed < min || parsed > max || (integer && !Number.isInteger(parsed))) {
    throw new InputError(`${label} must be ${integer ? "a whole number" : "a number"} between ${min} and ${max}.`);
  }
  return parsed;
}

export function playgroundInput(value: unknown): Playground {
  const data = object(value);
  const model = limited(data.model, "Model", 2048).trim();
  const rawPath = limited(data.rawPath, "Relative API path", 2000).trim() || undefined;
  const rawBody = objectInput(data.rawBody, "Raw JSON body");
  const stream = data.stream === true;
  if (rawPath) return { rawPath, rawBody, rawMethod: data.rawMethod === "GET" ? "GET" : "POST", model, stream, json: false, messages: [] };
  if (!model) throw new InputError("Select or enter a model or deployment ID.");
  if (rawBody) return { rawBody, model, stream, json: false, messages: [] };
  const turns = jsonInput(data.turns, "Conversation turns");
  if (turns !== undefined && (!Array.isArray(turns) || turns.length > 100)) throw new InputError("Conversation turns must be a JSON array with up to 100 messages.");
  const messages: Message[] = [];
  const system = limited(data.system, "System prompt", 250_000);
  const user = limited(data.user, "User prompt", 500_000);
  if (system.trim()) messages.push({ role: "system", content: system });
  if (Array.isArray(turns)) {
    for (const value of turns) {
      const turn = object(value);
      if (typeof turn.content !== "string" || (turn.role !== "system" && turn.role !== "user" && turn.role !== "assistant" && turn.role !== "tool")) {
        throw new InputError("Each turn needs a system, user, assistant or tool role and text content.");
      }
      const calls = turn.toolCalls;
      if (calls !== undefined && (!Array.isArray(calls) || calls.some(call => {
        const entry = object(call);
        return !string(entry.id) || !string(entry.name) || !entry.arguments || typeof entry.arguments !== "object" || Array.isArray(entry.arguments);
      }))) throw new InputError("Each tool call needs an ID, a name and a JSON arguments object.");
      messages.push({ role: turn.role, content: turn.content, toolCallId: string(turn.toolCallId), name: string(turn.name),
        toolCalls: calls as Message["toolCalls"] });
    }
  }
  if (user.trim()) messages.push({ role: "user", content: user });
  if (!messages.some(message => message.role === "user" || message.role === "tool")) throw new InputError("Enter a user prompt or conversation turns.");
  const tools = jsonInput(data.tools, "Tool definitions");
  if (tools !== undefined && (!Array.isArray(tools) || tools.length > 64 || tools.some(value => {
    const tool = object(value);
    return !string(tool.name) || !tool.parameters || typeof tool.parameters !== "object" || Array.isArray(tool.parameters);
  }))) throw new InputError("Tool definitions must be an array of up to 64 objects with a name and a parameters JSON Schema.");
  return {
    model, messages, stream, json: data.json === true, schema: objectInput(data.schema, "Output JSON Schema"), tools: tools as JsonObject[] | undefined,
    maxTokens: optionalNumber(data.maxTokens, "Max output tokens", 1, 10_000_000, true),
    temperature: optionalNumber(data.temperature, "Temperature", 0, 2),
    topP: optionalNumber(data.topP, "Top-p", 0, 1),
    reasoning: ["minimal", "low", "medium", "high"].find(value => value === data.reasoning),
    parameters: objectInput(data.parameters, "Request parameters")
  };
}

export function validateHeaders(text: string): Record<string, string> {
  const raw = objectInput(text, "Custom headers") ?? {};
  const headers: Record<string, string> = Object.create(null);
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

export function redactText(text: string, secrets: readonly string[], partial = false): string {
  const forms = [...new Set(secrets.filter(Boolean).flatMap(secret => [secret, encodeURIComponent(secret), JSON.stringify(secret).slice(1, -1)]))]
    .sort((first, second) => second.length - first.length);
  if (partial) {
    let tail = 0;
    for (const form of forms) {
      for (let size = Math.min(form.length - 1, text.length); size > tail; size--) {
        if (text.endsWith(form.slice(0, size))) { tail = size; break; }
      }
    }
    if (tail) text = text.slice(0, -tail);
  }
  for (const form of forms) {
    if (form.length >= 4) text = text.split(form).join("[redacted]");
    else if (form === text) text = "[redacted]";
  }
  return text;
}

export function redact<T>(value: T, secrets: readonly string[]): T {
  if (typeof value === "string") return redactText(value, secrets) as T;
  if (Array.isArray(value)) return value.map(item => redact(item, secrets)) as T;
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [redactText(key, secrets),
    /^(?:authorization|proxy-authorization|cookie|set-cookie|x-amz-security-token|password|(?:x-|x-goog-)?api[-_]?key|access[-_]?token|secret[-_]?key)$/i.test(key)
      ? "[redacted]" : redact(item, secrets)])) as T;
}
