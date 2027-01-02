/**
 * Parts of a page sent to the model. A long page is cut at paragraph ends into parts of at most
 * CHUNK_CHARS characters, so every part of the page is sent, each part once.
 */
export const CHUNK_CHARS = 24_000;

export interface Chunk {
  start: number;
  end: number;
}

export function chunkText(text: string, maxChars = CHUNK_CHARS): Chunk[] {
  const out: Chunk[] = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(text.length, start + maxChars);
    if (end < text.length) {
      // Prefer a paragraph end, then a sentence end, then a space, in the last third of the part.
      const floor = start + Math.floor(maxChars * 2 / 3);
      const window = text.slice(floor, end);
      const cut = [window.lastIndexOf("\n"), window.lastIndexOf(". "), window.lastIndexOf(" ")].find((i) => i >= 0);
      if (cut !== undefined) end = floor + cut + 1;
    }
    out.push({ start, end });
    start = end;
  }
  return out;
}
