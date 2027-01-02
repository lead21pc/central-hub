import type { ReadLevel, ReadRecord } from "../types";

/** What the transport returned for one page fetch. Mirrors the native safe fetch result. */
export interface RawFetch {
  finalUrl: string;
  status: number;
  contentType: string;
  body: string;
  /** True when the transport stopped before the end of the page. */
  truncated: boolean;
  /** Bytes received. Absent from older native builds. */
  receivedBytes?: number;
  /** Size the server announced, when it announced one. */
  totalBytes?: number | null;
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * How much of the page was read. A page the transport cut short is partial: its share is the
 * bytes received over the size the server announced, or null when the server announced none.
 * A page read to the end is full, 100%.
 */
export function measureCoverage(fetch: Pick<RawFetch, "truncated" | "receivedBytes" | "totalBytes">): { level: Extract<ReadLevel, "full" | "partial">; coveragePct: number | null } {
  if (!fetch.truncated) return { level: "full", coveragePct: 100 };
  const { receivedBytes, totalBytes } = fetch;
  if (receivedBytes && totalBytes && totalBytes > receivedBytes) {
    return { level: "partial", coveragePct: Math.min(99.9, Math.floor((receivedBytes / totalBytes) * 1000) / 10) };
  }
  return { level: "partial", coveragePct: null };
}

/** Coverage of a text that was cut to `keptChars` from `fullChars`, as the old pipeline does at 80,000 characters. */
export function cutCoverage(keptChars: number, fullChars: number): number {
  if (fullChars <= 0 || keptChars >= fullChars) return 100;
  return Math.min(99.9, Math.floor((keptChars / fullChars) * 1000) / 10);
}

export function readRecord(args: {
  id: string;
  sourceId: string;
  level: ReadLevel;
  coveragePct: number | null;
  pageHash: string;
  readAt: string;
  pageChars?: number;
  note?: string;
}): ReadRecord {
  return {
    id: args.id, sourceId: args.sourceId, level: args.level, coveragePct: args.coveragePct,
    pageHash: args.pageHash, readAt: args.readAt, how: "app",
    ...(args.pageChars !== undefined ? { pageChars: args.pageChars } : {}),
    ...(args.note ? { note: args.note } : {}),
  };
}
