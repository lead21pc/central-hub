/**
 * Text normalisation for quote matching. Only differences that carry no meaning are removed:
 * Unicode compatibility forms (NFKC), typographic quotes and dashes, invisible characters, and
 * runs of whitespace. Letters, digits, case and punctuation order are kept, so a quote that
 * changes a word, a number or a name does not match.
 */

const CHAR_MAP: Record<string, string> = {
  "\u2018": "'", "\u2019": "'", "\u201a": "'", "\u201b": "'", "\u2032": "'", "\u00b4": "'", "\u0060": "'",
  "\u201c": '"', "\u201d": '"', "\u201e": '"', "\u201f": '"', "\u2033": '"', "\u00ab": '"', "\u00bb": '"',
  "\u2010": "-", "\u2011": "-", "\u2012": "-", "\u2013": "-", "\u2014": "-", "\u2015": "-", "\u2212": "-",
  "\u2026": "...",
};
const INVISIBLE = /[\u00ad\u200b\u200c\u200d\u2060\ufeff]/;
const SPACE = /\s/;

export interface NormalizedText {
  text: string;
  /** For each character of `text`, the index of the character in the original it came from. */
  map: number[];
}

/** Normalise and keep a map back to the original offsets, so a match can be shown in place. */
export function normalizeWithMap(input: string): NormalizedText {
  let text = "";
  const map: number[] = [];
  let pendingSpace = -1;
  let i = 0;
  for (const ch of input) {
    const at = i;
    i += ch.length;
    if (INVISIBLE.test(ch)) continue;
    const mapped = CHAR_MAP[ch] ?? ch.normalize("NFKC");
    for (const out of mapped) {
      if (SPACE.test(out)) {
        if (text.length && pendingSpace < 0) pendingSpace = at;
        continue;
      }
      if (pendingSpace >= 0) {
        text += " ";
        map.push(pendingSpace);
        pendingSpace = -1;
      }
      text += out;
      map.push(at);
    }
  }
  return { text, map };
}

export function normalizeForMatch(input: string): string {
  return normalizeWithMap(input).text;
}
