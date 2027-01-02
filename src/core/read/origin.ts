import { normalizeForMatch } from "./normalize";

/**
 * Which sources share an origin. Two sources count as one when they are on the same site, or
 * when one page's text is a copy of the other's (a syndicated article, a mirror, a scraper).
 */

/** Public suffixes with two labels that are common in the sources AIS reads. */
const TWO_LABEL_SUFFIXES = new Set([
  "co.uk", "org.uk", "ac.uk", "gov.uk", "me.uk", "com.au", "net.au", "org.au", "edu.au", "gov.au",
  "co.jp", "ne.jp", "or.jp", "co.kr", "com.vn", "net.vn", "org.vn", "edu.vn", "gov.vn", "co.nz",
  "com.br", "com.cn", "com.hk", "com.sg", "com.tw", "co.in", "com.mx", "co.za", "com.tr",
]);

/** The registrable site of a URL: "en.wikipedia.org" and "m.wikipedia.org" are both "wikipedia.org". */
export function siteOf(url: string): string {
  let host: string;
  try { host = new URL(url).hostname.toLowerCase(); } catch { return url.toLowerCase(); }
  if (/^[\d.]+$/.test(host) || host.includes(":")) return host;
  const labels = host.replace(/\.$/, "").split(".");
  if (labels.length <= 2) return labels.join(".");
  const lastTwo = labels.slice(-2).join(".");
  return TWO_LABEL_SUFFIXES.has(lastTwo) ? labels.slice(-3).join(".") : lastTwo;
}

const SHINGLE_WORDS = 8;
/** Enough of a page to tell a copy, without hashing every word of a very long page. */
const MAX_WORDS = 60_000;

function fnv1a(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** Hashes of every run of eight words, after the same normalisation quotes get. */
export function shingles(text: string): Set<number> {
  const words = normalizeForMatch(text).toLowerCase().split(" ").filter(Boolean).slice(0, MAX_WORDS);
  const out = new Set<number>();
  for (let i = 0; i + SHINGLE_WORDS <= words.length; i++) out.add(fnv1a(words.slice(i, i + SHINGLE_WORDS).join(" ")));
  return out;
}

/**
 * True when the shorter text is mostly contained in the longer one: at least 80% of its
 * eight-word runs appear there. Menus and footers differ between copies; the article does not.
 */
export function isCopy(a: Set<number>, b: Set<number>): boolean {
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  if (small.size < 30) return false;
  let shared = 0;
  for (const h of small) if (large.has(h)) shared++;
  return shared / small.size >= 0.8;
}
