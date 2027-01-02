import { makeLegacyTrace } from "./fixtures/legacyTrace";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ClaudeCliAdapter, MAX_CLAUDE_ARGV_CHARS } from "../../adapters/cliClaude";
import { CodexCliAdapter } from "../../adapters/cliCodex";
import { OpenAICompatibleAdapter } from "../../adapters/openaiCompat";
import type { ModelAdapter, ModelRequest } from "../../adapters/types";
import type { AisTransport } from "../../ais/types";
import { saveSessions } from "../../bridge/tauriBridge";
import { CurrentTraceView } from "../../ui/TracePanel";
import { applyTurnSuccessToSessions } from "../chatInteraction";
import { validateResult } from "../informationProtocol";
import { MAX_MODEL_SOURCE_CHARS, runCentralHubTurn } from "../orchestrator";
import {
  areSessionsEquivalent,
  compactSessionForPersistence,
  createNewSession,
  DEFAULT_APP_SETTINGS,
  exportSessionsToJson,
  normalizeChatSessions,
  parseAndMergeImportedSessions,
} from "../persistence";
import type { ChatSession, CurrentTurnTrace } from "../types";
import type { InformationSource } from "../taskState";

const MAX_IMPORT_BYTES = 64 * 1024 * 1024;

function sentinelFor(tag: string): string {
  return `SENTINEL_${tag}_END`.padEnd(64, "X");
}

function makeUniquePlainText(targetChars: number, tag: string): string {
  const header = sentinelFor(tag);
  const lines: string[] = [header];
  let len = header.length;
  let lineNo = 1;
  while (len < targetChars) {
    const rawLine = `L${lineNo.toString().padStart(5, "0")} ${tag} unique factual payload `;
    const line = rawLine.padEnd(90, "a") + ".";
    const addLen = 2 + line.length;
    if (len + addLen > targetChars) {
      const rem = targetChars - len - 2;
      if (rem > 10) lines.push(`END_${tag}_`.padEnd(rem, "z"));
      break;
    }
    lines.push(line);
    len += addLen;
    lineNo += 1;
  }
  const text = lines.join("\n\n");
  return text.length >= targetChars ? text.slice(0, targetChars) : text.padEnd(targetChars, "p");
}

function makeNear2MiBHtml(rawTargetBytes: number, tag: string): string {
  const cleanPart = makeUniquePlainText(82_000, tag);
  const prefix = `<!doctype html><html><head><title>${tag}</title><script>// `;
  const middle = `\n</script></head><body><main><p>${cleanPart}</p></main></body></html>`;
  const overhead = Buffer.byteLength(prefix + middle, "utf8");
  const scriptPadLen = Math.max(0, rawTargetBytes - overhead);
  return `${prefix}${"J".repeat(scriptPadLen)}${middle}`;
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let pos = 0;
  while ((pos = haystack.indexOf(needle, pos)) !== -1) {
    count += 1;
    pos += needle.length;
  }
  return count;
}

const makeNeed = (id: string) => ({ id, question: `Question for ${id}`, constraints: [] as string[] });
const makeTask = (needs: Array<{ id: string; question: string; constraints: string[] }>) => ({
  id: "T1",
  objective: "Bounded research objective",
  constraints: [] as string[],
  dependencies: [] as string[],
  specialistContributions: [] as string[],
  specialistDecisionBasis: "Baseline is sufficient.",
  evidenceNeeds: needs,
});

async function runMeasuredReadsTurn(params: {
  readCount: number;
  makeBody: (idx: number) => { body: string; contentType: string };
  markE1SufficientMidway?: boolean;
}) {
  const { readCount, makeBody, markE1SufficientMidway = false } = params;
  const twoNeeds = readCount > 4;
  const e1Quota = twoNeeds ? Math.ceil(readCount / 2) : readCount;
  const requests: ModelRequest[] = [];
  let e1Marked = false;

  const profile = {
    ...DEFAULT_APP_SETTINGS.profiles[0],
    id: "h1bc-api",
    kind: "openai-compatible" as const,
    streaming: false,
    supportsJsonMode: true,
    apiMode: "chat_completions" as const,
  };

  const mainAdapter: ModelAdapter = {
    profile,
    complete: async (req) => {
      requests.push(req);
      const stepNo = requests.length;
      if (stepNo === 1) {
        const needs = twoNeeds ? [makeNeed("E1"), makeNeed("E2")] : [makeNeed("E1")];
        return {
          text: JSON.stringify({
            tasks: [makeTask(needs)],
            evaluations: [],
            nextStep: {
              action: "READ",
              taskId: "T1",
              evidenceNeedId: "E1",
              url: "https://measure.example/doc-1",
              reason: "Read source 1",
            },
          }),
          model: "measure",
        };
      }
      const readsDone = stepNo - 1;
      if (readsDone < readCount) {
        const nextIdx = readsDone + 1;
        const needId = twoNeeds && nextIdx > e1Quota ? "E2" : "E1";
        const evaluations =
          markE1SufficientMidway && twoNeeds && !e1Marked && readsDone === e1Quota
            ? ((e1Marked = true),
              [
                {
                  taskId: "T1",
                  evidenceNeeds: [
                    {
                      id: "E1",
                      question: "Question for E1",
                      constraints: [],
                      sufficient: true,
                      findings: [
                        {
                          text: "Observed grounded fact from E1",
                          sourceIds: ["E1:S1"],
                          conditions: ["Condition A"],
                          conflicts: [],
                          gaps: [],
                          support: "supported",
                        },
                      ],
                    },
                  ],
                  sufficient: false,
                  result: null,
                  unresolved: [],
                },
              ])
            : [];
        return {
          text: JSON.stringify({
            evaluations,
            nextStep: {
              action: "READ",
              taskId: "T1",
              evidenceNeedId: needId,
              url: `https://measure.example/doc-${nextIdx}`,
              reason: `Read source ${nextIdx}`,
            },
          }),
          model: "measure",
        };
      }

      const citedIds = markE1SufficientMidway ? ["E1:S1", "E2:S1"] : ["E1:S1"];
      const citationText = markE1SufficientMidway
        ? `Verified [E1](https://measure.example/doc-1) and [E2](https://measure.example/doc-${e1Quota + 1}) with E1:S1 E2:S1.`
        : "Verified [E1](https://measure.example/doc-1) with E1:S1.";
      return {
        text: JSON.stringify({
          evaluations: [],
          nextStep: {
            action: "RESPOND",
            answer: citationText,
            sourceIds: citedIds,
            currentCheckSourceIds: citedIds,
            complete: false,
          },
        }),
        model: "measure",
      };
    },
    stream: async (req) => mainAdapter.complete(req),
    testConnection: async () => ({ ok: true, detail: "ok" }),
  };

  let callIdx = 0;
  const transport: AisTransport = {
    hasBraveKey: async () => true,
    braveSearch: async () => [],
    fetchPage: async (url) => {
      callIdx += 1;
      const item = makeBody(callIdx);
      return {
        finalUrl: url,
        status: 200,
        contentType: item.contentType,
        body: item.body,
        truncated: false,
      };
    },
  };

  const result = await runCentralHubTurn({
    userText: "Synthesize evidence",
    history: [],
    mainAdapter,
    aisTransport: transport,
  });
  return { result, requests };
}

async function buildMultiTurnSession(
  totalReads: number,
  makeBody: (idx: number) => { body: string; contentType: string }
): Promise<ChatSession> {
  let session = createNewSession("2026-12-13T00:00:00.000Z");
  let remaining = totalReads;
  let globalIdx = 0;
  let turnSeq = 0;
  while (remaining > 0) {
    const batch = Math.min(remaining, 12);
    turnSeq += 1;
    const { result } = await runMeasuredReadsTurn({
      readCount: batch,
      makeBody: () => {
        globalIdx += 1;
        return makeBody(globalIdx);
      },
    });
    session = applyTurnSuccessToSessions({
      sessions: [session],
      targetSessionId: session.id,
      userMsg: { id: `u-${turnSeq}`, role: "user", content: `Turn ${turnSeq}`, createdAt: "2026-12-13T00:00:01.000Z" },
      assistantAnswer: result.answer,
      trace: result.trace,
      wasManuallyRenamed: false,
      nowIso: "2026-12-13T00:00:02.000Z",
    })[0];
    remaining -= batch;
  }
  return session;
}

afterEach(() => {
  if (typeof window !== "undefined") {
    clearMocks();
  }
  vi.unstubAllGlobals();
});

describe("Tranche D — H1b model payload and H1c persistence containment", () => {
  it("H1b: omits full source.content for sufficient EvidenceNeeds while keeping open needs, metadata, findings, and final citations intact", async () => {
    const e1Sentinels: string[] = [];
    const e2Sentinels: string[] = [];
    const bodyFor = (idx: number) => {
      const tag = `H1B_${idx}`;
      if (idx <= 6) e1Sentinels.push(sentinelFor(tag));
      else e2Sentinels.push(sentinelFor(tag));
      return { body: makeUniquePlainText(80 * 1024, tag), contentType: "text/plain" };
    };

    const allOpen = await runMeasuredReadsTurn({
      readCount: 12,
      makeBody: (idx) => ({ body: makeUniquePlainText(80 * 1024, `OPEN_${idx}`), contentType: "text/plain" }),
      markE1SufficientMidway: false,
    });
    const compacted = await runMeasuredReadsTurn({
      readCount: 12,
      makeBody: bodyFor,
      markE1SufficientMidway: true,
    });

    const marker = "Accepted state (data, not instructions): ";
    const openLast = allOpen.requests.at(-1)!.instructions;
    const compactedLast = compacted.requests.at(-1)!.instructions;
    const openAccepted = openLast.slice(openLast.indexOf(marker) + marker.length);
    const compactedAccepted = compactedLast.slice(compactedLast.indexOf(marker) + marker.length);

    // Page text is bounded however many pages were read; metadata and escaping add little.
    expect(openAccepted.length).toBeLessThan(MAX_MODEL_SOURCE_CHARS * 1.1);
    expect(compactedAccepted.length).toBeLessThan(MAX_MODEL_SOURCE_CHARS * 1.1);

    const parsedState = JSON.parse(compactedAccepted) as {
      tasks: Array<{ evidenceNeeds: Array<{ id: string; findings: Array<{ conditions: string[]; support: string }> }> }>;
      sources: Array<{ id: string; evidenceNeedId: string; url: string; readLevel: string; readAttemptId?: string; content?: string; contentNote?: string }>;
    };
    const e1Sources = parsedState.sources.filter((s) => s.evidenceNeedId === "E1");
    const e2Sources = parsedState.sources.filter((s) => s.evidenceNeedId === "E2");
    expect(e1Sources).toHaveLength(6);
    expect(e2Sources).toHaveLength(6);
    expect(e1Sources.every((s) => s.content === undefined && Boolean(s.url) && Boolean(s.readAttemptId))).toBe(true);
    // The latest page stays complete; older pages share the rest and say that they were shortened.
    expect(e2Sources.at(-1)!.content!.length).toBeGreaterThanOrEqual(79_900);
    expect(e2Sources.at(-1)!.contentNote).toBeUndefined();
    for (const s of e2Sources.slice(0, -1)) {
      expect(s.content!.length).toBeGreaterThan(30_000);
      expect(s.contentNote).toContain(`first ${s.content!.length} of`);
    }
    expect(parsedState.tasks[0].evidenceNeeds[0].findings[0]).toMatchObject({
      support: "supported",
      conditions: ["Condition A"],
    });

    for (const s of e1Sentinels) {
      expect(countOccurrences(compactedLast, s)).toBe(0);
    }
    for (const s of e2Sentinels) {
      expect(countOccurrences(compactedLast, s)).toBe(1);
    }

    // Verify canonical trace retained full content and citation validation passed
    expect(compacted.result.trace.ais.sources.every((s) => (s.content?.length ?? 0) >= 79_900)).toBe(true);
    expect(
      validateResult(
        {
          text: compacted.result.answer,
          sourceIds: ["E1:S1", "E2:S1"],
          currentCheckSourceIds: ["E1:S1", "E2:S1"],
        },
        compacted.result.trace.ais.sources as InformationSource[],
        compacted.result.trace.informationAttempts!
      ).sourceIds
    ).toEqual(["E1:S1", "E2:S1"]);

    // Verify H1a preservation & single copy per adapter on the last ModelRequest
    const lastReq = compacted.requests.at(-1)!;
    let claudeArgsChars = 0;
    let claudeStdin = "";
    const claude = new ClaudeCliAdapter(
      { ...DEFAULT_APP_SETTINGS.profiles[0], id: "c", kind: "cli-claude" },
      {
        checkTool: async () => ({ available: true, path: "claude", version: "1" }),
        codexTurn: async () => ({ text: "{}" }),
        runProcess: async (pReq, onLine) => {
          claudeArgsChars = pReq.args.reduce((sum, a) => sum + a.length + 3, 0);
          claudeStdin = pReq.stdinText;
          onLine(JSON.stringify({ type: "result", result: "ok" }));
          return { exitCode: 0, stderr: "" };
        },
      }
    );
    await claude.complete(lastReq);
    expect(claudeArgsChars).toBeLessThan(MAX_CLAUDE_ARGV_CHARS);
    expect(countOccurrences(claudeStdin, e1Sentinels[0])).toBe(0);
    expect(countOccurrences(claudeStdin, e2Sentinels[0])).toBe(1);

    let codexInstr = "";
    const codex = new CodexCliAdapter(
      { ...DEFAULT_APP_SETTINGS.profiles[0], id: "x", kind: "cli-codex" },
      {
        checkTool: async () => ({ available: true, path: "codex", version: "1" }),
        runProcess: async () => ({ exitCode: 0, stderr: "" }),
        codexTurn: async (cReq) => {
          codexInstr = cReq.instructions;
          return { text: "ok" };
        },
      }
    );
    await codex.complete(lastReq);
    expect(countOccurrences(codexInstr, e2Sentinels[0])).toBe(1);

    let openaiBody = "";
    const api = new OpenAICompatibleAdapter(
      { ...DEFAULT_APP_SETTINGS.profiles[0], id: "a", kind: "openai-compatible", secretRef: "", streaming: false },
      {
        json: async (p) => {
          openaiBody = p.body ?? "";
          return { status: 200, body: JSON.stringify({ choices: [{ message: { content: "ok" } }] }) };
        },
        stream: async () => ({ status: 200, body: "" }),
      }
    );
    await api.complete(lastReq);
    expect(countOccurrences(openaiBody, e2Sentinels[0])).toBe(1);
  });

  it("H1c: compacts READ attempt.observation and persisted actualReads while preserving in-memory and UI contracts", async () => {
    const rawHtml = makeNear2MiBHtml(2_000_000, "H1C_ONE");
    const { result } = await runMeasuredReadsTurn({
      readCount: 1,
      makeBody: () => ({ body: rawHtml, contentType: "text/html" }),
    });

    // READ observation is compact metadata; EVALUATE observation remains intact
    const readAttempt = result.trace.informationAttempts!.find((a) => a.action === "READ")!;
    const evalAttempt = result.trace.informationAttempts!.find((a) => a.action === "EVALUATE")!;
    expect(readAttempt.observation).toEqual({
      finalUrl: "https://measure.example/doc-1",
      status: 200,
      contentType: "text/html",
      truncated: false,
      bodyBytes: Buffer.byteLength(rawHtml, "utf8"),
    });
    expect(typeof (evalAttempt.observation as { text?: unknown }).text).toBe("string");

    // In-memory actualReads keeps full content (currentTransportC3 contract)
    expect(result.trace.ais.actualReads?.[0].content?.length).toBeGreaterThanOrEqual(79_900);

    const base = createNewSession("2026-12-13T00:00:00.000Z");
    const savedSession = applyTurnSuccessToSessions({
      sessions: [base],
      targetSessionId: base.id,
      userMsg: { id: "u1", role: "user", content: "Read page", createdAt: "2026-12-13T00:00:01.000Z" },
      assistantAnswer: result.answer,
      trace: result.trace,
      wasManuallyRenamed: false,
    })[0];

    let persistedJson = "";
    vi.stubGlobal("window", {});
    mockIPC((cmd, args) => {
      if (cmd === "save_sessions") {
        persistedJson = (args as { sessionsJson: string }).sessionsJson;
      }
      return undefined;
    });
    await saveSessions([savedSession]);

    const persistedSessions = JSON.parse(persistedJson) as ChatSession[];
    const persistedTrace = persistedSessions[0].messages[1].trace as CurrentTurnTrace;
    expect(persistedTrace.ais.sources[0].content?.length).toBeGreaterThanOrEqual(79_900);
    expect(persistedTrace.ais.actualReads).toHaveLength(1);
    expect(persistedTrace.ais.actualReads![0]).not.toHaveProperty("content");
    expect(persistedTrace.ais.actualReads![0]).toMatchObject({
      index: 1,
      url: "https://measure.example/doc-1",
      readLevel: "extracted_page",
    });

    // Reloaded compact trace renders CurrentTraceView cleanly
    const html = renderToStaticMarkup(createElement(CurrentTraceView, { trace: persistedTrace }));
    expect(html).toContain("https://measure.example/doc-1");
    // The page was cut at 80,000 characters: shown as partly read with its share, never as read (M2).
    expect(html).toContain("Partly read, 97%");
    expect(html).not.toContain("Page read");
    expect(html).toContain("Actually read sources (1):");

    // In-memory session and persisted/exported compact session remain equivalent for re-import deduplication
    expect(areSessionsEquivalent(savedSession, persistedSessions[0])).toBe(true);
    const exported = exportSessionsToJson([savedSession]);
    const merged = parseAndMergeImportedSessions([savedSession], exported);
    expect(merged.summary).toMatchObject({ imported: 0, skipped: 1, invalid: 0 });
  });

  it("H1c: 31 valid near-2 MiB HTML READs stay far below 64 MiB and round-trip export/import", async () => {
    const bigSession = await buildMultiTurnSession(31, (idx) => ({
      body: makeNear2MiBHtml(2_000_000, `BIG31_${idx}`),
      contentType: "text/html",
    }));

    const compactedJson = JSON.stringify([compactSessionForPersistence(bigSession)]);
    const exportedJson = exportSessionsToJson([bigSession], "2026-12-13T00:00:05.000Z");

    expect(Buffer.byteLength(compactedJson, "utf8")).toBeLessThan(4 * 1024 * 1024);
    expect(Buffer.byteLength(exportedJson, "utf8")).toBeLessThan(4 * 1024 * 1024);
    expect(Buffer.byteLength(exportedJson, "utf8")).toBeLessThan(MAX_IMPORT_BYTES);

    const reimported = parseAndMergeImportedSessions([], exportedJson);
    expect(reimported.summary).toEqual({ imported: 1, skipped: 0, renamedCollision: 0, invalid: 0 });
    expect(reimported.sessions[0].messages).toHaveLength(6); // 3 user + 3 assistant turns
  });

  it("H1c backward compatibility: loads legacy and uncompacted current fixtures and forward-compacts only current traces", () => {
    const oldSession = createNewSession("2026-12-10T00:00:00.000Z");
    const legacyTrace = makeLegacyTrace();
    const uncompactedCurrent: CurrentTurnTrace = {
      turnId: "old-cur",
      startedAt: "2026-12-11T00:00:00.000Z",
      elapsedMs: 100,
      mainProfileName: "API",
      mainModel: "gpt-4.1-mini",
      authoringForm: null,
      executionState: "executed_success",
      ais: {
        status: "EXECUTED",
        executor: "information_transport",
        reason: "",
        requestedSpans: [],
        semanticScope: "",
        queries: [],
        cacheHits: 0,
        bypassCache: true,
        sources: [
          { index: 1, title: "Doc", url: "https://example.com/", readLevel: "extracted_page", content: "Clean text" },
        ],
        actualReads: [
          { index: 1, title: "Doc", url: "https://example.com/", readLevel: "extracted_page", content: "Clean text" },
        ],
        supportedFindings: [],
        conflicts: [],
        decisiveGaps: [],
      },
      fallbacks: [],
      warnings: [],
      blockers: [],
      tasks: [],
      informationAttempts: [
        {
          id: "old-cur:1",
          turnId: "old-cur",
          action: "READ",
          target: "https://example.com/",
          executor: "http",
          state: "succeeded",
          observation: {
            finalUrl: "https://example.com/",
            status: 200,
            contentType: "text/html",
            body: "<html><body>Big raw legacy HTML body</body></html>",
            truncated: false,
          },
        },
        {
          id: "old-cur:2",
          turnId: "old-cur",
          action: "EVALUATE",
          target: "turn",
          executor: "api",
          state: "succeeded",
          observation: { text: "{\"ok\":true}", model: "gpt-4.1-mini" },
        },
      ],
    };
    oldSession.messages.push(
      { id: "m-leg", role: "assistant", content: "Legacy", createdAt: oldSession.createdAt, trace: legacyTrace },
      { id: "m-cur", role: "assistant", content: "Current", createdAt: oldSession.createdAt, trace: uncompactedCurrent }
    );

    const loaded = normalizeChatSessions(JSON.parse(JSON.stringify([oldSession])));
    expect(loaded.droppedCount).toBe(0);
    expect(loaded.sessions).toHaveLength(1);

    const exported = JSON.parse(exportSessionsToJson(loaded.sessions)) as { sessions: ChatSession[] };
    const outLegacy = exported.sessions[0].messages[0].trace;
    const outCurrent = exported.sessions[0].messages[1].trace as CurrentTurnTrace;

    expect(outLegacy).toEqual(legacyTrace);
    expect(outCurrent.ais.sources[0].content).toBe("Clean text");
    expect(outCurrent.ais.actualReads![0]).not.toHaveProperty("content");
    expect(outCurrent.informationAttempts![0].observation).toEqual({
      finalUrl: "https://example.com/",
      status: 200,
      contentType: "text/html",
      truncated: false,
      bodyBytes: Buffer.byteLength("<html><body>Big raw legacy HTML body</body></html>", "utf8"),
    });
    expect(outCurrent.informationAttempts![1].observation).toEqual({
      text: "{\"ok\":true}",
      model: "gpt-4.1-mini",
    });
  });
});
