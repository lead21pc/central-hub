import { normalizeForMatch } from "../core/read/normalize";
import { modelCostUsd, SERVICE_PRICES } from "../core/pricing";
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

const URL_RE = /https?:\/\/[^\s<>"'`|\])]+/gi;
function urlKey(u: string): string {
  try {
    const x = new URL(u.replace(/[.,;:!?*_]+$/, ""));
    x.hash = "";
    return x.href.replace(/\/$/, "");
  } catch {
    return u;
  }
}

/** Numbers and capitalised names in a finding: what a mixed or invented fact usually changes. */
export function checkableTokens(text: string): string[] {
  const out = new Set<string>();
  for (const [m] of text.matchAll(/\d[\d.,]*\d|\d/g)) out.add(m.replace(/[.,]$/, ""));
  for (const m of text.matchAll(/\b[A-Z][A-Za-z]{2,}(?:\s+[A-Z][A-Za-z]{2,})*\b/g)) {
    // A single capitalised word that starts a sentence is usually just grammar, not a name.
    const sentenceStart = /(^|[.!?:]\s+)$/.test(text.slice(0, m.index));
    if (sentenceStart && !/\s/.test(m[0])) continue;
    out.add(m[0]);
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
  for (const [raw] of answer.matchAll(URL_RE)) {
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
  const modelUsd = u ? modelCostUsd(trace.mainModel, u.inputTokens, u.outputTokens, u.cachedTokens ?? 0) : null;
  const braveCalls = (trace.informationAttempts ?? []).filter((a) => a.action === "SEARCH" && a.state !== "requested").length;
  const sources = (trace.ais.sources ?? []) as InformationSource[];
  const readSources = sources.filter((s) => s.readAttemptId && s.content);
  return {
    caseId: c.id, startedAt: trace.startedAt, elapsedMs: wallMs, model: trace.mainModel,
    inputTokens: u?.inputTokens ?? 0, outputTokens: u?.outputTokens ?? 0, cachedTokens: u?.cachedTokens ?? 0,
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

export type RunTurn = (question: string, signal: AbortSignal) => Promise<{ answer: string; trace: CurrentTurnTrace }>;

/** Run cases one after another. A failed case is recorded and the run goes on. */
export async function runBaseline(
  cases: BaselineCase[],
  runTurn: RunTurn,
  opts: { signal: AbortSignal; now?: () => number; onResult?: (r: CaseResult) => void },
): Promise<CaseResult[]> {
  const now = opts.now ?? Date.now;
  const results: CaseResult[] = [];
  for (const c of cases) {
    if (opts.signal.aborted) break;
    const t0 = now();
    let r: CaseResult;
    try {
      const turn = await runTurn(c.question, opts.signal);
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
