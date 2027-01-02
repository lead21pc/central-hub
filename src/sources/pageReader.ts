import { cleanPageFull, extractReadableText, isHtmlReadContentType, isSupportedReadContentType } from "../ais/htmlAndChunk";
import type { ReadPageResult, SourceAdapter } from "../core/registry";
import type { PageStore } from "../core/read/pageStore";
import { measureCoverage, sha256Hex, type RawFetch } from "../core/read/readLedger";

export type FetchPage = (url: string, timeoutSecs?: number, signal?: AbortSignal) => Promise<RawFetch>;

const READ_TIMEOUT_SECS = 20;

/**
 * Read a page once: fetch, extract the readable text with no length cut, hash it, store it, and
 * say how much of the page was read. A page the transport cut short is "partial", never "full".
 */
export function createPageReader(fetchPage: FetchPage, pages: PageStore) {
  return async function readPage(url: string, signal?: AbortSignal): Promise<ReadPageResult> {
    const raw = await fetchPage(url, READ_TIMEOUT_SECS, signal);
    if (raw.status >= 400) throw new Error(`HTTP ${raw.status} while reading ${url}`);
    if (!isSupportedReadContentType(raw.contentType)) throw new Error(`Unsupported content type: ${raw.contentType || "<missing>"}`);
    const text = cleanPageFull(isHtmlReadContentType(raw.contentType) ? extractReadableText(raw.body) : raw.body);
    if (!text.trim()) throw new Error("The page has no readable text.");
    const pageHash = await sha256Hex(text);
    await pages.put(pageHash, text);
    const { level, coveragePct } = measureCoverage(raw);
    const note = level === "full" ? undefined
      : coveragePct === null ? "The transport stopped at 2 MB and the server did not give the page size."
      : `The transport stopped at ${raw.receivedBytes} of ${raw.totalBytes} bytes.`;
    return { finalUrl: raw.finalUrl, text, pageHash, level, coveragePct, ...(note ? { note } : {}) };
  };
}

export function pageReaderAdapter(readPage?: (url: string, signal?: AbortSignal) => Promise<ReadPageResult>): SourceAdapter {
  return { id: "page-reader", label: "Đọc trang", milestone: "M2", ...(readPage ? { fetch: readPage } : {}) };
}
