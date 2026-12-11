import { HistoryRow, Money, Playground, Prices, TokenCounts } from "./types";

export function priceUsage(pricing: Prices | undefined, usage: TokenCounts): Money | undefined {
  if (!pricing || usage.input === undefined || usage.output === undefined) return undefined;
  if (pricing.longContext && pricing.longContext.threshold === undefined) return undefined;
  const rate = pricing.longContext?.threshold !== undefined && usage.input >= pricing.longContext.threshold ? pricing.longContext : pricing;
  const cached = usage.cached ?? 0;
  const write = usage.cacheWrite ?? 0;
  if (write > 0 && rate.cacheWriteLong !== undefined && usage.cacheWriteLong === undefined) return undefined;
  const longWrite = usage.cacheWriteLong ?? 0;
  const reasoning = pricing.reasoning === undefined ? 0 : usage.reasoning ?? 0;
  const components: [number, number | undefined][] = [
    [usage.input - cached - write, rate.input], [cached, rate.cached],
    [write - longWrite, rate.cacheWrite], [longWrite, rate.cacheWriteLong], [usage.output - reasoning, rate.output], [reasoning, pricing.reasoning]
  ];
  if (components.some(([tokens, rate]) => tokens < 0 || (tokens > 0 && rate === undefined))) return undefined;
  return { currency: pricing.currency, basis: pricing.basis, amount: components.reduce((total, [tokens, rate]) => total + tokens * (rate ?? 0), 0) };
}

export function estimateRequest(prices: Prices | undefined, input: Playground): Money | undefined {
  if (input.rawBody || input.rawPath || input.parameters || input.schema || input.tools?.length || !input.maxTokens || !input.messages.length) return undefined;
  const size = input.messages.reduce((total, message) => total + message.content.length, 0);
  return priceUsage(prices, { input: Math.ceil(size / 4), output: input.maxTokens });
}

export function selectHistory(rows: HistoryRow[], query: { provider?: string; model?: string; outcome?: string }, after = 0): HistoryRow[] {
  return rows.filter(row => Date.parse(row.at) >= after && (!query.provider || row.provider === query.provider) &&
    (!query.outcome || row.outcome === query.outcome) && (!query.model || row.model.toLowerCase().includes(query.model.toLowerCase())));
}

export function exportHistory(rows: HistoryRow[], format: "json" | "csv"): string {
  if (format === "json") return JSON.stringify(rows, null, 2);
  const lines: (number | string | undefined)[][] = [
    ["Time", "Provider", "Model", "HTTP status", "Outcome", "Latency (ms)", "Output tokens/sec", "Input", "Output", "Cached", "Reasoning",
      "Estimated amount", "Estimate currency", "Estimate basis", "Provider reported amount", "Billing currency"]
  ];
  for (const row of rows) lines.push([row.at, row.provider, row.model, row.status, row.outcome, row.latencyMs, row.tokensPerSecond,
    row.usage.input, row.usage.output, row.usage.cached, row.usage.reasoning, row.estimate?.amount, row.estimate?.currency, row.estimate?.basis, row.billed?.amount, row.billed?.currency]);
  return lines.map(line => line.map(cell => {
    const value = String(cell ?? "");
    const safe = /^[\s\uFEFF]*[=+\-@]/.test(value) || /^[\t\r\n]/.test(value) ? "'" + value : value;
    return '"' + safe.replace(/"/g, '""') + '"';
  }).join(",")).join("\r\n") + "\r\n";
}
