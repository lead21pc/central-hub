import { describe, expect, it } from "vitest";
import { createDefaultRegistry } from "../defaultRegistry";
import { displayVerdict, EvidenceError, independentOrigins, makeClaim, validateCase } from "../evidence";
import type { Transform } from "../registry";
import { SLOTS } from "../slots";
import { approveStep, committedUsd, proposeStep, runStep, skipStep, startNewTurn } from "../steps/engine";
import { JsonLocalCaseStore, type KeyValue } from "../store/caseStore";
import type { Case } from "../types";
import { sampleCases } from "../../niches/fixtures";
import { answerQuestion, emptyCase, rejectCandidate } from "../../ui/workbench/Workbench";

const NOW = "2027-01-02T08:00:00.000Z";

function priced(id: string, usd: number, unknown = false): Transform {
  return {
    id, label: id, description: "", appliesTo: ["case"], niches: "all", milestone: "M1",
    estimate: () => ({ usd, basis: "test", ...(unknown ? { unknown: true } : {}) }),
    run: async () => ({ add: {}, actualUsd: usd, log: [] }),
  };
}

function caseWith(reg = createDefaultRegistry()) {
  return { reg, c: emptyCase("verify", NOW, reg) };
}

describe("cost cap", () => {
  it("blocks a step that would take the turn over $1", async () => {
    const { reg } = caseWith();
    reg.registerTransform(priced("t60", 0.6)).registerTransform(priced("t50", 0.5));
    let c = emptyCase("verify", NOW, reg);
    c = proposeStep(reg, c, "t60", [{ kind: "case", id: c.id }], NOW);
    c = approveStep(c, c.steps[0].id);
    expect(c.steps[0].status).toBe("approved");
    c = await runStep(reg, c, c.steps[0].id, {});
    expect(c.steps[0].status).toBe("done");
    expect(committedUsd(c)).toBeCloseTo(0.6);
    c = proposeStep(reg, c, "t50", [{ kind: "case", id: c.id }], NOW);
    c = approveStep(c, c.steps[1].id);
    expect(c.steps[1].status).toBe("blocked_by_cap");
    expect(c.steps[1].log.at(-1)).toMatch(/over the \$1\.00 cap/);
    // A new turn restarts the meter; the same step can then be approved.
    c = startNewTurn(c, NOW);
    c = { ...c, steps: c.steps.map((s, i) => (i === 1 ? { ...s, turn: c.turn } : s)) };
    expect(approveStep(c, c.steps[1].id).steps[1].status).toBe("approved");
  });

  it("never approves a step whose price is unknown", () => {
    const { reg } = caseWith();
    reg.registerTransform(priced("mystery", 0, true));
    let c = emptyCase("verify", NOW, reg);
    c = proposeStep(reg, c, "mystery", [{ kind: "case", id: c.id }], NOW);
    expect(approveStep(c, c.steps[0].id).steps[0].status).toBe("blocked_by_cap");
  });

  it("marks transforms that are not plugged in and never runs them", async () => {
    const { reg, c: c0 } = caseWith();
    const c = proposeStep(reg, c0, "reverse-image", [{ kind: "case", id: c0.id }], NOW);
    expect(c.steps[0]).toMatchObject({ status: "not_plugged", pluggedIn: "M6" });
    expect(approveStep(c, c.steps[0].id)).toBe(c);
    expect(await runStep(reg, c, c.steps[0].id, {})).toBe(c);
    expect(skipStep(c, c.steps[0].id).steps[0].status).toBe("not_plugged");
  });
});

describe("evidence rules", () => {
  const base = (): Case => {
    const c = emptyCase("verify", NOW, createDefaultRegistry());
    c.sources = [{ id: "s1", url: "https://example.org/a", title: "A", publisher: "A", originGroup: "example.org", authority: "primary" },
      { id: "s2", url: "https://mirror.example.net/a", title: "A copy", publisher: "Mirror", originGroup: "example.org", authority: "secondary" }];
    c.reads = [
      { id: "r_full", sourceId: "s1", level: "full", coveragePct: 100, pageHash: "h", readAt: NOW, how: "app" },
      { id: "r_snip", sourceId: "s1", level: "snippet", coveragePct: 0, pageHash: "", readAt: NOW, how: "app" },
      { id: "r_copy", sourceId: "s2", level: "full", coveragePct: 100, pageHash: "h2", readAt: NOW, how: "app" },
    ];
    c.quotes = [
      { id: "q_full", readRecordId: "r_full", text: "exact words", verified: "verified" },
      { id: "q_snip", readRecordId: "r_snip", text: "snippet words", verified: "unchecked" },
      { id: "q_copy", readRecordId: "r_copy", text: "exact words", verified: "verified" },
    ];
    return c;
  };

  it("refuses TRUE or FALSE without a quote", () => {
    expect(() => makeClaim(base(), { id: "c", text: "x", verdict: "TRUE", quoteIds: [] })).toThrow(EvidenceError);
    expect(() => makeClaim(base(), { id: "c", text: "x", verdict: "FALSE", quoteIds: [] })).toThrow(EvidenceError);
    expect(makeClaim(base(), { id: "c", text: "x", verdict: "INSUFFICIENT", quoteIds: [] }).verdict).toBe("INSUFFICIENT");
  });

  it("does not let a search snippet support a verdict", () => {
    expect(() => makeClaim(base(), { id: "c", text: "x", verdict: "TRUE", quoteIds: ["q_snip"] })).toThrow(/page that was read/);
    expect(makeClaim(base(), { id: "c", text: "x", verdict: "TRUE", quoteIds: ["q_full"] }).verdict).toBe("TRUE");
  });

  it("shows stored data that breaks the rules as INSUFFICIENT", () => {
    const c = base();
    const bad = { id: "c", text: "x", verdict: "TRUE" as const, quoteIds: ["q_snip"] };
    c.claims = [bad];
    expect(displayVerdict(c, bad)).toBe("INSUFFICIENT");
    expect(validateCase(c).map((v) => v.rule)).toContain("verdict-needs-quote");
  });

  it("counts same-origin copies as one source", () => {
    expect(independentOrigins(base(), ["q_full", "q_copy"])).toBe(1);
  });

  it("rejects a full read below 100% and a partial read at 100%", () => {
    const c = base();
    c.reads.push({ id: "bad1", sourceId: "s1", level: "full", coveragePct: 60, pageHash: "", readAt: NOW, how: "app" });
    c.reads.push({ id: "bad2", sourceId: "s1", level: "partial", coveragePct: 100, pageHash: "", readAt: NOW, how: "app" });
    const rules = validateCase(c).map((v) => v.rule);
    expect(rules).toContain("full-means-100");
    expect(rules).toContain("partial-below-100");
  });

  it("never compares a context clue with the work", () => {
    const c = base();
    c.clues = [{ id: "ctx", text: "Seen on TV", role: "context", certainty: "fuzzy", modality: "text" }];
    c.matches = [{ candidateId: "k", clueId: "ctx", state: "match", quoteIds: ["q_full"] }];
    expect(validateCase(c).map((v) => v.rule)).toContain("context-not-compared");
  });
});

describe("sample cases", () => {
  it("break no rule", () => {
    for (const c of sampleCases()) expect(validateCase(c), c.id).toEqual([]);
  });
  it("cover all six niches", () => {
    expect(new Set(sampleCases().map((c) => c.niche))).toEqual(new Set(["verify", "research", "shopping", "food", "movie", "music"]));
  });
});

describe("legacy ask step", () => {
  it("stores the answer as an unchecked note with its real cost", async () => {
    const reg = createDefaultRegistry();
    let c = emptyCase("research", NOW, reg);
    c = { ...c, taskSpec: { ...c.taskSpec, objective: "Câu hỏi thử" } };
    c = proposeStep(reg, c, "legacy-ask", [{ kind: "case", id: c.id }], NOW);
    c = approveStep(c, c.steps[0].id);
    let asked = "";
    c = await runStep(reg, c, c.steps[0].id, {
      now: () => NOW,
      legacyAsk: async (q) => { asked = q; return { answer: "Trả lời", model: "gpt-6.1-terra", usage: { inputTokens: 10_000, outputTokens: 1_000, totalTokens: 11_000 } }; },
    });
    expect(asked).toBe("Câu hỏi thử");
    expect(c.steps[0].status).toBe("done");
    expect(c.steps[0].actualUsd).toBeCloseTo(0.015);
    expect(c.notes[0]).toMatchObject({ text: "Trả lời" });
    expect(c.notes[0].label).toMatch(/chưa kiểm/);
    expect(c.claims).toEqual([]);
  });

  it("fails with a clear message when the pipeline is not available", async () => {
    const reg = createDefaultRegistry();
    let c = emptyCase("research", NOW, reg);
    c = approveStep(proposeStep(reg, c, "legacy-ask", [{ kind: "case", id: c.id }], NOW), `step_1_${Date.parse(NOW).toString(36)}`);
    c = await runStep(reg, c, c.steps[0].id, {});
    expect(c.steps[0].status).toBe("failed");
    expect(c.steps[0].log.at(-1)).toMatch(/not available/);
  });
});

describe("slots", () => {
  it("lists 16 slots; outside the desktop app Brave, page reading and SQLite stay empty", () => {
    const reg = createDefaultRegistry();
    expect(SLOTS).toHaveLength(16);
    const plugged = SLOTS.filter((s) => s.probe(reg) === "plugged").map((s) => s.id);
    expect(plugged).toEqual(["legacy-ask", "real-cost", "verify-quote", "ais-loop", "counter", "at", "package-rules"]);
  });
});

describe("case edits", () => {
  it("turns an answer into a new clue and leaves existing clues untouched", () => {
    const movie = sampleCases().find((c) => c.niche === "movie")!;
    const before = movie.clues.map((k) => k.text);
    const after = answerQuestion(movie, "Q1", "series", NOW);
    expect(after.clues.slice(0, before.length).map((k) => k.text)).toEqual(before);
    expect(after.clues.at(-1)).toMatchObject({ text: "Là phim bộ nhiều tập", fromQuestionId: "Q1" });
    expect(answerQuestion(after, "Q1", "film", NOW)).toBe(after);
  });
  it("keeps a rejected candidate with its reason", () => {
    const movie = sampleCases().find((c) => c.niche === "movie")!;
    const after = rejectCandidate(movie, "K2", NOW);
    expect(after.candidates).toHaveLength(movie.candidates.length);
    expect(after.candidates.find((k) => k.id === "K2")).toMatchObject({ status: "REJECTED_BY_USER" });
    expect(validateCase(after)).toEqual([]);
  });
});

describe("case store", () => {
  it("never writes sample cases", async () => {
    const mem = new Map<string, string>();
    const kv: KeyValue = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => void mem.set(k, v) };
    const store = new JsonLocalCaseStore(kv);
    await store.save(sampleCases()[0]);
    expect(await store.list()).toEqual([]);
    const mine = emptyCase("food", NOW, createDefaultRegistry());
    await store.save(mine);
    expect((await store.list()).map((c) => c.id)).toEqual([mine.id]);
  });
});
