import type { CostEstimate } from "./types";

/** USD per 1M tokens, from the OpenAI pricing page as read on 2027-01-02. */
export interface ModelPrice {
  input: number;
  cachedInput?: number;
  output: number;
}

export const MODEL_PRICES: Record<string, ModelPrice> = {
  "gpt-6-luna": { input: 0.1, cachedInput: 0.01, output: 0.5 },
  "gpt-6.1-terra": { input: 1, cachedInput: 0.05, output: 5 },
  "gpt-6.2-sol": { input: 2, output: 10 },
  "gpt-6.3-astra": { input: 8, output: 40 },
};

/** USD per call for services priced per request. */
export const SERVICE_PRICES: Record<string, { usdPerCall: number; note: string }> = {
  brave: { usdPerCall: 0.005, note: "Brave Search API: $5 per 1,000 requests" },
  "openai-web-search": { usdPerCall: 0.01, note: "OpenAI web search tool: $10 per 1,000 calls" },
};

export function modelCostUsd(model: string, inputTokens: number, outputTokens: number, cachedTokens = 0): number | null {
  const price = MODEL_PRICES[model];
  if (!price) return null;
  const cached = Math.min(cachedTokens, inputTokens);
  const cachedRate = price.cachedInput ?? price.input;
  return ((inputTokens - cached) * price.input + cached * cachedRate + outputTokens * price.output) / 1_000_000;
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
