import { live } from "./catalog";
import { readText, Transport } from "./net";
import { Model, Prices } from "./types";

const CLAUDE_PRICING = "https://platform.claude.com/docs/en/about-claude/pricing.md";

export function parseClaudePrices(markdown: string): Map<string, Prices> {
  const prices = new Map<string, Prices>();
  const lines = markdown.split(/\r?\n/);
  const header = lines.findIndex(line => /^\|\s*Model\s*\|\s*Base input tokens\s*\|\s*5m cache writes\s*\|\s*1h cache writes\s*\|\s*Cache hits and refreshes\s*\|\s*Output tokens\s*\|/i.test(line));
  if (header < 0) return prices;
  for (const line of lines.slice(header + 2)) {
    if (!line.startsWith("|")) break;
    const [label, ...columns] = line.split("|").slice(1, -1).map(item => item.trim());
    if (!label || columns.length !== 5) continue;
    const [input, cacheWrite, cacheWriteLong, cached, output] = columns.map(column => {
      const price = /^\$(\d+(?:\.\d+)?)\s*\/\s*MTok(?:\s*<sup>\d+<\/sup>)?$/i.exec(column);
      return price ? Number(price[1]) / 1_000_000 : undefined;
    });
    if (input === undefined || output === undefined) continue;
    const name = label.replace(/\s*\(\[[^\]]+\]\([^)]+\)\)$/, "").toLowerCase();
    prices.set(name, { currency: "USD", input, output, cached, cacheWrite, cacheWriteLong });
  }
  return prices;
}

async function addClaudePrices(models: Model[], transport: Transport, signal: AbortSignal): Promise<void> {
  if (!models.length) return;
  try {
    const response = await transport.request({ url: CLAUDE_PRICING }, signal);
    const markdown = await readText(response);
    if (!response.ok) return;
    const prices = parseClaudePrices(markdown);
    for (const model of models) {
      const rate = prices.get(model.name.toLowerCase());
      if (rate) model.pricing = live(CLAUDE_PRICING, rate, "Published USD list price. Volume, regional and service-tier rates can differ.");
    }
  } catch {
    signal.throwIfAborted();
    // The catalog remains useful when its separate pricing source is offline.
  }
}

const OPENAI_PRICING = "https://developers.openai.com/api/docs/pricing.md";
const GROQ_PRICING = "https://console.groq.com/docs/models.md";
const DEEPSEEK_PRICING = "https://api-docs.deepseek.com/quick_start/pricing.md";

function usdPerMillion(value: string | undefined): number | undefined {
  const price = /^\$(\d+(?:\.\d+)?)$/.exec(value ?? "");
  return price ? Number(price[1]) / 1_000_000 : undefined;
}

function cells(line: string): string[] {
  return line.startsWith("|") && line.endsWith("|") ? line.split("|").slice(1, -1).map(value => value.trim()) : [];
}

export function parseOpenAIPrices(markdown: string): Map<string, Prices> {
  const prices = new Map<string, Prices>();
  const section = /^### Standard pricing data\s*\n([\s\S]*?)(?=^#{1,3}\s|(?![\s\S]))/m.exec(markdown)?.[1];
  if (!section) return prices;
  const globalBoundary = /Short context: ≤(\d+)K input tokens\. Long context: >\1K input tokens\./i.exec(section);
  let tiered: boolean | undefined;
  for (const line of section.split(/\r?\n/)) {
    const [label, ...values] = cells(line.trim());
    if (label === "Model") {
      tiered = values.join("|") === "Short context input|Short context output|Short context cached input|Short context 30m write|Short context 12h write|Long context input|Long context output|Long context cached input|Long context 30m write|Long context 12h write"
        ? true : values.join("|") === "Input|Output|Cached input" ? false : undefined;
      continue;
    }
    const match = /^([a-z\d.-]+)(?: \(<(\d+)K context length\))?$/.exec(label ?? "");
    if (!match || tiered === undefined || values.length !== (tiered ? 10 : 3)) continue;
    const [input, output, cached, cacheWrite, cacheWriteLong, longInput, longOutput, longCached, longWrite, longWriteLong] = values.map(usdPerMillion);
    if (input === undefined || output === undefined) continue;
    prices.set(match[1], { currency: "USD", input, output, cached, cacheWrite, cacheWriteLong,
      longContext: longInput === undefined ? undefined : { threshold: match[2] ? Number(match[2]) * 1000 : globalBoundary ? Number(globalBoundary[1]) * 1000 + 1 : undefined,
        input: longInput, output: longOutput, cached: longCached, cacheWrite: longWrite, cacheWriteLong: longWriteLong } });
  }
  return prices;
}

export function parseGroqPrices(markdown: string): Map<string, Prices> {
  const prices = new Map<string, Prices>();
  let column = -1;
  for (const line of markdown.split(/\r?\n/)) {
    const row = cells(line.trim());
    if (!row.length) { column = -1; continue; }
    if (row[0] === "MODEL ID") { column = row.indexOf("PRICE PER 1M TOKENS"); continue; }
    const id = /\]\(\/docs\/model\/([a-z\d/_.-]+)\)/i.exec(row[0])?.[1];
    const match = column >= 0 ? /^(\$\d+(?:\.\d+)?)\s+input\s*(\$\d+(?:\.\d+)?)\s+output$/i.exec(row[column] ?? "") : null;
    if (id && match) prices.set(id, { currency: "USD", input: usdPerMillion(match[1]), output: usdPerMillion(match[2]) });
  }
  return prices;
}

interface DeepSeekPrice {
  version?: string;
  context?: number;
  outputLimit?: number;
  prices: Prices;
}

function capacity(value: string | undefined): number | undefined {
  const count = /^(?:MAXIMUM:\s*)?(\d+)([KM])?$/i.exec(value ?? "");
  return count ? Number(count[1]) * (count[2] === "M" ? 1_000_000 : count[2] === "K" ? 1000 : 1) : undefined;
}

function parseDeepSeekPrices(markdown: string): Map<string, DeepSeekPrice> {
  const entries = new Map<string, DeepSeekPrice>();
  const doc = markdown.split(/\r?\n/);
  const start = doc.findIndex(line => cells(line.trim()).slice(0, 3).join("|") === "MODEL|MODEL|MODEL");
  if (start < 0) return entries;
  const lines = doc.slice(start);
  const models = cells(lines[0].trim());
  const rows: string[][] = [];
  for (const line of lines.slice(2)) {
    const row = cells(line.trim());
    if (row.length !== models.length) break;
    rows.push(row);
  }
  for (let column = 3; column < models.length; column++) {
    const id = /^(deepseek-[a-z\d.-]+)(?:\(\d+\))?$/.exec(models[column])?.[1];
    if (!id) continue;
    const field = (label: string) => rows.find(row => row[0] === label)?.[column];
    const price = (unit: string, tier: string) => usdPerMillion(rows.find(row =>
      /^PRICING(?:\(\d+\))?$/.test(row[0]) && row[1] === unit && row[2] === tier)?.[column]);
    const input = price("1M INPUT TOKENS / (CACHE MISS)", "PEAK");
    const cached = price("1M INPUT TOKENS / (CACHE HIT)", "PEAK");
    const output = price("1M OUTPUT TOKENS", "PEAK");
    if (input === undefined || output === undefined) continue;
    const offPeak = {
      input: price("1M INPUT TOKENS / (CACHE MISS)", "OFF-PEAK"),
      cached: price("1M INPUT TOKENS / (CACHE HIT)", "OFF-PEAK"),
      output: price("1M OUTPUT TOKENS", "OFF-PEAK")
    };
    entries.set(id, { version: field("MODEL VERSION"), context: capacity(field("CONTEXT LENGTH")), outputLimit: capacity(field("MAX OUTPUT")),
      prices: { currency: "USD", input, cached, output, offPeak, basis: "Published peak rates" } });
  }
  return entries;
}

export async function addPublishedPrices(provider: string, models: Model[], transport: Transport, signal: AbortSignal): Promise<void> {
  if (provider === "anthropic") return addClaudePrices(models, transport, signal);
  const source = provider === "openai" ? OPENAI_PRICING : provider === "groq" ? GROQ_PRICING : provider === "deepseek" ? DEEPSEEK_PRICING : undefined;
  if (!source || !models.length) return;
  const response = await transport.request({ url: source }, signal);
  const markdown = await readText(response);
  if (!response.ok) return;
  const details = provider === "deepseek" ? parseDeepSeekPrices(markdown) : new Map<string, DeepSeekPrice>();
  const prices = provider === "openai" ? parseOpenAIPrices(markdown) : provider === "groq" ? parseGroqPrices(markdown) : undefined;
  for (const model of models) {
    const published = details.get(model.id);
    const rate = published?.prices ?? prices?.get(model.id);
    if (!rate) continue;
    if (published) {
      model.version ??= published.version;
      model.context ??= published.context;
      model.outputLimit ??= published.outputLimit;
    }
    const note = provider === "deepseek" ? "Estimates use peak rates. Off-peak rates depend on the provider’s billing schedule." :
      "Published standard USD rates. Actual rates may vary with context, service tier and account terms.";
    model.pricing = live(source, rate, note);
  }
}
