import type { CostEstimate } from "./types";

/**
 * USD per 1M tokens, standard tier, short context (requests up to 272,000 input tokens; longer
 * requests cost more). From the OpenAI pricing page and the GPT-6.1 Sol announcement, read 2027-01-02.
 */
export interface ModelPrice {
  input: number;
  cachedInput?: number;
  output: number;
}

export const MODEL_PRICES: Record<string, ModelPrice> = {
  "gpt-6-luna": { input: 0.1, cachedInput: 0.01, output: 0.5 },
  "gpt-6.1-terra": { input: 1, cachedInput: 0.05, output: 5 },
  "gpt-6.1-sol": { input: 2, cachedInput: 0.1, output: 10 },
  "gpt-6.2-sol": { input: 2, cachedInput: 0.1, output: 10 },
  "gpt-6.3-astra": { input: 8, cachedInput: 0.4, output: 40 },
};

/** Price of a model, also when the provider reports it with a date suffix (gpt-6.1-terra-2026-10-01). */
export function priceFor(model: string): ModelPrice | null {
  const m = model.trim().toLowerCase();
  return MODEL_PRICES[m] ?? MODEL_PRICES[m.replace(/-\d{4}-\d{2}-\d{2}$/, "")] ?? null;
}

/** USD per call for services priced per request. */
export const SERVICE_PRICES: Record<string, { usdPerCall: number; note: string }> = {
  brave: { usdPerCall: 0.005, note: "Brave Search API: $5 per 1,000 requests" },
  "openai-web-search": { usdPerCall: 0.01, note: "OpenAI web search tool: $10 per 1,000 calls" },
};

/** A cache write with the default 30-minute lifetime costs 1.25 times the input rate (OpenAI prompt caching guide, read 2027-01-02). */
export const CACHE_WRITE_FACTOR = 1.25;

export function modelCostUsd(model: string, inputTokens: number, outputTokens: number, cachedTokens = 0, cacheWriteTokens = 0): number | null {
  const price = priceFor(model);
  if (!price) return null;
  const cached = Math.min(cachedTokens, inputTokens);
  const written = Math.min(cacheWriteTokens, inputTokens - cached);
  const cachedRate = price.cachedInput ?? price.input;
  return ((inputTokens - cached - written) * price.input + cached * cachedRate + written * price.input * CACHE_WRITE_FACTOR + outputTokens * price.output) / 1_000_000;
}

/** Cost of one reported usage, including cache reads and writes. */
export function usageCostUsd(model: string, u: { inputTokens: number; outputTokens: number; cachedTokens?: number; cacheWriteTokens?: number }): number | null {
  return modelCostUsd(model, u.inputTokens, u.outputTokens, u.cachedTokens ?? 0, u.cacheWriteTokens ?? 0);
}

export function estimateModelStep(model: string, inputTokens: number, outputTokens: number): CostEstimate {
  const usd = modelCostUsd(model, inputTokens, outputTokens);
  if (usd === null) return { usd: 0, basis: `${model}: no price on file, cost unknown` };
  return { usd, basis: `${model}, about ${inputTokens.toLocaleString("en-US")} input and ${outputTokens.toLocaleString("en-US")} output tokens` };
}

export function formatUsd(x: number): string {
  if (x > 0 && x < 0.001) return "< $0.001";
  return `$${x.toFixed(3)}`;
}
