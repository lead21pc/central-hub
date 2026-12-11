import {
  braveWebSearch,
  hasSecret,
  safeFetchWebPage,
} from "../bridge/tauriBridge";
import type { AisTransport, BraveSearchHit } from "./types";

function parseBraveJson(body: string): BraveSearchHit[] {
  const data = JSON.parse(body) as {
    web?: { results?: Array<{ title?: string; url?: string; description?: string }> };
  };
  const raw = data?.web?.results;
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((item) => typeof item?.url === "string" && item.url.startsWith("http"))
    .map((item) => ({
      title: typeof item.title === "string" ? item.title.trim() : item.url!,
      url: item.url!.trim(),
      description: typeof item.description === "string" ? item.description.trim() : "",
    }));
}

export function createTauriAisTransport(turnId?: string): AisTransport {
  return {
    async hasBraveKey(secretRef: string): Promise<boolean> {
      return hasSecret(secretRef);
    },

    async braveSearch(
      query: string,
      count: number,
      secretRef: string,
      signal?: AbortSignal
    ): Promise<BraveSearchHit[]> {
      const resp = await braveWebSearch(query, count, secretRef, signal, turnId);
      if (resp.status >= 400) {
        throw new Error(`Brave Search API HTTP error ${resp.status}: ${resp.body.slice(0, 200)}`);
      }
      return parseBraveJson(resp.body);
    },

    async fetchPage(url: string, timeoutSecs?: number, signal?: AbortSignal) {
      return safeFetchWebPage(url, timeoutSecs, signal, turnId);
    },
  };
}
