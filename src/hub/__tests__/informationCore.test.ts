import { makeLegacyTrace } from "./fixtures/legacyTrace";
import { describe,expect,it,vi } from "vitest";
import { ExecutionError, UserCancelledError } from "../../adapters/types";
import { CodexCliAdapter } from "../../adapters/cliCodex";
import { ClaudeCliAdapter } from "../../adapters/cliClaude";
import type { CliTransport } from "../../adapters/cliShared";
import { TurnUsageCoverage } from "../usageCoverage";
import { assertLocalBudget, DEFAULT_LOCAL_BUDGET, EMPTY_LEDGER, upsertUsage } from "../usageLedger";
import { normalizeChatSessions, normalizeAppSettings } from "../persistence";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { ModelAdapter,ModelRequest } from "../../adapters/types";
import type { AisTransport } from "../../ais/types";
import { APPLICATION_CONTEXT,SPECIALISTS } from "../applicationContext";
import { INFORMATION_LIMITS,limitSourceContent,MAX_MODEL_SOURCE_CHARS,rateLimitDelayMs,runCentralHubTurn,type RunTurnInput } from "../orchestrator";
import { applyEvaluations,parseProposal,parseTasks,unreadUrls,validateResult,INITIAL_PROPOSAL_SCHEMA,RESEARCH_PROPOSAL_SCHEMA } from "../informationProtocol";
import { DEFAULT_APP_SETTINGS,createNewSession,exportSessionsToJson,parseAndMergeImportedSessions } from "../persistence";

const profile = DEFAULT_APP_SETTINGS.profiles[0];
const need = (id = "E1") => ({ id, question: `Question ${id}`, constraints: [] });
const task = (needs = [need()], specialists: string[] = []) => ({ id: "T1", objective: "Accepted objective", constraints: ["User condition"], dependencies: [], specialistContributions: specialists, specialistDecisionBasis: specialists.length ? "Needs scoped specialist evaluation." : "Baseline is sufficient.", evidenceNeeds: needs });
const result = (text = "Answer", sourceIds: string[] = []) => ({ text, sourceIds, currentCheckSourceIds: sourceIds });
const respond = (complete = true, answer = "Answer", sourceIds: string[] = []) => ({ action: "RESPOND", answer, sourceIds, currentCheckSourceIds: sourceIds, complete });
const search = (eid = "E1") => ({ action: "SEARCH", taskId: "T1", evidenceNeedId: eid, query: "A targeted query", reason: "Resolve material gap" });
const read = (eid = "E1") => ({ action: "READ", taskId: "T1", evidenceNeedId: eid, url: "https://example.com/", reason: "Inspect candidate source" });
const finding = (eid = "E1", support = "supported") => ({ text: "Observed fact", sourceIds: [`${eid}:S1`], conditions: ["Under these conditions"], conflicts: [], gaps: [], support });
const evNeed = (id = "E1", sufficient = true) => ({ ...need(id), sufficient, findings: [finding(id)] });
const evaluation = (needs: unknown[] = [], sufficient = true, r: unknown = result(), unresolved: string[] = []) => ({ taskId: "T1", evidenceNeeds: needs, sufficient, result: r, unresolved });
function model(responses: unknown[] | ((r: ModelRequest, n: number) => unknown)) {
  const requests: ModelRequest[] = [];
  const complete = vi.fn(async (r: ModelRequest) => {
    requests.push(r);
    const response = typeof responses === "function" ? responses(r, requests.length) : responses.shift();
    if (response instanceof Error) throw response;
    return { text: typeof response === "string" ? response : JSON.stringify(response), model: "fake", usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } };
  });
  const adapter: ModelAdapter = { profile, complete, stream: async (r) => complete(r), testConnection: async () => ({ ok: true, detail: "fake" }) };
  return { adapter, requests, complete };
}
function transport(overrides: Partial<AisTransport> = {}): AisTransport {
  return { hasBraveKey: vi.fn(async () => true), braveSearch: vi.fn(async () => [{ title: "Candidate", url: "https://example.com/", description: "Snippet" }]),
    fetchPage: vi.fn(async () => ({ finalUrl: "https://example.com/", status: 200, contentType: "text/plain", body: "Actual source content with an observed fact under specific conditions.", truncated: false })),
    ...overrides };
}
const input = (mainAdapter: ModelAdapter, extras: Partial<RunTurnInput> = {}): RunTurnInput => ({ mainAdapter, userText: "User request", history: [], ...extras });

describe("standalone information core", () => {
  it.each([undefined, "", "   ", 42])("rejects and repairs an invalid initial decision basis: %s", async (basis) => {
    const bad = { ...task([]), specialistDecisionBasis: basis };
    expect(() => parseTasks([bad])).toThrow(/nonempty string/);
    const m = model([
      { tasks: [bad], evaluations: [], nextStep: respond() },
      { tasks: [task([])], evaluations: [], nextStep: respond() },
    ]);
    const r = await runCentralHubTurn(input(m.adapter));
    expect(m.requests).toHaveLength(2);
    expect(m.requests[1].instructions).toContain("nonempty string");
    expect(r.trace.tasks?.[0].status).toBe("complete");
  });
  it.each([{ specialists: [] }, { specialists: ["Technical"] }])("accepts explicit initial selection $specialists without persisting its basis on Task", ({ specialists }) => {
    const parsed = parseTasks([task([], specialists)]);
    expect(parsed[0].specialistContributions).toEqual(specialists);
    expect(parsed[0]).not.toHaveProperty("specialistDecisionBasis");
    const shape = INITIAL_PROPOSAL_SCHEMA.properties.tasks.items;
    expect(shape.required).toContain("specialistDecisionBasis");
    expect(shape.properties.specialistDecisionBasis).toEqual({ type: "string", minLength: 1 });
  });
  it.each(["specialistContributions", "specialistDecisionBasis"])("rejects research mutation of %s and preserves accepted selection", async (field) => {
    const mutation = { [field]: field === "specialistContributions" ? ["Food"] : "Changed basis" };
    const m = model([
      { tasks: [task([], ["Technical"])], evaluations: [], nextStep: respond() },
      { evaluations: [{ ...evaluation(), ...mutation }], nextStep: respond() },
      { evaluations: [evaluation()], nextStep: respond() },
    ]);
    const r = await runCentralHubTurn(input(m.adapter));
    expect(m.requests).toHaveLength(3);
    expect(m.requests[2].instructions).toContain(`unexpected field ${field}`);
    expect(r.trace.tasks?.[0].specialistContributions).toEqual(["Technical"]);
    expect(() => parseProposal(JSON.stringify({ evaluations: [], nextStep: respond(), ...mutation }), false)).toThrow(/unexpected/);
    expect(() => parseProposal(JSON.stringify({ tasks: [task([], ["Food"])], evaluations: [], nextStep: respond() }), false)).toThrow(/unexpected/);
  });
  it.each(["SEARCH", "READ", "RESPOND"] as const)("applies every mixed specialist before dependent %s", async (action) => {
    const t = transport(); const delta = vi.fn();
    const nextStep = action === "SEARCH" ? search() : action === "READ" ? read() : respond();
    const m = model((request, n) => {
      if (n === 1) return { tasks: [task(action === "RESPOND" ? [] : [need()], ["Shopping", "Technical"])], evaluations: [], nextStep };
      expect(request.instructions).toContain(SPECIALISTS.Shopping.instruction);
      expect(request.instructions).toContain(SPECIALISTS.Technical.instruction);
      if (n === 2) {
        expect(t.braveSearch).not.toHaveBeenCalled(); expect(t.fetchPage).not.toHaveBeenCalled(); expect(delta).not.toHaveBeenCalled();
        return { evaluations: [], nextStep };
      }
      return { evaluations: [], nextStep: respond(false, "Evidence still unresolved") };
    });
    const r = await runCentralHubTurn(input(m.adapter, { aisTransport: t, onDelta: delta }));
    expect(m.requests).toHaveLength(action === "RESPOND" ? 2 : 3);
    expect(t.braveSearch).toHaveBeenCalledTimes(action === "SEARCH" ? 1 : 0);
    expect(t.fetchPage).toHaveBeenCalledTimes(action === "READ" ? 1 : 0);
    const raw = r.trace.informationAttempts?.[0].observation as { text: string };
    expect(JSON.parse(raw.text).tasks[0].specialistDecisionBasis).toBe("Needs scoped specialist evaluation.");
  });
  it("rejects evaluating another specialist task under the current task guidance", async () => {
    const m = model((request, n) => {
      if (n === 1) return { tasks: [task([], ["Technical"]), { ...task([], ["Food"]), id: "T2" }], evaluations: [], nextStep: respond() };
      if (n <= 3) {
        expect(request.instructions).toContain(SPECIALISTS.Technical.instruction);
        expect(request.instructions).not.toContain(SPECIALISTS.Food.instruction);
        if (n === 2) return { evaluations: [{ ...evaluation(), taskId: "T2" }], nextStep: respond() };
        expect(request.instructions).toContain("requires its own guidance");
        return { evaluations: [evaluation()], nextStep: respond() };
      }
      expect(request.instructions).toContain(SPECIALISTS.Food.instruction);
      expect(request.instructions).not.toContain(SPECIALISTS.Technical.instruction);
      return { evaluations: [{ ...evaluation(), taskId: "T2" }], nextStep: respond() };
    });
    const r = await runCentralHubTurn(input(m.adapter));
    expect(m.requests).toHaveLength(4);
    expect(r.trace.tasks?.map((t) => t.status)).toEqual(["complete", "complete"]);
  });
  it.each(["cli-codex", "cli-claude"] as const)("passes native schemas through %s and still repairs semantic rejection", async (kind) => {
    const schemas: unknown[] = [];
    const replies = [
      { tasks: [task()], evaluations: [], nextStep: search() },
      { evaluations: [{ ...evaluation([], false, null), objective: "Forbidden mutation" }], nextStep: respond(false) },
      { evaluations: [], nextStep: respond(false, "Evidence remains unresolved") },
    ];
    const cli: CliTransport = {
      checkTool: vi.fn(),
      codexTurn: async (req) => { schemas.push(req.outputSchema); return { text: JSON.stringify(replies.shift()) }; },
      runProcess: async (req, onLine) => {
        schemas.push(JSON.parse(req.args[req.args.indexOf("--json-schema") + 1]));
        onLine(JSON.stringify({ type: "result", structured_output: replies.shift() }));
        return { exitCode: 0, stderr: "" };
      },
    };
    const p = { ...profile, kind, supportsJsonMode: true };
    const adapter = kind === "cli-codex" ? new CodexCliAdapter(p, cli) : new ClaudeCliAdapter(p, cli);
    const r = await runCentralHubTurn(input(adapter, { aisTransport: transport() }));
    expect(schemas).toEqual([INITIAL_PROPOSAL_SCHEMA, RESEARCH_PROPOSAL_SCHEMA, RESEARCH_PROPOSAL_SCHEMA]);
    expect(r.trace.tasks?.[0].objective).toBe("Accepted objective");
    expect(r.trace.tasks?.[0].status).not.toBe("complete");
  });
  it("limits native actions to SEARCH, READ and RESPOND and locks object shapes", () => {
    for (const schema of [INITIAL_PROPOSAL_SCHEMA, RESEARCH_PROPOSAL_SCHEMA]) {
      expect(schema.additionalProperties).toBe(false);
      expect(schema.required).toEqual(Object.keys(schema.properties));
      expect(schema.properties.nextStep.anyOf.map((s) => s.properties.action.enum)).toEqual([["SEARCH"], ["READ"], ["RESPOND"]]);
    }
    expect(RESEARCH_PROPOSAL_SCHEMA.required).not.toContain("tasks");
  });
  it.each(["success", "cancel", "failure", "timeout"])("starts the epoch timer only at information dispatch and clears on %s", async (outcome) => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-07T00:00:00Z"));
      const activity = vi.fn(); const c = new AbortController();
      const m = model((_r, n) => {
        if (n === 1) { expect(activity).not.toHaveBeenCalled(); return { tasks: [task()], evaluations: [], nextStep: read() }; }
        if (outcome === "failure") throw new Error("terminal model failure");
        return { evaluations: [], nextStep: respond(false) };
      });
      const t = transport({ fetchPage: async () => {
        expect(activity.mock.calls).toEqual([[Date.now()]]);
        await vi.advanceTimersByTimeAsync(1200);
        if (outcome === "cancel") c.abort();
        if (outcome === "timeout") throw new UserCancelledError("execution_unknown");
        return { finalUrl: "https://example.com/", status: 200, contentType: "text/plain", body: "Observed fact", truncated: false };
      } });
      const pending = runCentralHubTurn(input(m.adapter, { aisTransport: t, signal: c.signal, onAisActivity: activity,
        aisSettings: { ...DEFAULT_APP_SETTINGS.ais!, timeBudgetSecs: outcome === "timeout" ? 1 : null } }));
      if (outcome === "cancel" || outcome === "failure") await expect(pending).rejects.toMatchObject({ partialTrace: { aisElapsedMs: 1200 } });
      else expect((await pending).trace.aisElapsedMs).toBe(1200);
      expect(activity.mock.calls).toEqual([[Date.parse("2026-12-07T00:00:00Z")], [null]]);
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });
  it("responds directly in one call without Project reads, hubDir, routing or irrelevant specialists", async () => {
    const m = model([{ tasks: [task([])], evaluations: [evaluation()], nextStep: respond() }]);
    const r = await runCentralHubTurn(input(m.adapter));
    expect(r.answer).toBe("Answer"); expect(m.requests).toHaveLength(1);
    expect(m.requests[0].instructions).toContain(APPLICATION_CONTEXT);
    expect(m.requests[0].instructions).not.toContain(SPECIALISTS.Technical.instruction);
    expect(r.trace).not.toHaveProperty("loadedFiles"); expect(r.trace.informationAttempts?.[0].state).toBe("succeeded");
    expect(r.trace.totalUsage?.totalTokens).toBe(15);
  });
  it("accepts a direct semantic result without a redundant task evaluation", async () => {
    const m = model([{ tasks: [task([])], evaluations: [], nextStep: respond() }]);
    const r = await runCentralHubTurn(input(m.adapter));
    expect(r.trace.tasks?.[0].status).toBe("complete"); expect(m.requests).toHaveLength(1);
  });
  it("runs one search/read cycle; keeps E2 open; attaches sources only to E1", async () => {
    const m = model([
      { tasks: [task([need(), need("E2")])], evaluations: [], nextStep: search() },
      { evaluations: [], nextStep: read() },
      { evaluations: [evaluation([evNeed()], false, result("Partial", ["E1:S1"]), ["E2 unresolved"])], nextStep: respond(false, "Partial; E2 remains unknown", ["E1:S1"]) },
    ]);
    const t = transport(); const r = await runCentralHubTurn(input(m.adapter, { aisTransport: t }));
    expect(t.braveSearch).toHaveBeenCalledTimes(1); expect(t.fetchPage).toHaveBeenCalledWith("https://example.com/", 12, expect.any(AbortSignal));
    expect(r.trace.tasks?.[0].evidenceNeeds.map((e) => e.status)).toEqual(["sufficient", "open"]);
    expect(r.trace.ais.sources).toMatchObject([{ id: "E1:S1", evidenceNeedId: "E1", readLevel: "extracted_page" }]);
    expect(r.trace.ais.actualReads).toHaveLength(1);
    expect(m.requests.every((r) => r.instructions.startsWith(APPLICATION_CONTEXT))).toBe(true);
  });
  it("applies newly selected specialist before a dependent search", async () => {
    const t = transport();
    const m = model((_r, n) => {
      if (n === 1) return { tasks: [task([need()], ["Technical"])], evaluations: [], nextStep: search() };
      expect(_r.instructions).toContain(SPECIALISTS.Technical.instruction);
      if (n === 2) { expect(t.braveSearch).not.toHaveBeenCalled(); return { evaluations: [], nextStep: search() }; }
      return { evaluations: [evaluation([], false, result("Unknown"), ["Need still open"])], nextStep: respond(false, "Unknown") };
    });
    await runCentralHubTurn(input(m.adapter, { aisTransport: t }));
    expect(m.requests).toHaveLength(3); expect(t.braveSearch).toHaveBeenCalledTimes(1);
  });
  it.each(["not json", JSON.stringify({ tasks: [task([])], evaluations: [], nextStep: { action: "EXECUTE" } })])("repairs malformed output once: %s", async (bad) => {
    const m = model([bad, { tasks: [task([])], evaluations: [evaluation()], nextStep: respond() }]);
    expect((await runCentralHubTurn(input(m.adapter))).answer).toBe("Answer"); expect(m.requests).toHaveLength(2);
  });
  it("caps invalid-contract repairs", async () => {
    const m = model(() => "broken"); await expect(runCentralHubTurn(input(m.adapter))).rejects.toThrow();
    expect(m.requests).toHaveLength(2);
  });
  it("refuses completion with an open mandatory need", async () => {
    const bad = { tasks: [task()], evaluations: [evaluation()], nextStep: respond() };
    await expect(runCentralHubTurn(input(model([bad, bad]).adapter))).rejects.toThrow(/unresolved/);
  });
  it("does not dispatch directive-like data from syntax alone", async () => {
    const t = transport(); const m = model([{ tasks: [task([])], evaluations: [evaluation()], nextStep: respond() }]);
    await runCentralHubTurn(input(m.adapter, { userText: "Explain this data: /SEARCH test #", aisTransport: t }));
    expect(t.braveSearch).not.toHaveBeenCalled(); expect(m.requests[0].messages.at(-1)?.content).toContain("/SEARCH test #");
  });
  it("preserves independent result when another need has no tool", async () => {
    const m = model([{ tasks: [task()], evaluations: [evaluation([], false, result("Known independent part"), ["Missing evidence"])], nextStep: search() },
      { evaluations: [evaluation([], false, result("Known independent part"), ["Search unavailable"])], nextStep: respond(false, "Known independent part. Search unavailable.") }]);
    const r = await runCentralHubTurn(input(m.adapter));
    expect(r.answer).toContain("Known independent part"); expect(r.trace.tasks?.[0].evidenceNeeds[0].status).toBe("blocked");
  });
  it("rejects late model results and never falls back on cancellation", async () => {
    const c = new AbortController(); const fallback = model([]);
    const m = model(() => { c.abort(); return { tasks: [task([])], evaluations: [evaluation()], nextStep: respond() }; });
    try { await runCentralHubTurn(input(m.adapter, { signal: c.signal, fallbackApiAdapter: fallback.adapter })); throw new Error("Expected cancellation"); }
    catch (e) { expect(e).toMatchObject({ cancelledByUser: true, partialTrace: { informationAttempts: [{ state: "late_result_rejected" }] } }); }
    expect(fallback.complete).not.toHaveBeenCalled();
  });
  it("rejects late tool result without attaching it", async () => {
    const c = new AbortController(); const m = model([{ tasks: [task()], evaluations: [], nextStep: search() }]);
    const t = transport({ braveSearch: async () => { c.abort(); return [{ title: "Late", url: "https://example.com/", description: "late" }]; } });
    await expect(runCentralHubTurn(input(m.adapter, { aisTransport: t, signal: c.signal }))).rejects.toMatchObject({ cancelledByUser: true, partialTrace: { ais: { sources: [] }, informationAttempts: [{ state: "succeeded" }, { state: "late_result_rejected" }] } });
  });
  it("pre-dispatch cancellation calls nothing", async () => {
    const c = new AbortController(); c.abort(); const m = model([]);
    await expect(runCentralHubTurn(input(m.adapter, { signal: c.signal }))).rejects.toMatchObject({ executionState: "not_executed" });
    expect(m.complete).not.toHaveBeenCalled();
  });
  it("bounds technical retries and accounts each attempt", async () => {
    const m = model(() => new Error("503 temporary"));
    await expect(runCentralHubTurn(input(m.adapter))).rejects.toThrow("503"); expect(m.requests).toHaveLength(3);
  });
  it("caps actions per need including technical retries", async () => {
    const m = model((_r, n) => n === 1 ? { tasks: [task()], evaluations: [], nextStep: search() }
      : n <= 7 ? { evaluations: [], nextStep: search() } : { evaluations: [], nextStep: respond(false, "Budget exhausted") });
    const t = transport(); const r = await runCentralHubTurn(input(m.adapter, { aisTransport: t }));
    expect(t.braveSearch).toHaveBeenCalledTimes(INFORMATION_LIMITS.needActions);
    expect(r.trace.tasks?.[0].evidenceNeeds[0].status).toBe("blocked");
  });
  it("retains full history and applies boundary; keeps original IDs through import/export", async () => {
    const s = createNewSession();
    for (let n = 0; n < 12; n++) s.messages.push({ id: `u${n}`, role: "user", content: `Fact ${n}`, createdAt: s.createdAt }, { id: `a${n}`, role: "assistant", content: `Ack ${n}`, createdAt: s.createdAt });
    s.historyContextMode = "boundary"; s.contextBoundaryAfterMessageId = "a7";
    const loaded = parseAndMergeImportedSessions([], exportSessionsToJson([s])).sessions[0];
    const history = loaded.messages.map(({ id, role, content }) => ({ id, role, content }));
    const direct = () => model([{ tasks: [task([])], evaluations: [evaluation()], nextStep: respond() }]);
    const a = direct(), b = direct();
    const full = await runCentralHubTurn(input(a.adapter, { history }));
    const bounded = await runCentralHubTurn(input(b.adapter, { history, historyContext: loaded }));
    expect(full.trace.historyMessageCount).toBe(24); expect(bounded.trace.historyMessageCount).toBe(8);
    expect(bounded.trace.historyMessageIds).toHaveLength(24); expect(loaded.messages).toEqual(s.messages);
    expect(b.requests[0].messages[0].content).toBe("Fact 8");
  });
});

describe("mechanical acceptance boundary", () => {
  it.each([
    () => parseTasks([{ ...task(), dependencies: ["T1"] }]),
    () => parseTasks([{ ...task(), specialistContributions: ["Unknown"] }]),
    () => parseTasks([task(), task()]),
    () => parseTasks([{ ...task(), dependencies: ["missing"] }]),
    () => parseProposal(JSON.stringify({ tasks: [task()], evaluations: [], nextStep: search("missing"), executionState: "succeeded" }), true),
  ])("rejects invalid IDs, cycles, specialist and execution state", (fn) => expect(fn).toThrow());
  it("accepted needs do not disappear when omitted; objective cannot mutate", () => {
    const tasks = parseTasks([task([need(), need("E2")])]);
    const updated = applyEvaluations(tasks, [evaluation([], false, null)], [], [], new Map());
    expect(updated[0].evidenceNeeds).toHaveLength(2); expect(tasks[0].objective).toBe(updated[0].objective);
    expect(() => applyEvaluations(tasks, [{ ...evaluation([], false, null), objective: "Changed" }], [], [], new Map())).toThrow(/unexpected/);
  });
  it("search does not establish read or support; current reference needs actual current action", () => {
    expect(() => validateResult(result("Claim", ["E1:S1"]), [{ id: "E1:S1", evidenceNeedId: "E1", index: 1, title: "hit", url: "https://example.com/", readLevel: "search_snippet_only" }], [])).toThrow(/not actually read/);
    expect(() => validateResult({ ...result(), currentCheckSourceIds: ["old:S1"] }, [], [])).toThrow();
  });
});

describe("cutover regressions", () => {
  it("keeps link/ID examples in code distinct from actual citations", () => {
    expect(validateResult(result("Example: `[A](https://example.com/)` and `E1:S1`"), [], []).sourceIds).toEqual([]);
  });
  it("can finish an independent direct task while researching another task", async () => {
    const first = task([]); const second = { ...task(), id: "T2" };
    const m = model([{ tasks: [first, second], evaluations: [], nextStep: { ...read(), taskId: "T2" } },
      { evaluations: [evaluation([], true, result("Independent answer")), { ...evaluation([evNeed()], true, result("Observed fact", ["E1:S1"])), taskId: "T2" }], nextStep: respond(true, "Independent answer; observed fact", ["E1:S1"]) }]);
    const r = await runCentralHubTurn(input(m.adapter, { aisTransport: transport() }));
    expect(r.trace.tasks?.map((t) => t.status)).toEqual(["complete", "complete"]);
  });
  it("does not fallback from a cancelled CLI model call", async () => {
    const primary = model(() => new UserCancelledError("execution_unknown"));
    Object.defineProperty(primary.adapter, "profile", { value: { ...profile, id: "cli", kind: "cli-codex" } });
    const fallback = model([]);
    await expect(runCentralHubTurn(input(primary.adapter, { fallbackApiAdapter: fallback.adapter }))).rejects.toMatchObject({ cancelledByUser: true });
    expect(fallback.complete).not.toHaveBeenCalled();
  });
  it("a read without a positive support assessment leaves the need open", async () => {
    const unsupported = { ...finding(), support: "unsupported", gaps: ["Source does not establish the conclusion"] };
    const m = model([{ tasks: [task()], evaluations: [], nextStep: read() },
      { evaluations: [evaluation([{ ...evNeed(), sufficient: false, findings: [unsupported] }], false, result("Insufficient", ["E1:S1"]), ["Unsupported conclusion"])], nextStep: respond(false, "The source does not establish that conclusion", ["E1:S1"]) }]);
    const r = await runCentralHubTurn(input(m.adapter, { aisTransport: transport() }));
    expect(r.trace.tasks?.[0].evidenceNeeds[0].status).toBe("open");
    expect(r.trace.ais.supportedFindings).toEqual([]); expect(r.trace.ais.actualReads).toHaveLength(1);
  });
  it("refines queries without changing the accepted objective or constraints", async () => {
    const refined = { ...search(), query: "More precise query" };
    const m = model([{ tasks: [task()], evaluations: [], nextStep: search() },
      { evaluations: [evaluation([{ ...need(), question: "Refined question", sufficient: false, findings: [] }], false, null)], nextStep: refined },
      { evaluations: [], nextStep: respond(false, "Evidence still missing") }]);
    const t = transport(); const r = await runCentralHubTurn(input(m.adapter, { aisTransport: t }));
    expect(t.braveSearch).toHaveBeenNthCalledWith(2, "More precise query", 5, "ais:brave", expect.any(AbortSignal));
    expect(r.trace.tasks?.[0]).toMatchObject({ objective: "Accepted objective", constraints: ["User condition"], evidenceNeeds: [{ question: "Refined question" }] });
  });
  it("sufficiency for E1 does not restart E1 while E2 fails independently", async () => {
    const m = model([{ tasks: [task([need(), need("E2")])], evaluations: [], nextStep: read() },
      { evaluations: [evaluation([evNeed()], false, result("Known E1", ["E1:S1"]))], nextStep: read("E2") },
      { evaluations: [evaluation([], false, result("Known E1", ["E1:S1"]), ["E2 source inaccessible"])], nextStep: respond(false, "Known E1; E2 unavailable", ["E1:S1"]) }]);
    let count = 0; const t = transport({ fetchPage: vi.fn(async () => {
      if (++count === 2) throw new Error("HTTP 403");
      return { finalUrl: "https://example.com/", status: 200, contentType: "text/plain", body: "Observed content", truncated: false };
    }) });
    const r = await runCentralHubTurn(input(m.adapter, { aisTransport: t }));
    expect(t.fetchPage).toHaveBeenCalledTimes(2);
    expect(r.trace.tasks?.[0].evidenceNeeds.map((e) => e.status)).toEqual(["sufficient", "open"]);
    expect(r.trace.ais.actualReads).toHaveLength(1);
    expect(r.trace.informationAttempts?.filter((a) => a.action === "READ").map((a) => a.evidenceNeedId)).toEqual(["E1", "E2"]);
  });
  it("rejects reopening a sufficient need to dispatch it again", async () => {
    const m = model([{ tasks: [task([need(), need("E2")])], evaluations: [], nextStep: read() },
      { evaluations: [evaluation([evNeed()], false, result("Known E1", ["E1:S1"]))], nextStep: read("E2") },
      { evaluations: [evaluation([{ ...evNeed(), sufficient: false }], false, null)], nextStep: search() },
      { evaluations: [], nextStep: respond(false, "E1 retained; E2 open", ["E1:S1"]) }]);
    let count = 0; const t = transport({ fetchPage: vi.fn(async () => { if (++count === 2) throw new Error("HTTP 403"); return { finalUrl: "https://example.com/", status: 200, contentType: "text/plain", body: "Observed source", truncated: false }; }) });
    const r = await runCentralHubTurn(input(m.adapter, { aisTransport: t }));
    expect(t.braveSearch).not.toHaveBeenCalled(); expect(r.trace.tasks?.[0].evidenceNeeds[0].status).toBe("sufficient");
  });
  it("preserves independent task result after a later model failure", async () => {
    const m = model([{ tasks: [task()], evaluations: [evaluation([], false, result("Accepted independent result"))], nextStep: search() }, new Error("terminal failure")]);
    const r = await runCentralHubTurn(input(m.adapter, { aisTransport: transport() }));
    expect(r.answer).toContain("Accepted independent result"); expect(r.answer).toContain("terminal failure");
    expect(r.trace.ais.sources).toHaveLength(1); expect(r.trace.tasks?.[0].status).toBe("partial");
  });
  it("handles tool configuration failure as a scoped blocker", async () => {
    const m = model([{ tasks: [task()], evaluations: [], nextStep: search() }, { evaluations: [], nextStep: respond(false, "Search unavailable") }]);
    const r = await runCentralHubTurn(input(m.adapter, { aisTransport: transport({ hasBraveKey: async () => { throw new Error("keyring unavailable"); } }) }));
    expect(r.trace.tasks?.[0].evidenceNeeds[0].status).toBe("blocked"); expect(r.trace.blockers.join()).toContain("keyring unavailable");
  });
  it("repairs a model attempt to restart a blocked need without dispatching again", async () => {
    const m = model([{ tasks: [task()], evaluations: [], nextStep: search() }, { evaluations: [], nextStep: search() }, { evaluations: [], nextStep: respond(false, "Search unavailable") }]);
    const t = transport({ hasBraveKey: async () => false });
    const r = await runCentralHubTurn(input(m.adapter, { aisTransport: t }));
    expect(m.requests).toHaveLength(3); expect(t.braveSearch).not.toHaveBeenCalled();
    expect(r.answer).toBe("Search unavailable");
  });
  it("does not accept stale refresh references or invented execution observations", () => {
    const source = { id: "E1:S1", evidenceNeedId: "E1", index: 1, title: "old", url: "https://example.com/", readLevel: "extracted_page" as const, readAttemptId: "old-read" };
    expect(() => validateResult(result("fresh", ["E1:S1"]), [source], [])).toThrow(/not actually read/);
    expect(() => applyEvaluations(parseTasks([task()]), [{ ...evaluation([], false, null), executionRecords: [{ state: "succeeded" }] }], [], [], new Map())).toThrow(/unexpected/);
  });
  it("rejects cross-need sources, changing need constraints, bad citation URLs and cycles", () => {
    const tasks = parseTasks([task([need(), need("E2")])]);
    const source = { id: "E1:S1", evidenceNeedId: "E1", index: 1, title: "read", url: "https://example.com/", readLevel: "extracted_page" as const, readAttemptId: "r1" };
    const attempts = [{ id: "r1", turnId: "current", evidenceNeedId: "E1", action: "READ" as const, target: source.url, executor: "http", state: "succeeded" as const }];
    const wrong = { ...evNeed("E2"), findings: [finding()] };
    expect(() => applyEvaluations(tasks, [evaluation([wrong], false, null)], [source], attempts, new Map())).toThrow(/other need/);
    expect(() => applyEvaluations(tasks, [evaluation([{ ...evNeed(), constraints: ["new"] }], false, null)], [source], attempts, new Map())).toThrow(/locked/);
    expect(() => validateResult(result("[citation](https://invented.example/)", ["E1:S1"]), [source], attempts)).toThrow(/citation/);
    expect(() => parseTasks([{ ...task([]), dependencies: ["T2"] }, { ...task([]), id: "T2", dependencies: ["T1"] }])).toThrow(/cycle/);
  });
  it("rolls back all semantic changes from an invalid proposal before repair", async () => {
    const m = model([{ tasks: [task()], evaluations: [], nextStep: search() },
      { evaluations: [evaluation([{ ...need("E2"), sufficient: false, findings: [] }], false, null)], nextStep: { ...read(), evidenceNeedId: "missing" } },
      { evaluations: [], nextStep: respond(false, "Still only E1") }]);
    const r = await runCentralHubTurn(input(m.adapter, { aisTransport: transport() }));
    expect(r.trace.tasks?.[0].evidenceNeeds.map((e) => e.id)).toEqual(["E1"]);
    expect(r.trace.totalUsage?.totalTokens).toBe(45);
  });
  it("enforces turn budget across independent needs", async () => {
    const needs = [need(), need("E2"), need("E3")];
    const m = model((_r, n) => {
      const nextStep = n <= 6 ? search() : n <= 12 ? search("E2") : search("E3");
      if (n === 1) return { tasks: [task(needs)], evaluations: [], nextStep };
      if (n <= 13) return { evaluations: [], nextStep };
      return { evaluations: [], nextStep: respond(false, "Turn budget exhausted") };
    });
    const t = transport(); const r = await runCentralHubTurn(input(m.adapter, { aisTransport: t }));
    expect(t.braveSearch).toHaveBeenCalledTimes(12);
    expect(r.trace.tasks?.[0].evidenceNeeds[2].status).toBe("blocked");
  });
  it("counts technical retries in external action limits and stops at two retries", async () => {
    const m = model([{ tasks: [task()], evaluations: [], nextStep: search() }, { evaluations: [], nextStep: respond(false, "Transport failed") }]);
    const t = transport({ braveSearch: vi.fn(async () => { throw new Error("503 temporary"); }) });
    const r = await runCentralHubTurn(input(m.adapter, { aisTransport: t }));
    expect(t.braveSearch).toHaveBeenCalledTimes(3); expect(r.trace.informationAttempts?.filter((a) => a.action === "SEARCH")).toHaveLength(3);
  });
  it("preserves optional information timeout without cancelling final response", async () => {
    vi.useFakeTimers();
    try {
      const m = model([{ tasks: [task()], evaluations: [], nextStep: read() }, { evaluations: [], nextStep: respond(false, "Time budget reached") }]);
      const t = transport({ fetchPage: async (_u, _t, signal) => { await vi.advanceTimersByTimeAsync(1001); expect(signal?.aborted).toBe(true); throw new UserCancelledError("execution_unknown"); } });
      const r = await runCentralHubTurn(input(m.adapter, { aisTransport: t, aisSettings: { ...DEFAULT_APP_SETTINGS.ais!, timeBudgetSecs: 1 } }));
      expect(r.answer).toBe("Time budget reached"); expect(r.trace.tasks?.[0].evidenceNeeds[0].status).toBe("blocked");
      expect(m.requests[1].signal?.aborted).not.toBe(true); expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });
  it("budget guard rejects before model dispatch and keeps execution truth", async () => {
    const m = model([]);
    const beforeDispatch = () => { throw new ExecutionError("not_executed", "Local budget exhausted"); };
    await expect(runCentralHubTurn(input(m.adapter, { beforeDispatch }))).rejects.toMatchObject({ executionState: "not_executed", partialTrace: { informationAttempts: [{ state: "requested" }] } });
    expect(m.complete).not.toHaveBeenCalled();
  });
  it("uses accumulated model receipts for budget enforcement between calls", async () => {
    const m = model([{ tasks: [task()], evaluations: [], nextStep: search() }]);
    const limited = { ...profile, localBudget: { ...DEFAULT_LOCAL_BUDGET, enabled: true, tokenBudget: 15, hardBlockEnabled: true, blockRemainingPercent: 0 } };
    Object.defineProperty(m.adapter, "profile", { value: limited });
    const r = runCentralHubTurn(input(m.adapter, { aisTransport: transport(), beforeDispatch: (_p, records) => assertLocalBudget(limited, upsertUsage(EMPTY_LEDGER, records)) }));
    await expect(r).rejects.toThrow(); expect(m.requests).toHaveLength(1);
  });
  it("records primary failure plus fallback usage without fabricating router coverage", async () => {
    const primary = model(() => new Error("quota exceeded"));
    Object.defineProperty(primary.adapter, "profile", { value: { ...profile, id: "cli", kind: "cli-codex" } });
    const fallback = model([{ tasks: [task([])], evaluations: [evaluation()], nextStep: respond() }]);
    const r = await runCentralHubTurn(input(primary.adapter, { fallbackApiAdapter: fallback.adapter }));
    expect(r.trace.fallbacks).toHaveLength(1); expect(r.trace.informationAttempts?.map((a) => a.state)).toEqual(["failed", "succeeded"]);
    expect(r.trace.usageCompleteness).toMatchObject({ main: "partial", total: "partial" });
    expect(r.trace.usageCompleteness?.router).toBeUndefined();
    expect(fallback.requests[0].instructions).toContain(APPLICATION_CONTEXT);
  });
  it.each([true, false])("reports usage coverage honestly when returned usage exists=%s", async (known) => {
    const coverage = new TurnUsageCoverage();
    const m = model([{ tasks: [task([])], evaluations: [evaluation()], nextStep: respond() }]);
    const complete = m.adapter.complete;
    m.adapter.complete = async (req) => { const r = await complete(req); return { ...r, usage: known ? r.usage : undefined }; };
    await coverage.adapter(m.adapter, "main", "turn").complete({ instructions: "test", messages: [] });
    expect(coverage.value.main).toBe(known ? "complete" : "unknown");
  });
  it.each(["/AT", "/AT P1", "/AT P2"])("preserves explicit command history semantics for %s", async (form) => {
    const m = model([{ tasks: [task([])], evaluations: [evaluation()], nextStep: respond() }]);
    await runCentralHubTurn(input(m.adapter, { userText: `${form}\nConstruct a prompt`, history: [{ id: "u1", role: "user", content: "old" }, { id: "a1", role: "assistant", content: "ack" }], historyContext: { historyContextMode: "boundary", contextBoundaryAfterMessageId: "a1" } }));
    expect(m.requests[0].messages).toHaveLength(form === "/AT" ? 1 : 3);
  });
  it("falls back to FULL for invalid history boundary and keeps corrections", async () => {
    const m = model([{ tasks: [task([])], evaluations: [evaluation()], nextStep: respond() }]);
    const r = await runCentralHubTurn(input(m.adapter, { userText: "Correction: use B", history: [{ id: "u1", role: "user", content: "Use A" }, { id: "a1", role: "assistant", content: "ack" }], historyContext: { historyContextMode: "boundary", contextBoundaryAfterMessageId: "missing" } }));
    expect(r.trace.historyContextMode).toBe("full"); expect(r.trace.warnings).toHaveLength(1);
    expect(m.requests[0].messages.at(-1)?.content).toBe("Correction: use B");
  });
  it("legacy compatibility: keeps credential references and historical trace through serialization", () => {
    const oldSettings = { ...DEFAULT_APP_SETTINGS, hubDir: "missing Project directory", profiles: [{ ...profile, secretRef: "old:credential" }] };
    expect(normalizeAppSettings(oldSettings)).toMatchObject({ profiles: [{ secretRef: "old:credential" }] });
    const session = createNewSession();
    const historicalTrace = makeLegacyTrace();
    session.messages.push({ id: "old-id", role: "assistant", content: "Original content", createdAt: session.createdAt, trace: historicalTrace });
    const loaded = normalizeChatSessions(JSON.parse(JSON.stringify([session]))).sessions[0];
    expect(loaded.messages[0]).toEqual(session.messages[0]);
  });
  it.runIf(!!process.env.CENTRAL_HUB_COMPAT_DATA)("loads existing local user data without writing or changing content", async () => {
    const dir = process.env.CENTRAL_HUB_COMPAT_DATA!;
    const raw = JSON.parse(await readFile(path.join(dir, "sessions.json"), "utf8"));
    const loaded = normalizeChatSessions(raw);
    expect(loaded.sessions).toHaveLength(raw.length);
    expect(loaded.sessions.reduce((n, s) => n + s.messages.length, 0)).toBe(raw.reduce((n: number, s: {messages: unknown[]}) => n + s.messages.length, 0));
    for (const session of loaded.sessions) {
      const prior = raw.find((s: {id: string}) => s.id === session.id);
      expect(session.messages.map(({id,content,createdAt}) => ({id,content,createdAt}))).toEqual(prior.messages.map(({id,content,createdAt}: {id:string;content:string;createdAt:string}) => ({id,content,createdAt})));
    }
  });

  it("H6: repairs premature dependent dispatch while dependency is open instead of permanently blocking", async () => {
    const t1 = task([need("E1")]);
    const t2 = { ...task([need("E2")]), id: "T2", dependencies: ["T1"] };
    const t = transport();
    const m = model((req, n) => {
      if (n === 1) {
        return { tasks: [t1, t2], evaluations: [], nextStep: { ...search("E2"), taskId: "T2" } };
      }
      if (n === 2) {
        expect(req.instructions).toContain("dependencies are not complete yet");
        return { tasks: [t1, t2], evaluations: [], nextStep: read("E1") };
      }
      if (n === 3) {
        // Still premature in research phase before marking T1 complete
        return { evaluations: [], nextStep: { ...search("E2"), taskId: "T2" } };
      }
      if (n === 4) {
        expect(req.instructions).toContain("dependencies are not complete yet");
        return {
          evaluations: [evaluation([evNeed("E1")], true, result("T1 done", ["E1:S1"]))],
          nextStep: { ...read("E2"), taskId: "T2" },
        };
      }
      if (n === 5) {
        return { evaluations: [], nextStep: { ...read("E2"), taskId: "T2" } };
      }
      return {
        evaluations: [{ ...evaluation([evNeed("E2")], true, result("T2 done", ["E2:S1"])), taskId: "T2" }],
        nextStep: respond(true, "All done", ["E1:S1", "E2:S1"]),
      };
    });
    const r = await runCentralHubTurn(input(m.adapter, { aisTransport: t }));
    expect(t.braveSearch).not.toHaveBeenCalled();
    expect(t.fetchPage).toHaveBeenCalledTimes(2);
    expect(r.trace.tasks?.map((x) => x.status)).toEqual(["complete", "complete"]);
    expect(r.trace.tasks?.[1].evidenceNeeds[0].status).toBe("sufficient");
  });

  it("H6: blocks dependent EvidenceNeed when dependency is blocked or has a blocked need", async () => {
    const t1 = task([need("E1")]);
    const t2 = { ...task([need("E2")]), id: "T2", dependencies: ["T1"] };
    const t = transport({ hasBraveKey: vi.fn(async () => false) });
    const m = model([
      { tasks: [t1, t2], evaluations: [], nextStep: search("E1") },
      { evaluations: [evaluation([], false, result("T1 partial"), ["Search unavailable"])], nextStep: { ...search("E2"), taskId: "T2" } },
      { evaluations: [], nextStep: { ...search("E2"), taskId: "T2" } },
      { evaluations: [], nextStep: respond(false, "Blocked by missing Brave key") },
    ]);
    const r = await runCentralHubTurn(input(m.adapter, { aisTransport: t }));
    expect(t.braveSearch).not.toHaveBeenCalled();
    expect(r.trace.tasks?.[0].evidenceNeeds[0].status).toBe("blocked");
    expect(r.trace.tasks?.[1].evidenceNeeds[0].status).toBe("blocked");
    expect(r.trace.blockers).toContain("Dependencies are not complete.");
  });
});

describe("M5 retry semantics", () => {
  it.each([
    ["timeout error message", () => new Error("Codex CLI timed out (180s).")],
    ["execution_unknown ExecutionError", () => new ExecutionError("execution_unknown", "HTTP request timed out")],
  ])("M5a: does not replay model inference on %s or trigger CLI fallback", async (_label, makeErr) => {
    const cli = model(makeErr);
    Object.defineProperty(cli.adapter, "profile", { value: { ...profile, id: "cli-codex", kind: "cli-codex" } });
    const fb = model([{ tasks: [task([])], evaluations: [evaluation()], nextStep: respond() }]);
    await expect(
      runCentralHubTurn(input(cli.adapter, { fallbackApiAdapter: fb.adapter, fallbackSettings: { enabled: true, apiProfileId: "fb" } }))
    ).rejects.toMatchObject({ executionState: "execution_unknown" });
    expect(cli.requests).toHaveLength(1);
    expect(fb.complete).not.toHaveBeenCalled();
  });

  it("M5b: routes CLI 429 directly to eligible API fallback without wasted CLI retries", async () => {
    const cli = model(() => new Error("HTTP 429 rate limit"));
    Object.defineProperty(cli.adapter, "profile", { value: { ...profile, id: "cli-codex", kind: "cli-codex" } });
    const fb = model([{ tasks: [task([])], evaluations: [evaluation()], nextStep: respond(true, "Fallback answer") }]);
    Object.defineProperty(fb.adapter, "profile", { value: { ...profile, id: "api-fb", name: "Fallback API", kind: "openai-compatible" } });
    const r = await runCentralHubTurn(
      input(cli.adapter, { fallbackApiAdapter: fb.adapter, fallbackSettings: { enabled: true, apiProfileId: "api-fb" } })
    );
    expect(cli.requests).toHaveLength(1);
    expect(fb.requests).toHaveLength(1);
    expect(r.answer).toBe("Fallback answer");
    expect(r.trace.fallbacks).toHaveLength(1);
  });

  it("M5b: does not retry or force fallback on a CLI 429 when CLI fallback is disabled", async () => {
    const cli = model(() => new Error("HTTP 429 rate limit"));
    Object.defineProperty(cli.adapter, "profile", { value: { ...profile, id: "cli-codex", kind: "cli-codex" } });
    const fb = model([]);
    await expect(
      runCentralHubTurn(input(cli.adapter, { fallbackApiAdapter: fb.adapter, fallbackSettings: { enabled: false, apiProfileId: null } }))
    ).rejects.toThrow(/429/);
    expect(cli.requests).toHaveLength(1);
    expect(fb.complete).not.toHaveBeenCalled();
  });

  it("waits and repeats a rate-limited API request, at most twice", async () => {
    vi.useFakeTimers();
    try {
      const done = { tasks: [task([])], evaluations: [evaluation()], nextStep: respond() };
      const m = model([new Error("HTTP 429 Too Many Requests"), new Error("HTTP 429: Please try again in 5s."), done]);
      const pending = runCentralHubTurn(input(m.adapter));
      await vi.advanceTimersByTimeAsync(1_999); expect(m.requests).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1); expect(m.requests).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(5_249); expect(m.requests).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(1);
      expect((await pending).answer).toBe("Answer");

      const limited = model(() => new Error("HTTP 429 Too Many Requests"));
      const rejected = expect(runCentralHubTurn(input(limited.adapter))).rejects.toThrow(/429/);
      await vi.advanceTimersByTimeAsync(60_000); await rejected;
      expect(limited.requests).toHaveLength(3);
    } finally { vi.useRealTimers(); }
  });

  it.each([
    ["HTTP 429: Rate limit reached. Please try again in 120ms.", 370],
    ["HTTP 429: Please try again in 1.2s.", 1_450],
    ["HTTP 429: You exceeded your current quota. Please retry in 12.5s.", 12_750],
    ["HTTP 429: Please try again in 6m0s.", null],
    ["HTTP 429: You exceeded your current quota, please check your plan and billing details.", null],
    ["HTTP 429", 2_000],
    ["HTTP 500", null],
  ])("derives the rate-limit wait from: %s", (message, expected) => {
    expect(rateLimitDelayMs(message, 0)).toBe(expected);
  });

  it.each([
    "Claude CLI reported an error: You've hit your session limit · resets 3pm",
    "Claude CLI reported an error: You've hit your monthly spend limit",
    "Claude CLI reported an error: You're out of extra usage",
  ])("stays on the fallback API for the rest of the turn after: %s", async (message) => {
    const cli = model(() => new Error(message));
    Object.defineProperty(cli.adapter, "profile", { value: { ...profile, id: "cli", kind: "cli-claude" } });
    const fb = model([
      { tasks: [task()], evaluations: [], nextStep: read() },
      { evaluations: [evaluation([evNeed()], true, result("Answer", ["E1:S1"]))], nextStep: respond(true, "Answer", ["E1:S1"]) },
    ]);
    const r = await runCentralHubTurn(input(cli.adapter, { fallbackApiAdapter: fb.adapter, aisTransport: transport() }));
    expect(cli.requests).toHaveLength(1);
    expect(fb.requests).toHaveLength(2);
    expect(r.trace.fallbacks).toHaveLength(1);
  });

  it("lets READ resolve a need after SEARCH failed for a missing Brave key", async () => {
    const m = model([
      { tasks: [task()], evaluations: [], nextStep: search() },
      { evaluations: [], nextStep: read() },
      { evaluations: [evaluation([evNeed()], true, result("Answer", ["E1:S1"]))], nextStep: respond(true, "Answer", ["E1:S1"]) },
    ]);
    const t = transport({ hasBraveKey: async () => false });
    const r = await runCentralHubTurn(input(m.adapter, { aisTransport: t }));
    expect(m.requests).toHaveLength(3);
    expect(m.requests[0].instructions).toContain('"toolAvailability":{"search":false,"read":true}');
    expect(t.braveSearch).not.toHaveBeenCalled();
    expect(r.trace.tasks?.[0].status).toBe("complete");
    expect(r.trace.blockers).toEqual([]);
  });

  it("accepts a proposal wrapped in a Markdown fence, but still no plain prose", () => {
    const json = JSON.stringify({ evaluations: [], nextStep: respond(true, "Use:\n```json\n{}\n```") }, null, 2);
    const plain = parseProposal(json, false);
    expect(parseProposal(`\`\`\`json\n${json}\n\`\`\``, false)).toEqual(plain);
    expect(parseProposal(`Here it is:\n\`\`\`\n${json}\n\`\`\`\n`, false)).toEqual(plain);
    expect(() => parseProposal(`Here it is: ${json}`, false)).toThrow();
  });

  it("marks a page cut at the per-page limit", async () => {
    const m = model([{ tasks: [task()], evaluations: [], nextStep: read() }, { evaluations: [], nextStep: respond(false) }]);
    const long = { finalUrl: "https://example.com/", status: 200, contentType: "text/plain", body: "x".repeat(90_000), truncated: false };
    const r = await runCentralHubTurn(input(m.adapter, { aisTransport: transport({ fetchPage: async () => long }) }));
    expect(m.requests[1].instructions).toContain("Source content truncated to the first 80000 of 90000 characters");
    expect(r.trace.ais.sources[0].content).toHaveLength(80_000);
  });

  it("does not shorten sources that fit, and gives unused room to longer ones", () => {
    const src = (n: number, length: number) => ({ id: `E1:S${n}`, evidenceNeedId: "E1", index: n, title: "", url: `https://example.com/${n}`, readLevel: "extracted_page" as const, readAttemptId: `a${n}`, content: "x".repeat(length) });
    const attempts = [1, 2, 3, 4].map((n) => ({ id: `a${n}`, turnId: "t", action: "READ" as const, target: "", executor: "http", state: "succeeded" as const }));
    const small = [src(1, 100), src(2, 200)];
    expect(limitSourceContent(small, attempts)).toEqual(small);
    // The re-read page (latest attempt) is listed first but still counts as the latest.
    const mixed = [{ ...src(1, 80_000), readAttemptId: "a4" }, src(2, 80_000), src(3, 10_000), { ...src(4, 80_000), readAttemptId: "a1" }];
    const lengths = limitSourceContent(mixed, attempts).map((s) => s.content!.length);
    expect(lengths).toEqual([80_000, 75_000, 10_000, 75_000]);
    expect(lengths.reduce((a, b) => a + b)).toBe(MAX_MODEL_SOURCE_CHARS);
  });

  it("M5c: waits 500ms then 1500ms between transient 503 retries", async () => {
    vi.useFakeTimers();
    try {
      const m = model([
        new Error("503 temporary"),
        new Error("503 temporary"),
        { tasks: [task([])], evaluations: [evaluation()], nextStep: respond() },
      ]);
      const pending = runCentralHubTurn(input(m.adapter));
      await vi.advanceTimersByTimeAsync(0);
      expect(m.requests).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(499);
      expect(m.requests).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(m.requests).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(1499);
      expect(m.requests).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(m.requests).toHaveLength(3);
      const r = await pending;
      expect(r.answer).toBe("Answer");
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["HTTP 408 Request Timeout", "HTTP 502 Bad Gateway", "HTTP 504 Gateway Timeout"])(
    "M5c: retries transient %s with backoff",
    async (msg) => {
      vi.useFakeTimers();
      try {
        const m = model([
          new Error(msg),
          new Error(msg),
          { tasks: [task([])], evaluations: [evaluation()], nextStep: respond() },
        ]);
        const pending = runCentralHubTurn(input(m.adapter));
        await vi.advanceTimersByTimeAsync(500);
        await vi.advanceTimersByTimeAsync(1500);
        const r = await pending;
        expect(m.requests).toHaveLength(3);
        expect(r.answer).toBe("Answer");
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    }
  );

  it("M5c: cancels immediately during backoff without waiting for timer or dispatching retry", async () => {
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      const m = model(() => new Error("503 temporary"));
      const pending = runCentralHubTurn(input(m.adapter, { signal: controller.signal }));
      const rejection = expect(pending).rejects.toMatchObject({ cancelledByUser: true, executionState: "execution_unknown" });
      await vi.advanceTimersByTimeAsync(100);
      expect(m.requests).toHaveLength(1);
      controller.abort();
      await rejection;
      expect(m.requests).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("M5c: does not schedule backoff timers on first-attempt success", async () => {
    vi.useFakeTimers();
    try {
      const m = model([{ tasks: [task([])], evaluations: [evaluation()], nextStep: respond() }]);
      const r = await runCentralHubTurn(input(m.adapter));
      expect(m.requests).toHaveLength(1);
      expect(r.answer).toBe("Answer");
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("M5c: stops SEARCH retry backoff when research time budget expires without aborting turn", async () => {
    vi.useFakeTimers();
    try {
      const m = model([
        { tasks: [task()], evaluations: [], nextStep: search() },
        { evaluations: [], nextStep: respond(false, "Time budget reached") },
      ]);
      const t = transport({ braveSearch: vi.fn(async () => { throw new Error("503 temporary"); }) });
      const pending = runCentralHubTurn(
        input(m.adapter, { aisTransport: t, aisSettings: { ...DEFAULT_APP_SETTINGS.ais!, timeBudgetSecs: 0.2 } })
      );
      await vi.advanceTimersByTimeAsync(250);
      const r = await pending;
      expect(t.braveSearch).toHaveBeenCalledTimes(1);
      expect(r.answer).toBe("Time budget reached");
      expect(r.trace.tasks?.[0].evidenceNeeds[0].status).toBe("blocked");
      expect(r.trace.blockers).toContain("Research time limit reached.");
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("M2 citation URL parsing", () => {
  const attempts = [
    { id: "r1", turnId: "current", evidenceNeedId: "E1", action: "READ" as const, target: "https://example.com/a", executor: "http", state: "succeeded" as const },
  ];
  const makeReadSource = (id: string, url: string) => ({
    id,
    evidenceNeedId: "E1",
    index: 1,
    title: id,
    url,
    readLevel: "extracted_page" as const,
    readAttemptId: "r1",
  });

  it("M2-A/B/C/D: accepts simple, balanced-parenthesis, encoded-parenthesis, and multiple citations matching read sources", () => {
    const simpleUrl = "https://example.com/a";
    const balancedUrl = "https://en.wikipedia.org/wiki/Rust_(programming_language)";
    const nestedUrl = "https://example.com/a_(b_(c))";
    const encodedUrl = "https://en.wikipedia.org/wiki/Rust_%28programming_language%29?q=a%28b%29";
    const sources = [
      makeReadSource("E1:S1", simpleUrl),
      makeReadSource("E1:S2", balancedUrl),
      makeReadSource("E1:S3", nestedUrl),
      makeReadSource("E1:S4", encodedUrl),
    ];

    expect(validateResult(result(`[Simple](${simpleUrl})`, ["E1:S1"]), [sources[0]], attempts).sourceIds).toEqual(["E1:S1"]);
    expect(validateResult(result(`(see [Rust](${balancedUrl}))`, ["E1:S2"]), [sources[1]], attempts).sourceIds).toEqual(["E1:S2"]);
    expect(validateResult(result(`[Nested](${nestedUrl})`, ["E1:S3"]), [sources[2]], attempts).sourceIds).toEqual(["E1:S3"]);
    expect(validateResult(result(`[Encoded](${encodedUrl})`, ["E1:S4"]), [sources[3]], attempts).sourceIds).toEqual(["E1:S4"]);

    const multi = validateResult(
      result(`Ref [1](${simpleUrl}), [2](${balancedUrl}), and [3](${encodedUrl}).`, ["E1:S1", "E1:S2", "E1:S4"]),
      sources,
      attempts
    );
    expect(multi.sourceIds).toEqual(["E1:S1", "E1:S2", "E1:S4"]);
  });

  it("rejects unread URLs in titled, angle-bracket and reference-style links", () => {
    const source = makeReadSource("E1:S1", "https://example.com/a");
    const check = (text: string) => validateResult(result(text, ["E1:S1"]), [source], attempts);
    for (const link of [
      '[x](https://other.example/ "Title")', "[x]( https://other.example/ 'Title' )", "[x](<https://other.example/>)",
      "See [x][1].\n\n[1]: https://other.example/", "[1]: <https://other.example/> \"Title\"",
    ]) {
      expect(() => check(link), link).toThrow(/citation URL missing read reference/);
      expect(check(link.replace("other.example/", "example.com/a")).sourceIds).toEqual(["E1:S1"]);
    }
  });
  it("treats only evidence-need prefixes as source IDs", () => {
    const text = "Galaxy:S24 costs more than Galaxy:S23.";
    expect(validateResult(result(text), [], []).text).toBe(text);
    expect(() => validateResult(result("Fact E1:S9"), [], [])).toThrow(/uncited source ID/);
    expect(() => validateResult(result("Fact price:S1"), [], [], ["price"])).toThrow(/uncited source ID/);
  });
  it("reports plain URLs that were neither read nor supplied, without rejecting the answer", async () => {
    const read = makeReadSource("E1:S1", "https://en.wikipedia.org/wiki/Rust_(programming_language)");
    expect(unreadUrls(`[Rust](${read.url}), ${read.url}, (${read.url}). \`https://code.example/\``, [read], "")).toEqual([]);
    expect(unreadUrls("See https://new.example/a_(b), <https://auto.example/> and https://user.example/x.", [read], "Open https://user.example/x"))
      .toEqual(["https://new.example/a_(b)", "https://auto.example/"]);

    const m = model([{ tasks: [task([])], evaluations: [evaluation()], nextStep: respond(true, "Try https://unread.example/.") }]);
    const r = await runCentralHubTurn(input(m.adapter));
    expect(r.answer).toBe("Try https://unread.example/.");
    expect(r.trace.warnings).toEqual(["The answer mentions URLs that were not read in this turn: https://unread.example/"]);
  });
  it("warns when an Authoring directive is not exact instead of ignoring it silently", async () => {
    const m = model([{ tasks: [task([])], evaluations: [evaluation()], nextStep: respond() }]);
    const r = await runCentralHubTurn(input(m.adapter, { userText: "/AT \nWrite a prompt" }));
    expect(r.trace.authoringForm).toBeNull();
    expect(r.trace.warnings).toEqual([expect.stringContaining("Invalid Authoring syntax")]);
  });
  it("M2-E: handles malformed/unbalanced links without crashing and still rejects uncited URLs with parentheses", () => {
    const balancedUrl = "https://en.wikipedia.org/wiki/Rust_(programming_language)";
    const source = makeReadSource("E1:S1", balancedUrl);
    const malformed = "Text [Broken](https://example.com/a_(unclosed) and [Unclosed](https://example.com/a and [Empty]() and [Space](https://example.com/a (b) c) end";
    expect(validateResult(result(malformed, ["E1:S1"]), [source], attempts).text).toBe(malformed);

    expect(() =>
      validateResult(result(`Uncited [Other](https://en.wikipedia.org/wiki/Python_(programming_language))`, ["E1:S1"]), [source], attempts)
    ).toThrow(/citation URL missing read reference/);
  });
});
