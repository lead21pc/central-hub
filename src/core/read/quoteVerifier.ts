import type { Verifier } from "../registry";
import type { Quote } from "../types";
import { normalizeForMatch, normalizeWithMap } from "./normalize";

/** Shorter quotes match too easily by chance to count as evidence. */
export const MIN_QUOTE_CHARS = 20;

export type QuoteCheck =
  | { status: "verified"; offset: number; length: number; occurrences: number }
  | { status: "not_found"; reason: "absent" | "too_short" | "no_page_text" };

/**
 * Is this quote, word for word, in the page text that was stored when the page was read?
 * Runs in code, costs nothing, and never asks a model. The offset is in the original page text.
 */
export function checkQuote(quote: string, pageText: string | undefined | null): QuoteCheck {
  return quoteChecker(pageText)(quote);
}

/** A checker for many quotes against one page, which normalises the page once. */
export function quoteChecker(pageText: string | undefined | null): (quote: string) => QuoteCheck {
  let hay: ReturnType<typeof normalizeWithMap> | null = null;
  return (quote) => {
    const needle = normalizeForMatch(quote);
    if (needle.length < MIN_QUOTE_CHARS) return { status: "not_found", reason: "too_short" };
    if (!pageText) return { status: "not_found", reason: "no_page_text" };
    hay ??= normalizeWithMap(pageText);
    const first = hay.text.indexOf(needle);
    if (first < 0) return { status: "not_found", reason: "absent" };
    let occurrences = 0;
    for (let at = first; at >= 0; at = hay.text.indexOf(needle, at + 1)) occurrences++;
    const start = hay.map[first]!;
    const lastChar = hay.map[first + needle.length - 1]!;
    const end = lastChar + (pageText.codePointAt(lastChar)! > 0xffff ? 2 : 1);
    return { status: "verified", offset: start, length: end - start, occurrences };
  };
}

export const QUOTE_CHECK_REASON: Record<Exclude<QuoteCheck, { status: "verified" }>["reason"], string> = {
  absent: "Not in the stored page text.",
  too_short: "Shorter than 20 characters, too likely to match by chance.",
  no_page_text: "No stored page text to compare with.",
};

export const quoteInPageVerifier: Verifier = {
  id: "quote-in-page",
  label: "Đoạn trích có trong trang",
  milestone: "M2",
  check: (quote: Quote, pageText: string): Quote["verified"] => checkQuote(quote.text, pageText).status,
};
