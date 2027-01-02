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
 * Remove every `open ... close` span. Each search resumes where the previous one ended, so
 * hostile pages stay linear: backtracking regexes took minutes on 2 MiB of unclosed openers.
 */
function stripPairedSpans(
  input: string,
  openRe: RegExp,
  closeRe: RegExp,
  replacement: string,
  openHasAttributes: boolean
): string {
  let out = "";
  let pos = 0;
  openRe.lastIndex = 0;
  for (let open = openRe.exec(input); open; open = openRe.exec(input)) {
    let bodyStart = openRe.lastIndex;
    if (openHasAttributes) {
      const tagEnd = input.indexOf(">", bodyStart);
      if (tagEnd === -1) break;
      bodyStart = tagEnd + 1;
    }
    closeRe.lastIndex = bodyStart;
    // No closer after this opener means none after any later opener either.
    if (!closeRe.exec(input)) break;
    out += input.slice(pos, open.index) + replacement;
    pos = closeRe.lastIndex;
    openRe.lastIndex = pos;
  }
  return out + input.slice(pos);
}

/** Replace each tag that starts with `startRe` and runs to the next ">", in linear time. */
function replaceTags(input: string, startRe: RegExp, replacement: string): string {
  let out = "";
  let pos = 0;
  startRe.lastIndex = 0;
  for (let start = startRe.exec(input); start; start = startRe.exec(input)) {
    const end = input.indexOf(">", startRe.lastIndex);
    if (end === -1) break;
    out += input.slice(pos, start.index) + replacement;
    pos = end + 1;
    startRe.lastIndex = pos;
  }
  return out + input.slice(pos);
}

/**
 * Fix #3: Robust HTML text extraction that strips paired noisy elements cleanly
 * without getting stuck on unclosed <nav>/<aside>/<header> tags.
 */
export function extractReadableText(html: string): string {
  let s = html;
  // Remove HTML comments
  s = stripPairedSpans(s, /<!--/g, /-->/g, " ", false);
  // Remove paired non-content blocks (only matched open+close pairs, so unclosed tags never swallow the rest of the page)
  const stripBlocks = ["script", "style", "noscript", "svg", "template", "iframe", "nav", "footer", "header", "aside", "form"];
  for (const tag of stripBlocks) {
    s = stripPairedSpans(s, new RegExp(`<${tag}\\b`, "gi"), new RegExp(`</${tag}\\s*>`, "gi"), "\n", true);
  }
  // Insert line breaks around block-level tags
  s = replaceTags(s, /<\/?(?:p|br|li|h[1-6]|article|main|section|div|tr|td|th|blockquote|pre|dt|dd)\b/gi, "\n");
  // Strip remaining tags (including any unclosed <nav> / <aside> opening tag)
  s = replaceTags(s, /<(?!>)/g, " ");
  s = decodeHtmlEntities(s);
  s = s.replace(/[ \t\r\f\v]+/g, " ");
  s = s.replace(/\n[ \t]+/g, "\n");
  s = s.replace(/\n{3,}/g, "\n\n");
  return s.trim();
}

/**
 * Retain up to 80,000 chars and only filter boilerplate
 * on short lines (< 120 chars) so real article paragraphs mentioning "advertisement"
 * or "cookie settings" are preserved intact. Repeated lines are kept: equal table cells,
 * CSV rows and JSON lines are data, and dropping them silently corrupts the evidence.
 */
export function cleanPageContent(rawText: string): string {
  return cleanPage(rawText).text;
}

/** Same as cleanPageContent, also reporting the length before the cut so callers can flag it. */
export function cleanPage(rawText: string): { text: string; fullLength: number } {
  const full = cleanPageFull(rawText);
  return { text: full.slice(0, MAX_CLEAN_PAGE_CHARS).trimEnd(), fullLength: full.length };
}

/** The whole cleaned page, with no length cut. The workbench page reader stores this text. */
export function cleanPageFull(rawText: string): string {
  const cleaned: string[] = [];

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
    cleaned.push(para);
  }

  return cleaned.join("\n\n");
}
