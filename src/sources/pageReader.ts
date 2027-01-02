import { cleanPageFull, extractReadableText, isHtmlReadContentType, isSupportedReadContentType } from "../ais/htmlAndChunk";
import type { ReadPageResult, SourceAdapter } from "../core/registry";
import type { PageStore } from "../core/read/pageStore";
import { measureCoverage, sha256Hex, type RawFetch } from "../core/read/readLedger";

export interface FetchOptions {
  /** Send the headers a desktop browser sends. */
  browserLike?: boolean;
  /** Body size at which the transport stops. */
  maxBytes?: number;
  /** Accept PDF files; the native side returns their text. */
  allowPdf?: boolean;
}

export type FetchPage = (url: string, timeoutSecs?: number, signal?: AbortSignal, opts?: FetchOptions) => Promise<RawFetch>;

const READ_TIMEOUT_SECS = 30;
/** Long pages and PDFs are read to the end up to this size; past it the read is partial with its %. */
export const READER_MAX_BYTES = 24 * 1024 * 1024;
const WAYBACK_AVAILABLE = "https://archive.org/wayback/available?url=";

const blockedStatus = (error: unknown): number | null => {
  const m = (error instanceof Error ? error.message : String(error)).match(/\bHTTP (401|403|429|451)\b/);
  return m ? Number(m[1]) : null;
};

const isPdf = (contentType: string) => /^application\/(?:x-)?pdf\b/i.test(contentType.trim());

/** The Wayback Machine copy closest to now, as raw page bytes (the id_ form has no archive toolbar). */
async function archivedCopy(fetchPage: FetchPage, url: string, signal?: AbortSignal): Promise<{ url: string; timestamp: string } | null> {
  const raw = await fetchPage(`${WAYBACK_AVAILABLE}${encodeURIComponent(url)}`, 15, signal);
  if (raw.status >= 400) return null;
  let closest: { available?: boolean; url?: string; timestamp?: string; status?: string } | undefined;
  try { closest = JSON.parse(raw.body)?.archived_snapshots?.closest; } catch { return null; }
  if (!closest?.available || !closest.url || !closest.timestamp || (closest.status && closest.status !== "200")) return null;
  const rawUrl = closest.url.replace(/^http:/, "https:").replace(/\/web\/(\d{14})\//, "/web/$1id_/");
  return { url: rawUrl, timestamp: closest.timestamp };
}

const stampDate = (ts: string) => `${ts.slice(0, 4)}-${ts.slice(4, 6)}-${ts.slice(6, 8)}`;

/**
 * Read a page once: fetch, extract the readable text with no length cut, hash it, store it, and
 * say how much of the page was read. A page the transport cut short is "partial", never "full".
 * A page that refuses the app (HTTP 401, 403, 429, 451) is tried once with browser headers, then
 * from its Wayback Machine copy; the note says which copy was read and when it was archived.
 */
export function createPageReader(fetchPage: FetchPage, pages: PageStore) {
  const opts: FetchOptions = { maxBytes: READER_MAX_BYTES, allowPdf: true };
  return async function readPage(url: string, signal?: AbortSignal): Promise<ReadPageResult> {
    let raw: RawFetch;
    let via = "";
    try {
      raw = await fetchPage(url, READ_TIMEOUT_SECS, signal, opts);
      if (raw.status >= 400) throw new Error(`HTTP ${raw.status} while reading ${url}`);
    } catch (first) {
      const status = blockedStatus(first);
      if (status === null || signal?.aborted) throw first;
      try {
        raw = await fetchPage(url, READ_TIMEOUT_SECS, signal, { ...opts, browserLike: true });
        if (raw.status >= 400) throw new Error(`HTTP ${raw.status} while reading ${url}`);
        via = `The site answered HTTP ${status} to the app; read with browser headers.`;
      } catch (second) {
        if (signal?.aborted || blockedStatus(second) === null) throw second;
        const copy = await archivedCopy(fetchPage, url, signal).catch(() => null);
        if (!copy) throw new Error(`HTTP ${status} while reading ${url}, also with browser headers, and the Wayback Machine has no copy.`);
        raw = await fetchPage(copy.url, READ_TIMEOUT_SECS, signal, opts);
        if (raw.status >= 400) throw new Error(`HTTP ${raw.status} while reading the Wayback Machine copy of ${url}`);
        via = `The site answered HTTP ${status}; read the Wayback Machine copy of ${stampDate(copy.timestamp)}, which may differ from the live page.`;
      }
    }
    const pdf = isPdf(raw.contentType);
    if (!pdf && !isSupportedReadContentType(raw.contentType)) throw new Error(`Unsupported content type: ${raw.contentType || "<missing>"}`);
    const text = cleanPageFull(isHtmlReadContentType(raw.contentType) ? extractReadableText(raw.body) : raw.body);
    if (!text.trim()) throw new Error("The page has no readable text.");
    const pageHash = await sha256Hex(text);
    await pages.put(pageHash, text, raw.finalUrl);
    const { level, coveragePct } = measureCoverage(raw);
    const cut = level === "full" ? ""
      : coveragePct === null ? `The transport stopped at ${Math.round(READER_MAX_BYTES / 1024 / 1024)} MB and the server did not give the page size.`
      : `The transport stopped at ${raw.receivedBytes} of ${raw.totalBytes} bytes.`;
    const note = [pdf ? "Text taken from the PDF." : "", via, cut].filter(Boolean).join("; ");
    return { finalUrl: raw.finalUrl, text, pageHash, level, coveragePct, ...(note ? { note } : {}) };
  };
}

export function pageReaderAdapter(readPage?: (url: string, signal?: AbortSignal) => Promise<ReadPageResult>): SourceAdapter {
  return { id: "page-reader", label: "Đọc trang", milestone: "M2", ...(readPage ? { fetch: readPage } : {}) };
}
