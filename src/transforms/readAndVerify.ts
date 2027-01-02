import { checkQuote, QUOTE_CHECK_REASON } from "../core/read/quoteVerifier";
import type { CaseAdditions, Transform } from "../core/registry";
import type { Case, EntityRef, Quote, ReadRecord, Source } from "../core/types";

const CODE_ONLY = "Runs in code, 0 tokens";
const FETCH_ONLY = "Fetch and text extraction in code, 0 tokens";

const idStamp = (now: string) => Date.parse(now).toString(36);

/** Sources a read-page step starts from: the chosen source, or every source of the case not read yet. */
function sourcesToRead(c: Case, inputs: EntityRef[]): Source[] {
  const picked = inputs.filter((r) => r.kind === "source").map((r) => c.sources.find((s) => s.id === r.id)).filter((s): s is Source => !!s);
  if (picked.length) return picked;
  return c.sources.filter((s) => !c.reads.some((r) => r.sourceId === s.id && r.how === "app" && r.level !== "failed"));
}

export const readPage: Transform = {
  id: "read-page",
  label: "Đọc trọn trang, ghi % đã đọc",
  description: "Đọc trang một lần, lưu văn bản theo hash, ghi mức đọc và % đã đọc. Trang bị cắt ghi là đọc một phần.",
  appliesTo: ["source", "case"],
  niches: "all",
  milestone: "M2",
  estimate: () => ({ usd: 0, basis: FETCH_ONLY }),
  async run(ctx) {
    if (!ctx.services.readPage) throw new Error("The page reader is not available here: open the desktop app.");
    const now = ctx.services.now?.() ?? new Date().toISOString();
    const targets = sourcesToRead(ctx.case, ctx.inputs);
    if (!targets.length) throw new Error("No source to read: add a URL first.");
    const reads: ReadRecord[] = [];
    const log: string[] = [];
    let n = ctx.case.reads.length;
    for (const s of targets) {
      const id = `rd_${++n}_${idStamp(now)}`;
      try {
        const page = await ctx.services.readPage(s.url, ctx.signal);
        reads.push({ id, sourceId: s.id, level: page.level, coveragePct: page.coveragePct, pageHash: page.pageHash, readAt: now, how: "app", pageChars: page.text.length, ...(page.note ? { note: page.note } : {}) });
        log.push(page.level === "full" ? `Read ${s.url} in full, ${page.text.length} characters.` : `Read ${s.url} in part: ${page.coveragePct === null ? "share unknown" : `${page.coveragePct}%`}.`);
      } catch (error) {
        if (ctx.signal?.aborted) throw error;
        const message = error instanceof Error ? error.message : String(error);
        reads.push({ id, sourceId: s.id, level: "failed", coveragePct: 0, pageHash: "", readAt: now, how: "app", note: message });
        log.push(`Could not read ${s.url}: ${message}`);
      }
    }
    return { add: { reads }, actualUsd: 0, actualBasis: FETCH_ONLY, log };
  },
};

/** Quotes a verify step looks at, from the chosen entity. */
function quotesFor(c: Case, inputs: EntityRef[]): Quote[] {
  const ids = new Set<string>();
  for (const ref of inputs) {
    if (ref.kind === "claim") c.claims.find((x) => x.id === ref.id)?.quoteIds.forEach((q) => ids.add(q));
    if (ref.kind === "candidate") c.matches.filter((m) => m.candidateId === ref.id).forEach((m) => m.quoteIds.forEach((q) => ids.add(q)));
    if (ref.kind === "offer") {
      const o = c.offers.find((x) => x.id === ref.id);
      if (o?.price) ids.add(o.price.quoteId);
      Object.values(o?.conditions ?? {}).forEach((k) => k?.quoteId && ids.add(k.quoteId));
    }
    if (ref.kind === "source") {
      const reads = new Set(c.reads.filter((r) => r.sourceId === ref.id).map((r) => r.id));
      c.quotes.filter((q) => reads.has(q.readRecordId)).forEach((q) => ids.add(q.id));
    }
    if (ref.kind === "case") c.quotes.forEach((q) => ids.add(q.id));
  }
  return c.quotes.filter((q) => ids.has(q.id));
}

export const verifyQuote: Transform = {
  id: "verify-quote",
  label: "Kiểm đoạn trích có thật trong trang",
  description: "So đoạn trích với văn bản trang đã lưu. Chạy bằng mã.",
  appliesTo: ["claim", "candidate", "offer", "source", "case"],
  niches: "all",
  milestone: "M2",
  estimate: () => ({ usd: 0, basis: CODE_ONLY }),
  async run(ctx) {
    const pages = ctx.services.pages;
    if (!pages) throw new Error("No page store: quotes cannot be checked here.");
    const reads = new Map(ctx.case.reads.map((r) => [r.id, r]));
    const quoteChecks: NonNullable<CaseAdditions["quoteChecks"]> = [];
    const log: string[] = [];
    let kept = 0;
    for (const q of quotesFor(ctx.case, ctx.inputs)) {
      const read = reads.get(q.readRecordId);
      if (!read || read.how !== "app" || !read.pageHash) { kept++; continue; }
      const result = checkQuote(q.text, await pages.get(read.pageHash));
      if (result.status === "verified") {
        quoteChecks.push({ quoteId: q.id, verified: "verified", offset: result.offset });
        log.push(`Quote ${q.id}: found at character ${result.offset}.`);
      } else {
        quoteChecks.push({ quoteId: q.id, verified: "not_found" });
        log.push(`Quote ${q.id}: ${QUOTE_CHECK_REASON[result.reason]}`);
      }
    }
    if (kept) log.push(`${kept} quotes have no page stored by the app (sample or hand reads) and stay unchecked.`);
    if (!quoteChecks.length && !kept) log.push("No quotes to check here.");
    const found = quoteChecks.filter((x) => x.verified === "verified").length;
    log.push(`Checked ${quoteChecks.length}: ${found} found, ${quoteChecks.length - found} not found.`);
    return { add: { quoteChecks }, actualUsd: 0, actualBasis: CODE_ONLY, log };
  },
};
