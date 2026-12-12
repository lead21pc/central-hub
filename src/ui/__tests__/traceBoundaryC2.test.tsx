import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "node:http";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { OpenAICompatibleAdapter, type HttpTransport } from "../../adapters/openaiCompat";
import { ExecutionError, UserCancelledError, type ModelAdapter } from "../../adapters/types";
import { applyTurnCancelledToSessions, applyTurnFailureToSessions, applyTurnSuccessToSessions } from "../../hub/chatInteraction";
import { runCentralHubTurn } from "../../hub/orchestrator";
import { createNewSession, DEFAULT_APP_SETTINGS, exportSessionsToJson, loadInitialAppState, normalizeChatSessions, parseAndMergeImportedSessions, PersistenceSaveTracker } from "../../hub/persistence";
import { isCurrentTurnTrace, type CurrentTurnTrace, type TurnTrace } from "../../hub/types";
import type { LegacyTurnTrace } from "../../hub/legacyTrace";
import { TraceContent, TracePanel, TraceSourceLink } from "../TracePanel";
import { buildTraceDetailModel, buildTraceSummary } from "../traceSummary";
import { makeUiText, UiLanguageContext } from "../i18n";

const legacyFields = ["routerProfileName", "routerModel", "selectedPackages", "selectedLeaves", "loadedFiles", "routeReason"];
const proposal = JSON.stringify({ tasks: [{ id: "T1", objective: "Fixture objective", constraints: [], dependencies: [], specialistContributions: [], specialistDecisionBasis: "Baseline is sufficient.", evidenceNeeds: [] }], evaluations: [], nextStep: { action: "RESPOND", answer: "LOCAL_OK", sourceIds: [], currentCheckSourceIds: [], complete: true } });
function adapter(): ModelAdapter {
  const complete = async () => ({ text: proposal, model: "fixture" });
  return { profile: DEFAULT_APP_SETTINGS.profiles[0], complete, stream: complete, testConnection: async () => ({ ok: true, detail: "fixture" }) };
}
async function currentTrace() {
  return (await runCentralHubTurn({ userText: "Fixture request", history: [], mainAdapter: adapter() })).trace;
}
function makeLegacyTrace(current: CurrentTurnTrace): LegacyTurnTrace {
  const { tasks: _tasks, informationAttempts: _attempts, originalUserMessage: _user, historyMessageIds: _history, ...common } = current;
  return { ...common,
    warnings: ["Router trả về JSON không hợp lệ: OLD_JSON"],
    blockers: ["Xác minh Architecture thất bại: OLD_ARCHITECTURE"],
    routerProfileName: "HISTORICAL_ROUTER", routerModel: "old-model", selectedPackages: ["HUB-PKG-TECHNICAL"], selectedLeaves: ["OLD_LEAF"], loadedFiles: ["OLD_RULE.md"], routeReason: "OLD_REASON",
    portions: [{ id: "old-portion", scope: "OLD_SCOPE", reason: "reason", requestedPackages: [], resolvedPackages: ["HUB-PKG-TECHNICAL"], directDependencyEdges: [], selectedLeaves: {}, needsAis: true, aisScope: "old-scope", status: "ready", blockers: [] }],
    readEvidence: [{ relPath: "OLD_RULE.md", moduleId: "OLD_MODULE", runtimeRole: "control", status: "active", version: "1", byteLength: 10 }],
    executionSteps: [{ seq: 1, phase: "router", executorId: "old-router", executorKind: "cli-codex", state: "executed_success" }],
    routerUsage: { inputTokens: 2, outputTokens: 3, totalTokens: 5 },
    ais: { ...common.ais, status: "EXECUTED", executor: "old-ais", actionsPerformed: [{ action: "CACHE_READ", target: "old-url", executor: "old-ais", status: "EXECUTED", evidenceBasis: "OLD_EVIDENCE_BASIS" }] },
  };
}
function sessionWith(trace: TurnTrace) {
  const session = createNewSession();
  session.messages.push({ id: "a1", role: "assistant", content: "ORIGINAL_CONTENT", createdAt: session.createdAt, trace });
  return session;
}
function assertClean(trace: TurnTrace) {
  expect(isCurrentTurnTrace(trace)).toBe(true);
  for (const field of legacyFields) expect(trace).not.toHaveProperty(field);
}

describe("C2 current / historical trace compatibility", () => {
  it.each(["new", "previous-current", "historical"] as const)("round-trips and renders %s without converting source data", async (kind) => {
    const current = await currentTrace();
    const trace = kind === "new" ? current : kind === "historical" ? makeLegacyTrace(current) : {
      ...current, routerProfileName: "", routerModel: "", selectedPackages: [], selectedLeaves: [], loadedFiles: [], routeReason: "",
    };
    const session = sessionWith(trace);
    const loaded = normalizeChatSessions(JSON.parse(JSON.stringify([session])));
    expect(loaded.droppedCount).toBe(0);
    expect(loaded.sessions).toEqual([session]);
    const restored = loaded.sessions[0].messages[0].trace!;
    expect(isCurrentTurnTrace(restored)).toBe(kind !== "historical");
    const imported = parseAndMergeImportedSessions([], exportSessionsToJson(loaded.sessions));
    expect(imported.summary.imported).toBe(1);
    expect(imported.sessions).toEqual([session]);
    for (const language of ["en", "vi"] as const) {
      const html = renderToStaticMarkup(<UiLanguageContext.Provider value={language}><TraceContent trace={restored} /><TracePanel trace={restored} /></UiLanguageContext.Provider>);
      expect(html).toContain(`data-trace-kind="${kind === "historical" ? "legacy" : "current"}"`);
      if (kind === "historical") {
        for (const text of ["OLD_RULE.md", "OLD_LEAF", "OLD_SCOPE", "OLD_REASON", "OLD_MODULE", "OLD_EVIDENCE_BASIS"]) expect(html).toContain(text);
        expect(restored).not.toHaveProperty("tasks");
        expect(makeUiText(language).owned(restored.warnings[0])).toBe(language === "en" ? "Router returned invalid JSON: OLD_JSON" : "Router trả về JSON không hợp lệ: OLD_JSON");
        expect(makeUiText(language).owned(restored.blockers[0])).toBe(language === "en" ? "Architecture verification failed: OLD_ARCHITECTURE" : "Xác minh Architecture thất bại: OLD_ARCHITECTURE");
      } else {
        expect(html).toContain("Fixture objective"); expect(html).toContain("EVALUATE");
        expect(html).not.toContain("selectedPackages"); expect(html).not.toContain("OLD_RULE");
      }
    }
    if (kind === "new") assertClean(restored);
  });

  it("never reads historical properties from a current trace in summary, detail or UI", async () => {
    const trace = await currentTrace();
    trace.ais.status = "EXECUTED";
    trace.ais.sources = [{ index: 1, title: "CURRENT_SOURCE", url: "https://example.com/", readLevel: "extracted_page", content: "Read content" }];
    trace.ais.actualReads = trace.ais.sources;
    for (const field of [...legacyFields, "executionSteps", "portions", "readEvidence", "routerUsage", "aisUsage"])
      Object.defineProperty(trace, field, { get() { throw new Error(`Legacy read: ${field}`); } });
    for (const field of ["contract", "requestedSpans", "semanticScope", "applicability", "qualityTarget", "actionsPerformed"])
      Object.defineProperty(trace.ais, field, { get() { throw new Error(`Historical AIS read: ${field}`); } });
    expect(buildTraceSummary(trace).packageLabel).toBe("1 task · 1 complete");
    expect(buildTraceDetailModel(trace).ais.observedSourceCount).toBe(1);
    expect(buildTraceDetailModel(trace).ais.actualReadCount).toBe(1);
    expect(renderToStaticMarkup(<TraceContent trace={trace} />)).toContain('data-trace-kind="current"');
    expect(renderToStaticMarkup(<TraceContent trace={trace} />)).toContain("CURRENT_SOURCE");
    expect(renderToStaticMarkup(<TracePanel trace={trace} />)).toContain("1 task");
  });

  it.each(["cancel-before", "cancel-after", "error"])("preserves current partialTrace and execution state for %s", async (scenario) => {
    const controller = new AbortController(), mainAdapter = adapter();
    if (scenario === "cancel-before") controller.abort();
    else mainAdapter.complete = async () => { throw scenario === "cancel-after" ? new UserCancelledError("execution_unknown") : new ExecutionError("executed_failed", "FIXTURE_ERROR"); };
    let caught: ExecutionError | undefined;
    try { await runCentralHubTurn({ userText: "Stop fixture", history: [], mainAdapter, signal: controller.signal }); }
    catch (error) { expect(error).toBeInstanceOf(ExecutionError); caught = error as ExecutionError; }
    expect(caught).toBeDefined();
    const partialTrace = caught!.partialTrace!;
    assertClean(partialTrace);
    expect(buildTraceSummary(partialTrace).packageLabel).toBe("0 task · 0 complete");
    const session = createNewSession();
    const params = { sessions: [session], targetSessionId: session.id, sentPrompt: "Stop fixture", partialTrace };
    const sessions = scenario === "error"
      ? applyTurnFailureToSessions({ ...params, errMsg: caught!.message, executionState: caught!.executionState })
      : applyTurnCancelledToSessions({ ...params, executionState: scenario === "cancel-before" ? "not_executed" : "execution_unknown" });
    const loaded = parseAndMergeImportedSessions([], exportSessionsToJson(sessions)).sessions;
    expect(loaded).toEqual(sessions);
    expect(loaded[0].messages.at(-1)!.trace!.executionState).toBe(caught!.executionState);
    expect(renderToStaticMarkup(<TraceContent trace={loaded[0].messages.at(-1)!.trace!} />)).toContain('data-trace-kind="current"');
  });

  it("local standalone smoke: old state, loopback current turn, disk save/reload, export/import and Stop", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "central-hub-c1c2-"));
    let received!: () => void;
    const dispatched = new Promise<void>((resolve) => { received = resolve; });
    let cancelRequest = false;
    const server = createServer(async (req, res) => {
      for await (const _chunk of req) { /* Drain fixture request. */ }
      if (cancelRequest) { received(); return; }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: proposal } }], model: "fixture", usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 } }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const port = (server.address() as { port: number }).port;
      const profile = { ...DEFAULT_APP_SETTINGS.profiles[0], baseUrl: `http://127.0.0.1:${port}/v1`, secretRef: "", streaming: false };
      const old = sessionWith(makeLegacyTrace(await currentTrace()));
      const settingsFile = path.join(dir, "settings.json"), sessionsFile = path.join(dir, "sessions.json");
      await writeFile(settingsFile, JSON.stringify({ activeMainProfileId: profile.id, profiles: [profile], hubDir: "obsolete", activeRouterProfileId: "missing", ais: { preferredCliProfileId: "missing" } }));
      await writeFile(sessionsFile, JSON.stringify([old]));
      const load = () => loadInitialAppState({ loadSettingsEnvelope: async () => ({ status: "ok", raw: await readFile(settingsFile, "utf8") }), loadSessionsEnvelope: async () => ({ status: "ok", raw: await readFile(sessionsFile, "utf8") }) });
      const initial = await load(); expect(initial.recoveryNotices).toEqual([]);
      const transport: HttpTransport = { json: async (payload, signal) => {
        const response = await fetch(payload.url, { method: payload.method, body: payload.body, headers: { "Content-Type": "application/json" }, signal });
        return { status: response.status, body: await response.text() };
      }, stream: async () => { throw new Error("Unexpected streaming"); } };
      const mainAdapter = new OpenAICompatibleAdapter(profile, transport);
      const turn = await runCentralHubTurn({ userText: "Local fixture", history: [], mainAdapter });
      expect(turn.answer).toBe("LOCAL_OK"); assertClean(turn.trace);
      const sessions = applyTurnSuccessToSessions({ sessions: initial.sessions, targetSessionId: old.id, userMsg: { id: "u-new", role: "user", content: "Local fixture", createdAt: old.updatedAt }, assistantAnswer: turn.answer, trace: turn.trace, wasManuallyRenamed: false });
      const tracker = new PersistenceSaveTracker(initial.sessions, initial.settings);
      await tracker.saveSettingsTracked(initial.settings, async (settings) => writeFile(settingsFile, JSON.stringify(settings)));
      await tracker.saveSessionsTracked(sessions, async (next) => writeFile(sessionsFile, JSON.stringify(next)));
      const reloaded = await load(); expect(reloaded.sessions).toEqual(sessions);
      expect(reloaded.settings).not.toHaveProperty("hubDir");
      expect(parseAndMergeImportedSessions([], exportSessionsToJson(reloaded.sessions)).sessions).toEqual(sessions);
      expect(renderToStaticMarkup(<TraceContent trace={reloaded.sessions[0].messages[0].trace!} />)).toContain('data-trace-kind="legacy"');
      cancelRequest = true;
      const controller = new AbortController();
      const stopped = runCentralHubTurn({ userText: "Cancel fixture", history: [], mainAdapter, signal: controller.signal });
      const failure = stopped.catch((error: ExecutionError) => error);
      await dispatched; controller.abort();
      const error = await failure as ExecutionError;
      expect(error).toBeInstanceOf(UserCancelledError); assertClean(error.partialTrace!);
      const stoppedSessions = applyTurnCancelledToSessions({ sessions: reloaded.sessions, targetSessionId: old.id, sentPrompt: "Cancel fixture", executionState: "execution_unknown", partialTrace: error.partialTrace });
      await writeFile(sessionsFile, JSON.stringify(stoppedSessions));
      expect((await load()).sessions).toEqual(stoppedSessions);
    } finally {
      server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("H4: enforces external URL validation on CurrentTraceView links without unsafe href or target=_blank", async () => {
    const trace = await currentTrace();
    trace.ais.status = "EXECUTED";
    trace.ais.sources = [
      { index: 1, title: "Valid", url: "https://example.com", readLevel: "extracted_page" },
      { index: 2, title: "JsXss", url: "javascript:alert(1)", readLevel: "search_snippet_only" },
      { index: 3, title: "FileLeak", url: "file:///C:/Windows/win.ini", readLevel: "search_snippet_only" },
      { index: 4, title: "DataUri", url: "data:text/html,<script>alert(1)</script>", readLevel: "search_snippet_only" },
    ];
    trace.ais.actualReads = [trace.ais.sources[0], trace.ais.sources[1]];

    const imported = parseAndMergeImportedSessions([], exportSessionsToJson([sessionWith(trace)])).sessions[0];
    const restored = imported.messages[0].trace as CurrentTurnTrace;
    const html = renderToStaticMarkup(<TraceContent trace={restored} />);

    expect(html).toContain('href="https://example.com/"');
    expect(html).not.toContain('href="javascript:');
    expect(html).not.toContain('href="file:');
    expect(html).not.toContain('href="data:');
    expect(html).not.toContain('target="_blank"');
    expect(html).toContain("JsXss");
    expect(html).toContain("FileLeak");
    expect(html).toContain("DataUri");

    const openSpy = vi.fn();
    const validEl = TraceSourceLink({
      url: "https://example.com",
      label: "Valid",
      onOpenExternalLink: openSpy,
    });
    expect(validEl.type).toBe("a");
    expect(validEl.props.href).toBe("https://example.com/");
    expect(validEl.props.target).toBeUndefined();
    const preventDefault = vi.fn();
    validEl.props.onClick({ preventDefault });
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(openSpy).toHaveBeenCalledWith("https://example.com/");

    for (const unsafeUrl of [
      "javascript:alert(1)",
      "file:///C:/Windows/win.ini",
      "data:text/html,<script>alert(1)</script>",
    ]) {
      const unsafeEl = TraceSourceLink({
        url: unsafeUrl,
        label: "Unsafe",
        onOpenExternalLink: openSpy,
      });
      expect(unsafeEl.type).toBe("span");
      expect(unsafeEl.props.href).toBeUndefined();
      expect(unsafeEl.props.onClick).toBeUndefined();
    }
    expect(openSpy).toHaveBeenCalledTimes(1);
  });
});
