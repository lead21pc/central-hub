import type { LegacyTurnTrace } from "../../legacyTrace";

// Historical Router/package/native-AIS persistence compatibility payload.
export function makeLegacyTrace(): LegacyTurnTrace {
  return {
    startedAt: "2026-12-03T01:00:00.000Z",
    elapsedMs: 1250,
    routerProfileName: "Codex Main",
    routerModel: "codex-default",
    mainProfileName: "Codex Main",
    mainModel: "codex-default",
    authoringForm: null,
    selectedPackages: ["HUB-PKG-TECHNICAL"],
    selectedLeaves: [],
    loadedFiles: ["HUB_CI_v2.1.md", "HUB_ARCHITECTURE_v2.2.md"],
    portions: [
      {
        id: "P1",
        scope: "Kiểm tra M1-M3 provenance",
        reason: "Technical check",
        requestedPackages: ["HUB-PKG-TECHNICAL"],
        resolvedPackages: ["HUB-PKG-TECHNICAL"],
        directDependencyEdges: [],
        selectedLeaves: {},
        needsAis: true,
        aisScope: "Verify specification",
        status: "ready",
        blockers: [],
      },
    ],
    executionState: "executed_success",
    executionSteps: [
      {
        seq: 1,
        phase: "main",
        executorId: "codex-1",
        executorKind: "cli-codex",
        state: "executed_success",
      },
    ],
    mainCapabilities: {
      supportsStreaming: true,
      supportsTemperature: false,
      supportsJsonMode: true,
      supportsJsonSchema: true,
      supportsNativeWebSearch: true,
      networkBoundary: "external_cli_subprocess",
    },
    ais: {
      status: "EXECUTED",
      executor: "cli_native:codex",
      observedExecutor: "cli_native:codex",
      reason: "Verified via host read trace",
      requestedSpans: [],
      semanticScope: "Verify specification",
      queries: ["spec release"],
      cacheHits: 0,
      bypassCache: true,
      supportedFindings: ["Confirmed [S1]"],
      sources: [
        {
          index: 1,
          title: "Official Doc",
          url: "https://example.org/spec",
          readLevel: "verified_cli_read",
        },
      ],
      conflicts: [],
      decisiveGaps: [],
      actionsPerformed: [
        {
          action: "READ",
          target: "https://example.org/spec",
          executor: "cli_native:codex",
          status: "EXECUTED",
          evidenceBasis: "observedReadUrls",
        },
      ],
    },
    routeReason: "Technical domain",
    fallbacks: [
      {
        phase: "router",
        fromProfile: "Codex CLI",
        toProfile: "OpenAI Backup",
        reason: "CLI đạt giới hạn hạn mức",
        primaryExecutionState: "executed_failed",
      },
    ],
    warnings: [],
    blockers: [],
  };
}
