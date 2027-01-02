import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ModelAdapter } from "../../adapters/types";
import type { AisTransport } from "../../ais/types";
import { DEFAULT_APP_SETTINGS } from "../../hub/persistence";
import { runCentralHubTurn } from "../../hub/orchestrator";
import type { CurrentTurnTrace } from "../../hub/types";
import { analyzeTrace, checkableTokens, reportMarkdown, runBaseline, summarizeTurn } from "../../measure/baseline";
import { modelCostUsd } from "../pricing";
import { pickDefaultProfile } from "../../ui/measure/MeasurePanel";
import { BASELINE_CASES } from "../../measure/baselineCases";
import { createPageReader } from "../../sources/pageReader";
import { CurrentTraceView } from "../../ui/TracePanel";
import { addEntry, addQuote, emptyCase } from "../../ui/workbench/Workbench";
import { createDefaultRegistry } from "../defaultRegistry";
import { displayVerdict, EvidenceError, makeClaim, readRecordViolations, validateCase } from "../evidence";
import { normalizeForMatch } from "../read/normalize";
import { MemoryPageStore } from "../read/pageStore";
import { checkQuote, quoteInPageVerifier } from "../read/quoteVerifier";
import { cutCoverage, measureCoverage, sha256Hex } from "../read/readLedger";
import type { Services } from "../registry";
import { SLOTS } from "../slots";
import { approveStep, proposeStep, runStep } from "../steps/engine";
import type { Case } from "../types";

const PAGE = `<html><head><title>Ace Lightning</title><script>var x = "not text";</script></head><body>
<h1>Ace Lightning</h1>
<p>He is able to fly, has superhuman\u00a0strength, and can project blasts of lightning from the wrist cannons he wears.</p>
<p>No.\u00a0of episodes:   39</p>
<p>“Lightning Knights” aired on CBBC — 2002–2005.</p>
</body></html>`;

const NOW = "2027-01-02T09:00:00.000Z";

describe("quote verifier", () => {
  const text = "He is able to fly, has superhuman\u00a0strength,\n and can project blasts of lightning.";

  it("finds a quote that differs only in whitespace, Unicode form and typographic marks", () => {
    const r = checkQuote("has superhuman strength, and can project blasts", text);
    expect(r.status).toBe("verified");
    if (r.status === "verified") expect(text.slice(r.offset, r.offset + r.length)).toBe("has superhuman\u00a0strength,\n and can project blasts");
    expect(checkQuote('"Lightning Knights" aired on CBBC - 2002-2005', "“Lightning Knights” aired on CBBC — 2002–2005.").status).toBe("verified");
    expect(normalizeForMatch("ﬁne\u200b  text")).toBe("fine text");
  });

  it("rejects a fabricated quote, a changed number, and a quote too short to mean anything", () => {
    expect(checkQuote("He is able to fly and breathe fire from his wrist cannons", text)).toEqual({ status: "not_found", reason: "absent" });
    expect(checkQuote("Number of episodes in total: 52", "Number of episodes in total: 39, in three series")).toEqual({ status: "not_found", reason: "absent" });
    expect(checkQuote("able to fly", text)).toEqual({ status: "not_found", reason: "too_short" });
    expect(checkQuote("has superhuman strength, and can project", null)).toEqual({ status: "not_found", reason: "no_page_text" });
    expect(checkQuote("HAS SUPERHUMAN STRENGTH, AND CAN PROJECT", text).status).toBe("not_found");
  });

  it("is the plugged quote-in-page verifier", () => {
    const reg = createDefaultRegistry();
    expect(reg.verifier("quote-in-page")?.check).toBe(quoteInPageVerifier.check);
    expect(SLOTS.find((s) => s.id === "verify-quote")!.probe(reg)).toBe("plugged");
    expect(SLOTS.find((s) => s.id === "real-cost")!.probe(reg)).toBe("plugged");
    expect(SLOTS.find((s) => s.id === "read-page")!.probe(reg)).toBe("empty");
    expect(SLOTS.find((s) => s.id === "read-page")!.probe(createDefaultRegistry({ readPage: async () => { throw new Error("x"); } }))).toBe("plugged");
  });
});

describe("read ledger", () => {
  it("records a page cut by the transport as partial with its share, never full", () => {
    expect(measureCoverage({ truncated: false })).toEqual({ level: "full", coveragePct: 100 });
    expect(measureCoverage({ truncated: true, receivedBytes: 2_097_152, totalBytes: 8_388_608 })).toEqual({ level: "partial", coveragePct: 25 });
    expect(measureCoverage({ truncated: true, receivedBytes: 2_097_152, totalBytes: 2_097_153 }).coveragePct).toBeLessThan(100);
    expect(measureCoverage({ truncated: true, receivedBytes: 2_097_152, totalBytes: null })).toEqual({ level: "partial", coveragePct: null });
    expect(cutCoverage(80_000, 120_000)).toBe(66.6);
    expect(cutCoverage(80_000, 80_000)).toBe(100);
  });

  it("allows unknown coverage only for partial reads", () => {
    const base = { id: "r", sourceId: "s", pageHash: "h", readAt: NOW, how: "app" as const };
    expect(readRecordViolations({ ...base, level: "partial", coveragePct: null })).toEqual([]);
    expect(readRecordViolations({ ...base, level: "full", coveragePct: null }).map((v) => v.rule)).toEqual(["unknown-coverage-is-partial"]);
    expect(readRecordViolations({ ...base, level: "full", coveragePct: 80 }).map((v) => v.rule)).toEqual(["full-means-100"]);
  });

  it("reads a page once, with no 80,000-character cut, and stores its text by sha-256", async () => {
    const pages = new MemoryPageStore();
    const long = `<p>${"word ".repeat(30_000)}</p><p>The last sentence is still here at the end.</p>`;
    const read = createPageReader(async (url) => ({ finalUrl: url, status: 200, contentType: "text/html", body: long, truncated: false, receivedBytes: long.length, totalBytes: long.length }), pages);
    const r = await read("https://example.com/long");
    expect(r.level).toBe("full");
    expect(r.text.length).toBeGreaterThan(150_000);
    expect(r.text.endsWith("The last sentence is still here at the end.")).toBe(true);
    expect(r.pageHash).toBe(await sha256Hex(r.text));
    expect(await pages.get(r.pageHash)).toBe(r.text);

    const cut = createPageReader(async (url) => ({ finalUrl: url, status: 200, contentType: "text/html", body: PAGE, truncated: true, receivedBytes: 1000, totalBytes: 4000 }), pages);
    const p = await cut("https://example.com/cut");
    expect([p.level, p.coveragePct, p.note]).toEqual(["partial", 25, "The transport stopped at 1000 of 4000 bytes."]);
    await expect(createPageReader(async (url) => ({ finalUrl: url, status: 404, contentType: "text/html", body: "", truncated: false }), pages)("https://example.com/x")).rejects.toThrow("HTTP 404");
  });
});

describe("read and verify steps in the workbench", () => {
  async function setup(truncated = false) {
    const pages = new MemoryPageStore();
    const readPage = createPageReader(async (url) => ({ finalUrl: url, status: 200, contentType: "text/html; charset=utf-8", body: PAGE, truncated, receivedBytes: 1000, totalBytes: truncated ? 3000 : 1000 }), pages);
    const reg = createDefaultRegistry({ readPage });
    const services: Services = { readPage, pages, now: () => NOW };
    let c: Case = addEntry(emptyCase("verify", NOW, reg), "https://example.com/ace-lightning", NOW);
    const run = async (transformId: string, input: { kind: "source" | "claim" | "case"; id: string }) => {
      c = proposeStep(reg, c, transformId, [input], NOW);
      const id = c.steps.at(-1)!.id;
      c = approveStep(c, id, 1);
      c = await runStep(reg, c, id, services);
      return c.steps.at(-1)!;
    };
    return { reg, pages, get c() { return c; }, set c(v) { c = v; }, run };
  }

  it("a pasted URL becomes an unread source; read-page records a full read at $0", async () => {
    const t = await setup();
    expect(t.c.sources).toHaveLength(1);
    expect(t.c.sources[0]).toMatchObject({ url: "https://example.com/ace-lightning", publisher: "example.com", authority: "unknown" });
    const step = await t.run("read-page", { kind: "source", id: t.c.sources[0]!.id });
    expect(step).toMatchObject({ status: "done", actualUsd: 0, actualBasis: "Fetch and text extraction in code, 0 tokens" });
    expect(t.c.reads[0]).toMatchObject({ level: "full", coveragePct: 100, how: "app" });
    expect(t.c.reads[0]!.pageHash).toMatch(/^[0-9a-f]{64}$/);
    expect(validateCase(t.c)).toEqual([]);
  });

  it("verifies a real quote, rejects a fabricated one, and a rejected quote cannot carry a verdict", async () => {
    const t = await setup();
    const sourceId = t.c.sources[0]!.id;
    await t.run("read-page", { kind: "source", id: sourceId });
    t.c = addQuote(t.c, sourceId, "can project blasts of lightning from the wrist cannons he wears.", NOW);
    t.c = addQuote(t.c, sourceId, "can project blasts of fire from the wrist cannons he wears.", NOW);
    const [real, fake] = t.c.quotes;
    expect([real!.verified, fake!.verified]).toEqual(["unchecked", "unchecked"]);
    const step = await t.run("verify-quote", { kind: "source", id: sourceId });
    expect(step.status).toBe("done");
    expect(step.log).toContain("Checked 2: 1 found, 1 not found.");
    const byId = new Map(t.c.quotes.map((q) => [q.id, q]));
    expect(byId.get(real!.id)!.verified).toBe("verified");
    expect(byId.get(real!.id)!.offset).toBeGreaterThan(0);
    expect(byId.get(fake!.id)!.verified).toBe("not_found");

    expect(() => makeClaim(t.c, { id: "c_fake", text: "Ace shoots fire", verdict: "TRUE", quoteIds: [fake!.id] })).toThrow(EvidenceError);
    const ok = makeClaim(t.c, { id: "c_real", text: "Ace projects lightning", verdict: "TRUE", quoteIds: [real!.id] });
    expect(displayVerdict(t.c, ok)).toBe("TRUE");
  });

  it("a page cut by the transport is read as partial with its share", async () => {
    const t = await setup(true);
    await t.run("read-page", { kind: "case", id: t.c.id });
    expect(t.c.reads[0]).toMatchObject({ level: "partial", coveragePct: 33.3 });
    expect(validateCase(t.c)).toEqual([]);
  });

  it("leaves sample quotes unchecked, since the app never stored their pages", async () => {
    const reg = createDefaultRegistry();
    const { sampleCases } = await import("../../niches/fixtures");
    let c = sampleCases().find((x) => x.id === "sample-verify")!;
    c = proposeStep(reg, c, "verify-quote", [{ kind: "case", id: c.id }], NOW);
    const id = c.steps.at(-1)!.id;
    c = await runStep(reg, approveStep(c, id, 1), id, { pages: new MemoryPageStore(), now: () => NOW });
    expect(c.quotes.every((q) => q.verified === "unchecked")).toBe(true);
    expect(c.steps.at(-1)!.log.some((l) => /stay unchecked/.test(l))).toBe(true);
  });

  it("a failed step without measured usage counts at its estimate, not at $0", async () => {
    const reg = createDefaultRegistry();
    let c = emptyCase("verify", NOW, reg);
    c = { ...c, taskSpec: { ...c.taskSpec, objective: "x" } };
    c = proposeStep(reg, c, "legacy-ask", [{ kind: "case", id: c.id }], NOW);
    const id = c.steps.at(-1)!.id;
    c = await runStep(reg, approveStep(c, id, 1), id, { legacyAsk: async () => { throw new Error("network"); }, now: () => NOW });
    expect(c.steps.at(-1)).toMatchObject({ status: "failed", actualUsd: 0.093 });
    c = proposeStep(reg, c, "legacy-ask", [{ kind: "case", id: c.id }], NOW);
    const id2 = c.steps.at(-1)!.id;
    c = await runStep(reg, approveStep(c, id2, 1), id2, { legacyAsk: async () => { throw Object.assign(new Error("cap"), { actualUsd: 0.5 }); }, now: () => NOW });
    expect(c.steps.at(-1)).toMatchObject({ status: "failed", actualUsd: 0.5, actualBasis: "Measured before the failure" });
  });
});

describe("old pipeline trace", () => {
  it("marks a page cut at 80,000 characters as partly read with its share, never as page read", async () => {
    const profile = { ...DEFAULT_APP_SETTINGS.profiles[0]!, id: "m2", kind: "openai-compatible" as const, streaming: false, supportsJsonMode: true, apiMode: "chat_completions" as const };
    let n = 0;
    const mainAdapter: ModelAdapter = {
      profile,
      complete: async () => {
        n++;
        const text = n === 1
          ? JSON.stringify({ tasks: [{ id: "T1", objective: "o", constraints: [], dependencies: [], specialistContributions: [], specialistDecisionBasis: "Baseline is sufficient.", evidenceNeeds: [{ id: "E1", question: "q", constraints: [] }] }], evaluations: [], nextStep: { action: "READ", taskId: "T1", evidenceNeedId: "E1", url: "https://long.example/page", reason: "read" } })
          : JSON.stringify({ evaluations: [], nextStep: { action: "RESPOND", answer: "Done [long](https://long.example/page).", sourceIds: ["E1:S1"], currentCheckSourceIds: [], complete: false } });
        return { text, model: "m2" };
      },
      stream: async (req) => mainAdapter.complete(req),
      testConnection: async () => ({ ok: true, detail: "ok" }),
    };
    const body = Array.from({ length: 1500 }, (_, i) => `Line ${i} ${"x".repeat(90)}.`).join("\n");
    const transport: AisTransport = {
      hasBraveKey: async () => true,
      braveSearch: async () => [],
      fetchPage: async (url) => ({ finalUrl: url, status: 200, contentType: "text/plain", body, truncated: false }),
    };
    const { trace } = await runCentralHubTurn({ userText: "q", history: [], mainAdapter, aisTransport: transport });
    const source = trace.ais.sources[0]!;
    expect(source.coveragePct).toBeGreaterThan(50);
    expect(source.coveragePct).toBeLessThan(100);
    const html = renderToStaticMarkup(createElement(CurrentTraceView, { trace: trace as CurrentTurnTrace }));
    expect(html).toContain(`Partly read, ${Math.floor(source.coveragePct!)}%`);
    expect(html).not.toContain("Page read");
  });
});

const trace = (): CurrentTurnTrace => ({
  turnId: "t", startedAt: NOW, elapsedMs: 1000, historyMessageCount: 0, historyPayloadBytes: 0, mainProfileName: "p", mainModel: "gpt-6.1-terra",
  authoringForm: null, fallbacks: [], warnings: [], blockers: [],
  totalUsage: { inputTokens: 50_000, outputTokens: 2_000, totalTokens: 52_000 },
  ais: {
    status: "EXECUTED", executor: "information_transport", reason: "", requestedSpans: [], semanticScope: "", queries: ["q"], cacheHits: 0, bypassCache: true,
    supportedFindings: [], conflicts: [], decisiveGaps: [],
    sources: [
      { id: "E1:S1", evidenceNeedId: "E1", index: 1, title: "a", url: "https://a.example/", readLevel: "extracted_page", coveragePct: 100, readAttemptId: "t:2", content: "Ace Lightning aired on CBBC from 2002. It has 39 episodes." },
      { id: "E1:S2", evidenceNeedId: "E1", index: 2, title: "b", url: "https://b.example/", readLevel: "search_snippet_only", snippet: "snippet" },
      { id: "E1:S3", evidenceNeedId: "E1", index: 3, title: "c", url: "https://c.example/", readLevel: "extracted_page", coveragePct: 40, readAttemptId: "t:3", content: "Disney Channel list. Mark Hollander." },
    ] as never,
  },
  tasks: [{
    id: "T1", objective: "o", constraints: [], dependencies: [], specialistContributions: [], status: "partial", unresolved: [],
    result: { text: "r", sourceIds: ["E1:S1", "E1:S9"], currentCheckSourceIds: [] },
    evidenceNeeds: [{ id: "E1", question: "q", constraints: [], status: "open", findings: [
      { text: "Ace Lightning aired on Disney Channel in 2002", sourceIds: ["E1:S1"], conditions: [], conflicts: [], gaps: [], support: "supported" },
      { text: "It was shown widely", sourceIds: ["E1:S2"], conditions: [], conflicts: [], gaps: [], support: "supported" },
      { text: "Its hero is Mark Hollander", sourceIds: ["E1:S3"], conditions: [], conflicts: [], gaps: [], support: "partial" },
    ] }],
  }] as never,
  informationAttempts: [
    { id: "t:1", turnId: "t", action: "SEARCH", target: "q", executor: "brave", state: "succeeded" },
    { id: "t:4", turnId: "t", action: "READ", target: "https://d.example/", executor: "fetch", state: "failed", error: "HTTP 500" },
  ],
});


describe("baseline measurement", () => {
  it("counts each of the four failures from the trace, with what it saw", () => {
    const flags = analyzeTrace("See https://a.example/ and https://made-up.example/page and https://b.example/.", trace());
    const kinds = flags.map((f) => f.kind).sort();
    expect(kinds).toEqual(["claimed_read", "claimed_read", "fabricated_source", "fabricated_source", "half_read", "mixed_or_invented"].sort());
    expect(flags.find((f) => f.kind === "mixed_or_invented")!.detail).toContain("Disney Channel not in its cited source; Disney Channel found in another source");
    expect(flags.find((f) => f.kind === "half_read")!.detail).toContain("40%");
  });

  it("summarises cost, reads and expected words, and writes a report", async () => {
    const c = BASELINE_CASES.find((x) => x.id === "movie-lightning")!;
    const r = summarizeTurn(c, "Probably Ace Lightning.", trace(), 12_345);
    expect(r.modelUsd).toBeCloseTo(0.06);
    expect(r.totalUsd).toBeCloseTo(0.065);
    expect(r.reads).toEqual({ full: 1, partial: 1, snippetOnly: 1, failed: 1 });
    expect(r.expectFound).toBe(true);

    let t = 0;
    const results = await runBaseline(BASELINE_CASES.slice(0, 2), async (q) => {
      if (q.includes("Brave")) throw Object.assign(new Error("Stopped at the $1.00 cap after $1.020."), { actualUsd: 1.02, stoppedAtCap: true });
      return { answer: "Ace Lightning", trace: trace() };
    }, { signal: new AbortController().signal, now: () => (t += 1000) });
    expect(results.map((x) => x.caseId)).toEqual(["movie-lightning", "verify-brave-price"]);
    expect(results[1]).toMatchObject({ totalUsd: 1.02, stoppedAtCap: true, error: "Stopped at the $1.00 cap after $1.020." });
    const md = reportMarkdown({ id: "r", startedAt: NOW, appVersion: "0.2.0", capUsd: 1, results });
    expect(md).toContain("| movie-lightning | 1.0 | 0.065 | 50000 / 2000 | 1 / 1 / 1 / 1 | 1 | 1 | 1 | 1 | yes |");
    expect(md).toContain("F4: Half-read page used as support");
    expect(md).toContain("total $1.085");
  });

  it("has ten fixed cases with unique ids", () => {
    expect(BASELINE_CASES).toHaveLength(10);
    expect(new Set(BASELINE_CASES.map((c) => c.id)).size).toBe(10);
  });
});

describe("0.2.1: fixes from the first real baseline", () => {
  it("prices gpt-6.1-sol and dated model names, and knows no price for a CLI alias", () => {
    expect(modelCostUsd("gpt-6.1-sol", 1_000_000, 100_000)).toBeCloseTo(3);
    expect(modelCostUsd("gpt-6.1-terra-2026-10-01", 1_000_000, 0)).toBeCloseTo(1);
    expect(modelCostUsd("gpt-6.2-sol", 1_000_000, 0, 1_000_000)).toBeCloseTo(0.1);
    expect(modelCostUsd("sonnet", 1000, 1000)).toBeNull();
  });

  it("does not flag Vietnamese capitalised words, negative findings, or URLs with parentheses", () => {
    // The three F2 flags and the F3 flag of the 2027-01-02 run, all false positives.
    expect(checkableTokens("Trang Humming Recognition của ACRCloud cho biết cơ sở dữ liệu ngân nga có hơn 1 triệu bài, gồm bài hát tiếng Anh, Trung, Nhật, Pháp, Tây Ban Nha và Bồ Đào Nha.")).toEqual(["1", "Humming Recognition", "ACRCloud"]);
    expect(checkableTokens("Nội dung trích xuất của trang không có mục nào tên Ace Lightning, kể cả trong các bảng Acquired programming")).toEqual([]);
    expect(checkableTokens("Trang Open Food Facts của Nutella liệt kê thành phần")).toEqual(["Open Food Facts", "Nutella"]);
    // Second baseline (0.2.1): a finding that says a name was not found is not a mixed fact.
    expect(checkableTokens("Không tìm thấy Ace Lightning trong danh sách chương trình của Disney Channel")).toEqual([]);
    expect(checkableTokens("Ace Lightning aired on Disney Channel in 2002")).toEqual(["2002", "Ace Lightning", "Disney Channel"]);
    const t = trace();
    (t.ais.sources as unknown as Array<{ url: string }>)[0]!.url = "https://en.wikipedia.org/wiki/Numb_(Linkin_Park_song)";
    const flags = analyzeTrace("Nguồn đã đọc: [Numb (Linkin Park song) - Wikipedia](https://en.wikipedia.org/wiki/Numb_(Linkin_Park_song)).", t);
    expect(flags.filter((f) => f.kind === "fabricated_source").map((f) => f.detail)).toEqual(["Cited source id E1:S9 is not in the trace."]);
  });

  it("picks a priced API profile for the baseline, never a CLI main profile", () => {
    const profiles = [
      { id: "openai-default", name: "OpenAI-compatible", kind: "openai-compatible", model: "gpt-6.2-sol", isMain: false, priced: true },
      { id: "ollama-local", name: "Ollama", kind: "openai-compatible", model: "qwen2.5:14b", isMain: false, priced: false },
      { id: "claude-cli", name: "Claude CLI (Subscription)", kind: "cli-claude", model: "sonnet", isMain: true, priced: false },
    ];
    expect(pickDefaultProfile(profiles)).toBe("openai-default");
    expect(pickDefaultProfile([{ ...profiles[0]!, model: "gpt-6.1-terra", id: "terra" }, profiles[0]!])).toBe("terra");
    expect(pickDefaultProfile([profiles[2]!])).toBeUndefined();
  });

  it("names the model and profile in the report", () => {
    const c = BASELINE_CASES[0]!;
    const md = reportMarkdown({ id: "r", startedAt: NOW, appVersion: "0.2.1", capUsd: 1, profileName: "OpenAI · gpt-6.1-terra", results: [summarizeTurn(c, "x", trace(), 1000)] });
    expect(md).toContain("Model: gpt-6.1-terra (profile OpenAI · gpt-6.1-terra)");
  });
});
