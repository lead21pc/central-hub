export const MAX_CLEAN_PAGE_CHARS = 80_000;

export const SUPPORTED_READ_CONTENT_TYPES = [
  "text/html",
  "application/xhtml+xml",
  "text/plain",
  "text/markdown",
  "text/csv",
  "application/json",
  "application/xml",
  "text/xml",
] as const;

const SUPPORTED_READ_CONTENT_TYPE_SET: ReadonlySet<string> = new Set(SUPPORTED_READ_CONTENT_TYPES);

export function normalizeReadContentType(raw: string): string {
  const idx = raw.indexOf(";");
  return (idx === -1 ? raw : raw.slice(0, idx)).trim().toLowerCase();
}

export function isSupportedReadContentType(raw: string): boolean {
  return SUPPORTED_READ_CONTENT_TYPE_SET.has(normalizeReadContentType(raw));
}

export function isHtmlReadContentType(raw: string): boolean {
  const media = normalizeReadContentType(raw);
  return media === "text/html" || media === "application/xhtml+xml";
}
const BOILERPLATE_PHRASES = [
  "accept all cookies",
  "manage cookie preferences",
  "cookie settings",
  "privacy choices",
  "we use cookies",
  "skip to content",
  "back to top",
  "all rights reserved",
  "subscribe to our newsletter",
  "sign up for our newsletter",
];

const EXACT_BOILERPLATE_LABELS = new Set([
  "advertisement",
  "sponsored",
  "skip to content",
  "back to top",
]);

export function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_m, dec) => {
      const code = Number(dec);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : " ";
    })
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : " ";
    });
}

/**
 * Fix #3: Robust HTML text extraction that strips paired noisy elements cleanly
 * without getting stuck on unclosed <nav>/<aside>/<header> tags.
 */
export function extractReadableText(html: string): string {
  let s = html;
  // Remove HTML comments
  s = s.replace(/<!--[\s\S]*?-->/g, " ");
  // Remove paired non-content blocks (only matched open+close pairs, so unclosed tags never swallow the rest of the page)
  const stripBlocks = ["script", "style", "noscript", "svg", "template", "iframe", "nav", "footer", "header", "aside", "form"];
  for (const tag of stripBlocks) {
    const re = new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}\\s*>`, "gi");
    s = s.replace(re, "\n");
  }
  // Insert line breaks around block-level tags
  s = s.replace(/<\/?(?:p|br|li|h[1-6]|article|main|section|div|tr|td|th|blockquote|pre|dt|dd)\b[^>]*>/gi, "\n");
  // Strip remaining tags (including any unclosed <nav> / <aside> opening tag)
  s = s.replace(/<[^>]+>/g, " ");
  s = decodeHtmlEntities(s);
  s = s.replace(/[ \t\r\f\v]+/g, " ");
  s = s.replace(/\n[ \t]+/g, "\n");
  s = s.replace(/\n{3,}/g, "\n\n");
  return s.trim();
}

/**
 * Retain up to 80,000 chars and only filter boilerplate
 * on short lines (< 120 chars) so real article paragraphs mentioning "advertisement"
 * or "cookie settings" are preserved intact.
 */
export function cleanPageContent(rawText: string): string {
  const cleaned: string[] = [];
  const seen = new Set<string>();

  for (const line of rawText.replace(/\u00a0/g, " ").split(/\r?\n/)) {
    const para = line.replace(/\s+/g, " ").trim();
    if (!para) continue;
    const norm = para.toLowerCase();

    if (
      EXACT_BOILERPLATE_LABELS.has(norm) ||
      (para.length < 80 && BOILERPLATE_PHRASES.some((phrase) => norm.includes(phrase)))
    ) {
      continue;
    }
    if (seen.has(norm)) continue;
    seen.add(norm);
    cleaned.push(para);
  }

  return cleaned.join("\n\n").slice(0, MAX_CLEAN_PAGE_CHARS).trimEnd();
}
