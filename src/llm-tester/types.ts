export type JsonObject = Record<string, unknown>;
export type DataStatus = "live" | "cached" | "estimated" | "local" | "unavailable" | "permission restricted";

export interface Sourced<T> {
  status: DataStatus;
  source: string;
  refreshedAt?: string;
  value?: T;
  detail?: string;
}

export type Capability = "text" | "vision" | "reasoning" | "audio" | "embeddings" | "streaming" | "function calling";

export interface Prices {
  currency: "USD";
  input?: number;
  output?: number;
  cached?: number;
  cacheWrite?: number;
  cacheWriteLong?: number;
  reasoning?: number;
  image?: number;
  audio?: number;
  embedding?: number;
  longContext?: { threshold?: number; input?: number; output?: number; cached?: number; cacheWrite?: number; cacheWriteLong?: number };
  offPeak?: { input?: number; output?: number; cached?: number };
  basis?: string;
}

export interface Model {
  id: string;
  name: string;
  version?: string;
  context?: number;
  inputLimit?: number;
  outputLimit?: number;
  capabilities: Capability[];
  availability?: string;
  deprecation?: string;
  freeTier?: boolean;
  pricing?: Sourced<Prices>;
}

export interface Money { amount: number; currency: string; basis?: string }

export interface Account {
  scope: string;
  tier?: string;
  freeTier?: boolean;
  paidTier?: boolean;
  balances?: Money[];
  creditLimit?: Money;
  remainingCredits?: Money;
  spend?: Money[];
  usage?: UsageBucket[];
}

export interface TokenCounts {
  input?: number;
  output?: number;
  cached?: number;
  cacheWrite?: number;
  cacheWriteLong?: number;
  reasoning?: number;
  total?: number;
}

export interface UsageBucket extends TokenCounts {
  start?: string;
  model?: string;
  requests?: number;
}

export interface Quota {
  resource: "requests" | "tokens" | "input tokens" | "output tokens";
  interval?: "minute" | "day";
  limit?: number;
  remaining?: number;
  reset?: string;
}

export interface Snapshot {
  catalog: Sourced<Model[]>;
  account: Sourced<Account>[];
  quotas: Sourced<Quota[]>;
}

export interface Connection {
  provider: string;
  endpoint?: string;
  apiVersion?: string;
  region?: string;
  profile?: string;
  azureResource?: string;
}

export interface Credentials {
  key?: string;
  admin?: string;
}

export interface Message {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  toolCallId?: string;
  name?: string;
  toolCalls?: { id: string; name: string; arguments: JsonObject }[];
}

export interface Playground {
  model: string;
  messages: Message[];
  temperature?: number;
  topP?: number;
  maxTokens?: number;
  reasoning?: string;
  json: boolean;
  schema?: JsonObject;
  stream: boolean;
  tools?: JsonObject[];
  parameters?: JsonObject;
  rawBody?: JsonObject;
  rawPath?: string;
  rawMethod?: "GET" | "POST";
}

export interface RequestSpec {
  url: string;
  method?: "GET" | "POST";
  headers?: Record<string, string>;
  body?: unknown;
}

export interface Prepared {
  request: RequestSpec;
  sensitive?: string[];
  protocol: "openai" | "anthropic" | "gemini" | "ollama" | "cohere" | "bedrock";
  stream: boolean;
}

export interface Parsed {
  text: string;
  usage: TokenCounts;
  billed?: Money;
  tools?: unknown;
}

export interface HistoryRow {
  at: string;
  provider: string;
  model: string;
  status?: number;
  outcome: "success" | "failed" | "cancelled";
  latencyMs: number;
  tokensPerSecond?: number;
  usage: TokenCounts;
  estimate?: Money;
  billed?: Money;
}
