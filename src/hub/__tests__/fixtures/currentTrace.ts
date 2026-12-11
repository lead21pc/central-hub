import type { CurrentTurnTrace } from "../../types";

// Current runtime shape only. Historical Router/AIS payloads belong in legacy fixtures.
export function makeCurrentTrace(overrides: Partial<CurrentTurnTrace> = {}): CurrentTurnTrace {
  return {
    startedAt: "2026-12-03T04:00:00.000Z",
    elapsedMs: 420,
    mainProfileName: "Test Main",
    mainModel: "test-model",
    authoringForm: null,
    executionState: "executed_success",
    tasks: [],
    informationAttempts: [],
    ais: {
      status: "NOT_NEEDED", executor: "none", reason: "",
      requestedSpans: [], semanticScope: "", queries: [], cacheHits: 0,
      bypassCache: false, supportedFindings: [], sources: [], conflicts: [], decisiveGaps: [],
    },
    fallbacks: [], warnings: [], blockers: [],
    ...overrides,
  };
}
