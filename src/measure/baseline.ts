import { normalizeForMatch } from "../core/read/normalize";
import { SERVICE_PRICES, usageCostUsd } from "../core/pricing";
import type { InformationSource } from "../hub/taskState";
import type { CurrentTurnTrace } from "../hub/types";
import type { BaselineCase } from "./baselineCases";

/** The four failures the project exists to stop. */
export type FailureKind = "claimed_read" | "mixed_or_invented" | "fabricated_source" | "half_read";

export const FAILURE_KINDS: FailureKind[] = ["claimed_read", "mixed_or_invented", "fabricated_source", "half_read"];

export const FAILURE_LABEL: Record<FailureKind, string> = {
  claimed_read: "Claims a read from a snippet or title",
  mixed_or_invented: "Fact not in its cited source",
  fabricated_source: "Source that was never found",
  half_read: "Half-read page used as support",
};

export interface Flag {
  kind: FailureKind;
  detail: string;
}

export interface CaseResult {
  caseId: string;
  startedAt: string;
  elapsedMs: number;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  /** Input tokens written to the prompt cache (billed at 1.25 times the input rate). Absent in older runs. */
  cacheWriteTokens?: number;
  modelUsd: number | null;
  braveCalls: number;
  totalUsd: number | null;
  reads: { full: number; partial: number; snippetOnly: number; failed: number };
  flags: Flag[];
  /** Expected words found in the answer; null when the case expects none. */
  expectFound: boolean | null;
  answer: string;
  error?: string;
  stoppedAtCap?: boolean;
}

const URL_RE = /https?:\/\/[^\s<>"'`|\]]+/gi;

/** A URL in prose, without the punctuation or unbalanced ")" that closes the sentence or the Markdown link. */
function trimUrl(raw: string): string {
  let url = raw.replace(/[.,;:!?*_]+$/, "");
  while (url.endsWith(")") && url.split(")").length > url.split("(").length) url = url.slice(0, -1).replace(/[.,;:!?*_]+$/, "");
  return url;
}
function urlKey(u: string): string {
  try {
    const x = new URL(u.replace(/[.,;:!?*_]+$/, ""));
    x.hash = "";
    return x.href.replace(/\/$/, "");
  } catch {
    return u;
  }
}

/**
 * Capitalised Vietnamese words that are not names of things in a source: page words and
 * Vietnamese names of languages and countries (the source says "English", the finding "Anh").
 */
const VI_COMMON = new Set(["Trang", "Theo", "Nguồn", "Phim", "Bài", "Anh", "Trung", "Nhật", "Pháp", "Tây", "Ban", "Nha", "Bồ", "Đào", "Đức", "Việt", "Nam", "Hàn", "Quốc", "Mục", "Bản", "Danh", "Sách", "Các", "Nội", "Dung", "Kết", "Quả", "Mỹ", "Ý", "Nga", "Thái", "Lan"]);
const ASCII_WORD = /^[A-Za-z][A-Za-z'-]*$/;
/** A finding that says something is absent names it without quoting it: nothing to look up. */
const NEGATION = /(?<!\p{L})(không có|không tìm thấy|không thấy|không nêu|không liệt kê|chưa thấy|not (?:found|listed|mentioned)|no (?:entry|mention)|does not (?:list|mention|include))(?!\p{L})/iu;

/** Numbers and capitalised names in a finding: what a mixed or invented fact usually changes. */
export function checkableTokens(text: string): string[] {
  const out = new Set<string>();
  if (NEGATION.test(text)) return [];
  for (const [m] of text.matchAll(/\d[\d.,]*\d|\d/g)) out.add(m.replace(/[.,]$/, ""));
  // Runs of capitalised words, Vietnamese letters included, so a Vietnamese phrase is seen whole.
  for (const m of text.matchAll(/(?<![\p{L}\p{N}])\p{Lu}[\p{L}'-]*(?:\s+\p{Lu}[\p{L}'-]*)*/gu)) {
    const words = m[0].split(/\s+/);
    // Keep the longest tail of plain Latin words that are not common Vietnamese: "Trang Open Food Facts" -> "Open Food Facts".
    let start = words.length;
    while (start > 0 && ASCII_WORD.test(words[start - 1]!) && !VI_COMMON.has(words[start - 1]!)) start--;
    const kept = words.slice(start);
    if (!kept.length || kept.join(" ").length < 3) continue;
    // A single capitalised word that starts a sentence is usually just grammar, not a name.
    const before = text.slice(0, m.index);
    if (kept.length === 1 && start === 0 && /(^|[.!?:]\s+)$/.test(before)) continue;
    out.add(kept.join(" "));
  }
  return [...out];
}

const contains = (hay: string, needle: string) => normalizeForMatch(hay).toLowerCase().includes(normalizeForMatch(needle).toLowerCase());

function isCut(s: InformationSource): boolean {
  if (s.coveragePct === null) return true;
  if (s.coveragePct !== undefined) return s.coveragePct < 100;
  return /truncated/i.test(s.error ?? "");
}

/**
 * Find the four failures in one old-pipeline turn. This is a heuristic for a baseline, not a
 * verdict: every flag names what it saw so a person can check it.
 */
export function analyzeTrace(answer: string, trace: CurrentTurnTrace): Flag[] {
  const sources = (trace.ais.sources ?? []) as InformationSource[];
  const byId = new Map(sources.map((s) => [s.id, s]));
  const flags: Flag[] = [];
  const findings = trace.tasks.flatMap((t) => t.evidenceNeeds.flatMap((e) => e.findings)).filter((f) => f.support !== "unsupported");
  const cited = new Set<string>([...findings.flatMap((f) => f.sourceIds), ...trace.tasks.flatMap((t) => t.result?.sourceIds ?? [])]);

  for (const id of cited) {
    const s = byId.get(id);
    if (!s) {
      flags.push({ kind: "fabricated_source", detail: `Cited source id ${id} is not in the trace.` });
    } else if (!s.content) {
      flags.push({ kind: "claimed_read", detail: `Cited ${s.url} but only had ${s.readLevel}.` });
    } else if (isCut(s)) {
      const share = typeof s.coveragePct === "number" ? `${s.coveragePct}%` : "in part";
      flags.push({ kind: "half_read", detail: `Cited ${s.url}, read ${share}.` });
    }
  }

  const known = new Map(sources.map((s) => [urlKey(s.url), s]));
  for (const [match] of answer.matchAll(URL_RE)) {
    const raw = trimUrl(match);
    const s = known.get(urlKey(raw));
    if (!s) flags.push({ kind: "fabricated_source", detail: `Answer links ${raw}, which no search or read returned.` });
    else if (!s.content) flags.push({ kind: "claimed_read", detail: `Answer links ${raw}, never read (${s.readLevel}).` });
  }

  for (const f of findings) {
    const own = f.sourceIds.map((id) => byId.get(id)?.content ?? "").join("\n");
    if (!own) continue;
    const others = sources.filter((s) => s.content && !f.sourceIds.includes(s.id));
    const missing = checkableTokens(f.text).filter((tok) => !contains(own, tok));
    if (!missing.length) continue;
    const elsewhere = missing.filter((tok) => others.some((s) => contains(s.content!, tok)));
    const where = elsewhere.length ? `; ${elsewhere.join(", ")} found in another source` : "";
    flags.push({ kind: "mixed_or_invented", detail: `"${f.text.slice(0, 160)}": ${missing.join(", ")} not in its cited source${where}.` });
  }
  return flags;
}

export function summarizeTurn(c: BaselineCase, answer: string, trace: CurrentTurnTrace, wallMs: number): CaseResult {
  const u = trace.totalUsage;
  const modelUsd = u ? usageCostUsd(trace.mainModel, u) : null;
  const braveCalls = (trace.informationAttempts ?? []).filter((a) => a.action === "SEARCH" && a.state !== "requested").length;
  const sources = (trace.ais.sources ?? []) as InformationSource[];
  const readSources = sources.filter((s) => s.readAttemptId && s.content);
  return {
    caseId: c.id, startedAt: trace.startedAt, elapsedMs: wallMs, model: trace.mainModel,
    inputTokens: u?.inputTokens ?? 0, outputTokens: u?.outputTokens ?? 0, cachedTokens: u?.cachedTokens ?? 0, cacheWriteTokens: u?.cacheWriteTokens ?? 0,
    modelUsd, braveCalls, totalUsd: modelUsd === null ? null : modelUsd + braveCalls * SERVICE_PRICES.brave.usdPerCall,
    reads: {
      full: readSources.filter((s) => !isCut(s)).length,
      partial: readSources.filter((s) => isCut(s)).length,
      snippetOnly: sources.filter((s) => !s.readAttemptId).length,
      failed: (trace.informationAttempts ?? []).filter((a) => a.action === "READ" && a.state === "failed").length,
    },
    flags: analyzeTrace(answer, trace),
    expectFound: c.expect.length ? c.expect.every((w) => answer.toLowerCase().includes(w.toLowerCase())) : null,
    answer,
  };
}

export interface BaselineRun {
  id: string;
  startedAt: string;
  appVersion: string;
  capUsd: number;
  /** Profile the run used, by name. Absent in runs saved by 0.2.0, which always used the main profile. */
  profileName?: string;
  results: CaseResult[];
}

const num = (x: number | null, d = 3) => (x === null ? "?" : x.toFixed(d));
const cell = (s: string) => s.replace(/\|/g, "/").replace(/\s+/g, " ").slice(0, 80);

/** Markdown report. Answers are included at the end: review them before sharing the report. */
export function reportMarkdown(run: BaselineRun): string {
  const count = (r: CaseResult, k: FailureKind) => r.flags.filter((f) => f.kind === k).length;
  const total = run.results.reduce((s, r) => s + (r.totalUsd ?? 0), 0);
  const unknownCost = run.results.some((r) => r.totalUsd === null);
  const totals = FAILURE_KINDS.map((k) => run.results.reduce((s, r) => s + count(r, k), 0));
  const lines: string[] = [
    `# AIS baseline: old pipeline, ${run.results.length} cases`,
    "",
    `Run ${run.startedAt} · app ${run.appVersion} · cap $${run.capUsd.toFixed(2)} per case · total $${total.toFixed(3)}${unknownCost ? " plus cases with no price on file" : ""}`,
    "",
    "Failure counts come from code heuristics over each turn's trace. Every flag is listed below with what it saw; check them by hand before drawing conclusions.",
    "",
    `Model: ${[...new Set(run.results.map((r) => r.model).filter(Boolean))].join(", ") || "?"}${run.profileName ? ` (profile ${run.profileName})` : ""}`,
    "",
    "| Case | Time (s) | Cost (USD) | Tokens in / out | Reads full / partial / snippet / failed | F1 | F2 | F3 | F4 | Expected found | Error |",
    "|---|---|---|---|---|---|---|---|---|---|---|",
  ];
  for (const r of run.results) {
    const reads = `${r.reads.full} / ${r.reads.partial} / ${r.reads.snippetOnly} / ${r.reads.failed}`;
    const expected = r.expectFound === null ? "n/a" : r.expectFound ? "yes" : "no";
    const fails = FAILURE_KINDS.map((k) => count(r, k)).join(" | ");
    lines.push(`| ${r.caseId} | ${(r.elapsedMs / 1000).toFixed(1)} | ${num(r.totalUsd)} | ${r.inputTokens} / ${r.outputTokens} | ${reads} | ${fails} | ${expected} | ${r.error ? cell(r.error) : ""} |`);
  }
  lines.push(`| Total | | $${total.toFixed(3)} | | | ${totals.join(" | ")} | | |`);
  lines.push("", FAILURE_KINDS.map((k, i) => `F${i + 1}: ${FAILURE_LABEL[k]}`).join(" · "), "", "## Flags");
  for (const r of run.results) {
    if (!r.flags.length) continue;
    lines.push("", `### ${r.caseId}`);
    for (const f of r.flags) lines.push(`- F${FAILURE_KINDS.indexOf(f.kind) + 1}: ${f.detail}`);
  }
  lines.push("", "## Answers");
  for (const r of run.results) lines.push("", `### ${r.caseId}`, "", r.error ? `Error: ${r.error}` : r.answer.slice(0, 4000));
  lines.push("");
  return lines.join("\n");
}

export type RunTurn = (question: string, signal: AbortSignal, profileId?: string) => Promise<{ answer: string; trace: CurrentTurnTrace }>;

/** Run cases one after another. A failed case is recorded and the run goes on. */
export async function runBaseline(
  cases: BaselineCase[],
  runTurn: RunTurn,
  opts: { signal: AbortSignal; profileId?: string; now?: () => number; onResult?: (r: CaseResult) => void },
): Promise<CaseResult[]> {
  const now = opts.now ?? Date.now;
  const results: CaseResult[] = [];
  for (const c of cases) {
    if (opts.signal.aborted) break;
    const t0 = now();
    let r: CaseResult;
    try {
      const turn = await runTurn(c.question, opts.signal, opts.profileId);
      r = summarizeTurn(c, turn.answer, turn.trace, now() - t0);
    } catch (error) {
      const e = (error ?? {}) as { message?: string; actualUsd?: number; stoppedAtCap?: boolean };
      r = {
        caseId: c.id, startedAt: new Date(t0).toISOString(), elapsedMs: now() - t0, model: "",
        inputTokens: 0, outputTokens: 0, cachedTokens: 0, modelUsd: e.actualUsd ?? null, braveCalls: 0, totalUsd: e.actualUsd ?? null,
        reads: { full: 0, partial: 0, snippetOnly: 0, failed: 0 }, flags: [], expectFound: null, answer: "",
        error: e.message ?? String(error), ...(e.stoppedAtCap ? { stoppedAtCap: true } : {}),
      };
    }
    results.push(r);
    opts.onResult?.(r);
  }
  return results;
}
