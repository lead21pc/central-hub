import type { LegacyTurnTrace } from "../../hub/legacyTrace";
import { describe, expect, it, vi } from "vitest";
import { normalizeAppSettings, DEFAULT_APP_SETTINGS } from "../../hub/persistence";
import type { AppSettings } from "../../hub/types";
import { resolveEscapeAction, resolveGlobalShortcut } from "../keyboardShortcuts";
import {
  commitSettingsWithStagedSecrets,
  computeCredentialDisplayState,
  loadCredentialStatuses,
  pruneKeyDraftInputs,
  validateProfileBaseUrl,
  validateSettingsDraft,
} from "../settingsValidation";
import {
  buildLegacyTraceDetailModel,
  buildTraceSummary,
  getAisStatusDisplay,
  getExecutionStateDisplay,
} from "../traceSummary";

function makeLegacyTrace(overrides: Partial<LegacyTurnTrace> = {}): LegacyTurnTrace {
  return {
    startedAt: "2026-12-03T08:00:00.000Z",
    elapsedMs: 1450,
    routerProfileName: "Codex Router",
    routerModel: "gpt-6.1-sol",
    mainProfileName: "OpenAI Main",
    mainModel: "gpt-4.1-mini",
    authoringForm: null,
    selectedPackages: ["HUB-PKG-TECHNICAL"],
    selectedLeaves: ["TECH-AUDIT"],
    loadedFiles: ["HUB_CI_v2.1.md", "HUB_ARCHITECTURE_v2.2.md"],
    executionState: "executed_success",
    ais: {
      status: "NOT_NEEDED",
      executor: "none",
      reason: "",
      requestedSpans: [],
      semanticScope: "",
      queries: [],
      cacheHits: 0,
      bypassCache: false,
      supportedFindings: [],
      sources: [],
      conflicts: [],
      decisiveGaps: [],
    },
    routeReason: "Technical audit requested",
    totalUsage: { inputTokens: 120, outputTokens: 80, totalTokens: 200 },
    fallbacks: [],
    warnings: [],
    blockers: [],
    ...overrides,
  };
}

describe("M4.3 Settings validation & staged credentials", () => {
  it("validates OpenAI-compatible Base URL safely without silently changing authority rules", () => {
    expect(validateProfileBaseUrl(" https://api.openai.com/v1/ ")).toEqual({
      ok: true,
      normalized: "https://api.openai.com/v1",
    });
    expect(validateProfileBaseUrl("http://127.0.0.1:11434/v1/")).toEqual({
      ok: true,
      normalized: "http://127.0.0.1:11434/v1",
    });
    expect(validateProfileBaseUrl("http://localhost:18424/v1")).toEqual({
      ok: true,
      normalized: "http://localhost:18424/v1",
    });

    // Reject remote plain HTTP, bad format, embedded creds, empty
    expect(validateProfileBaseUrl("http://api.example.com/v1").ok).toBe(false);
    expect(validateProfileBaseUrl("https://user:pass@api.example.com/v1").ok).toBe(false);
    expect(validateProfileBaseUrl("not-a-url").ok).toBe(false);
    expect(validateProfileBaseUrl("   ").ok).toBe(false);
  });

  it("catches invalid draft fields, dangling references, wrong kind bindings, and raw keys in secretRef", () => {
    const valid = validateSettingsDraft(structuredClone(DEFAULT_APP_SETTINGS));
    expect(valid.valid).toBe(true);
    expect(valid.errors).toHaveLength(0);

    const broken: AppSettings = {
      ...structuredClone(DEFAULT_APP_SETTINGS),
      activeMainProfileId: "missing-main",
      profiles: [
        {
          id: "api-1",
          name: "",
          kind: "openai-compatible",
          baseUrl: "http://remote.insecure.example/v1",
          model: "",
          apiMode: "chat_completions",
          secretRef: "sk-1234567890abcdef",
          supportsTemperature: true,
          supportsJsonMode: true,
          streaming: true,
        },
        {
          id: "cli-1",
          name: "Codex CLI",
          kind: "cli-codex",
          baseUrl: "",
          model: "",
          apiMode: "responses",
          secretRef: "",
          supportsTemperature: false,
          supportsJsonMode: true,
          streaming: true,
        },
      ],
      ais: {
        braveSecretRef: "Bearer leaked-secret",
      },
      fallback: {
        enabled: true,
        // Invalid: points to a CLI profile instead of API
        apiProfileId: "cli-1",
      },
    };

    const res = validateSettingsDraft(broken);
    expect(res.valid).toBe(false);
    expect(res.fieldErrors["profile:api-1:name"]).toBeTruthy();
    expect(res.fieldErrors["profile:api-1:baseUrl"]).toBeTruthy();
    expect(res.fieldErrors["profile:api-1:model"]).toBeTruthy();
    expect(res.fieldErrors["profile:api-1:secretRef"]).toBeTruthy();
    expect(res.fieldErrors["activeMainProfileId"]).toBeTruthy();
    expect(res.fieldErrors["ais.braveSecretRef"]).toBeTruthy();
    expect(res.fieldErrors["fallback.apiProfileId"]).toBeTruthy();
  });

  it("represents all credential states including unknown/error and isolates partial hasSecret failures", async () => {
    expect(computeCredentialDisplayState("stored")).toEqual({
      state: "stored",
      label: "Key stored",
    });
    expect(computeCredentialDisplayState("missing")).toEqual({
      state: "missing",
      label: "Key missing",
    });
    expect(computeCredentialDisplayState("unknown")).toEqual({
      state: "unknown",
      label: "Key status unavailable",
    });
    expect(
      computeCredentialDisplayState("stored", { action: "set", value: "new-secret" }).state
    ).toBe("replacing");
    expect(
      computeCredentialDisplayState("missing", { action: "set", value: "new-secret" }).state
    ).toBe("saving_new");
    expect(computeCredentialDisplayState("stored", { action: "delete" }).state).toBe(
      "deleting_on_save"
    );

    const statuses = await loadCredentialStatuses(["ref:a", "ref:b", "ref:c"], async (ref) => {
      if (ref === "ref:a") return true;
      if (ref === "ref:b") return false;
      throw new Error("vault locked");
    });
    expect(statuses["ref:a"]).toEqual({ status: "stored" });
    expect(statuses["ref:b"]).toEqual({ status: "missing" });
    expect(statuses["ref:c"].status).toBe("unknown");
    expect(statuses["ref:c"].error).toContain("vault locked");
    expect(computeCredentialDisplayState(statuses["ref:a"].status).label).toBe("Key stored");
    expect(computeCredentialDisplayState(statuses["ref:b"].status).label).toBe("Key missing");
    expect(computeCredentialDisplayState(statuses["ref:c"].status).label).toBe(
      "Key status unavailable"
    );

    const setSecretFn = vi.fn(async () => {});
    const deleteSecretFn = vi.fn(async () => {});

    // 1. If Settings save fails, credentials MUST NOT be written or deleted
    await expect(
      commitSettingsWithStagedSecrets({
        draft: structuredClone(DEFAULT_APP_SETTINGS),
        pendingDeletedSecretRefs: ["profile:removed"],
        stagedSecrets: { "profile:openai-default": { action: "set", value: "sk-real-secret" } },
        onSave: async () => {
          throw new Error("disk write denied");
        },
        setSecretFn,
        deleteSecretFn,
      })
    ).rejects.toThrow("disk write denied");
    expect(setSecretFn).toHaveBeenCalledTimes(0);
    expect(deleteSecretFn).toHaveBeenCalledTimes(0);

    // 2. If Settings save succeeds, staged secrets & deferred deletions run; secret error is surfaced (never swallowed)
    const failingDelete = vi.fn(async () => {
      throw new Error("keyring locked");
    });
    const okResult = await commitSettingsWithStagedSecrets({
      draft: structuredClone(DEFAULT_APP_SETTINGS),
      pendingDeletedSecretRefs: ["profile:removed"],
      stagedSecrets: {
        "profile:openai-default": { action: "set", value: "sk-real-secret" },
        "ais:brave": { action: "delete" },
      },
      onSave: async () => {},
      setSecretFn,
      deleteSecretFn: failingDelete,
    });
    expect(setSecretFn).toHaveBeenCalledWith("profile:openai-default", "sk-real-secret");
    expect(okResult.secretErrors.length).toBeGreaterThan(0);
    expect(okResult.secretErrors[0]).toContain("keyring locked");
  });

  it("M6a: aligns frontend secretRef validation with native Rust rule ^[A-Za-z0-9:._-]{1,128}$", () => {
    const baseApi = { ...DEFAULT_APP_SETTINGS.profiles[0], id: "api-1", baseUrl: "https://api.openai.com/v1", model: "gpt-4.1-mini" };
    const makeDraft = (profileSecretRef: string, braveSecretRef = "ais:brave"): AppSettings => ({
      ...structuredClone(DEFAULT_APP_SETTINGS),
      activeMainProfileId: "api-1",
      profiles: [{ ...baseApi, secretRef: profileSecretRef }],
      ais: { timeBudgetSecs: null, braveSecretRef },
    });

    for (const validRef of ["openai-default", "profile.openai", "profile:openai", "a_b", "old:credential", "a".repeat(128)]) {
      const pRes = validateSettingsDraft(makeDraft(validRef));
      expect(pRes.valid, `profile secretRef '${validRef}' should be accepted`).toBe(true);
      const bRes = validateSettingsDraft(makeDraft("profile:ok", validRef));
      expect(bRes.valid, `braveSecretRef '${validRef}' should be accepted`).toBe(true);
    }

    // Empty profile secretRef remains valid for keyless local endpoints (e.g. Ollama)
    expect(validateSettingsDraft(makeDraft("")).valid).toBe(true);
    expect(validateSettingsDraft(makeDraft("   ")).valid).toBe(true);
    // Required braveSecretRef rejects empty/whitespace
    expect(validateSettingsDraft(makeDraft("profile:ok", "")).fieldErrors["ais.braveSecretRef"]).toBeTruthy();
    expect(validateSettingsDraft(makeDraft("profile:ok", "   ")).fieldErrors["ais.braveSecretRef"]).toBeTruthy();

    const invalidRefs = [
      "profile/openai",
      "value with space",
      "khóa_việt",
      "ref\u0000bad",
      "ref\nbad",
      "ref\tbad",
      "a".repeat(129),
    ];
    for (const badRef of invalidRefs) {
      const pRes = validateSettingsDraft(makeDraft(badRef));
      expect(pRes.valid, `profile secretRef '${JSON.stringify(badRef)}' must be rejected`).toBe(false);
      expect(pRes.fieldErrors["profile:api-1:secretRef"]).toBeTruthy();

      const bRes = validateSettingsDraft(makeDraft("profile:ok", badRef));
      expect(bRes.valid, `braveSecretRef '${JSON.stringify(badRef)}' must be rejected`).toBe(false);
      expect(bRes.fieldErrors["ais.braveSecretRef"]).toBeTruthy();
    }

    // Existing valid stored settings keep loading normally
    expect(normalizeAppSettings(makeDraft("old:credential")).profiles[0].secretRef).toBe("old:credential");
  });

  it("M6b: retains only failed staged/deferred secret operations for retry without replaying succeeded ones", async () => {
    const onSave = vi.fn(async () => {});
    const setAttempts: Array<[string, string]> = [];
    const delAttempts: string[] = [];

    // 1. All succeed -> no remaining pending operations
    const clean = await commitSettingsWithStagedSecrets({
      draft: structuredClone(DEFAULT_APP_SETTINGS),
      pendingDeletedSecretRefs: ["profile:del_ok"],
      stagedSecrets: {
        "profile:a": { action: "set", value: "sk-a" },
        "ais:brave": { action: "delete" },
      },
      onSave,
      setSecretFn: async () => {},
      deleteSecretFn: async () => {},
    });
    expect(clean.secretErrors).toEqual([]);
    expect((clean as { remainingStagedSecrets?: unknown }).remainingStagedSecrets).toEqual({});
    expect((clean as { remainingPendingDeletedSecretRefs?: unknown }).remainingPendingDeletedSecretRefs).toEqual([]);

    // 2. One update fails (A ok, B fail)
    const oneUpdateFail = await commitSettingsWithStagedSecrets({
      draft: structuredClone(DEFAULT_APP_SETTINGS),
      pendingDeletedSecretRefs: [],
      stagedSecrets: {
        "profile:a": { action: "set", value: "sk-a" },
        "profile:b": { action: "set", value: "sk-b" },
      },
      onSave,
      setSecretFn: async (ref) => {
        if (ref === "profile:b") throw new Error("vault write B denied");
      },
      deleteSecretFn: async () => {},
    });
    expect(oneUpdateFail.secretErrors).toHaveLength(1);
    expect((oneUpdateFail as { remainingStagedSecrets?: unknown }).remainingStagedSecrets).toEqual({
      "profile:b": { action: "set", value: "sk-b" },
    });

    // 3. One delete fails
    const oneDeleteFail = await commitSettingsWithStagedSecrets({
      draft: structuredClone(DEFAULT_APP_SETTINGS),
      pendingDeletedSecretRefs: ["profile:d_def"],
      stagedSecrets: { "profile:c": { action: "delete" } },
      onSave,
      setSecretFn: async () => {},
      deleteSecretFn: async (ref) => {
        if (ref === "profile:d_def") throw new Error("delete denied");
      },
    });
    expect(oneDeleteFail.secretErrors).toHaveLength(1);
    expect((oneDeleteFail as { remainingStagedSecrets?: unknown }).remainingStagedSecrets).toEqual({});
    expect((oneDeleteFail as { remainingPendingDeletedSecretRefs?: unknown }).remainingPendingDeletedSecretRefs).toEqual(["profile:d_def"]);

    // 4. Mixed success/failure followed by retry: succeeded items must NOT replay
    let shouldFail = true;
    const setSecretFn = vi.fn(async (ref: string, val: string) => {
      setAttempts.push([ref, val]);
      if (shouldFail && ref === "profile:b") throw new Error("B transient failure");
    });
    const deleteSecretFn = vi.fn(async (ref: string) => {
      delAttempts.push(ref);
      if (shouldFail && (ref === "profile:d" || ref === "profile:d_def")) {
        throw new Error(`${ref} delete transient failure`);
      }
    });

    const first = await commitSettingsWithStagedSecrets({
      draft: structuredClone(DEFAULT_APP_SETTINGS),
      pendingDeletedSecretRefs: ["profile:c_def", "profile:d_def"],
      stagedSecrets: {
        "profile:a": { action: "set", value: "sk-a" },
        "profile:b": { action: "set", value: "sk-b" },
        "profile:c": { action: "delete" },
        "profile:d": { action: "delete" },
      },
      onSave,
      setSecretFn,
      deleteSecretFn,
    });
    expect(first.secretErrors).toHaveLength(3);
    const remStaged = first.remainingStagedSecrets;
    const remPendingDel = first.remainingPendingDeletedSecretRefs;
    expect(remStaged).toEqual({
      "profile:b": { action: "set", value: "sk-b" },
      "profile:d": { action: "delete" },
    });
    expect(remPendingDel).toEqual(["profile:d_def"]);
    expect(first.succeededSecretRefs).toEqual(["profile:c_def", "profile:a", "profile:c"]);
    expect(
      pruneKeyDraftInputs(
        { "profile:a": "sk-a", "profile:b": "sk-b", "profile:c": "", "profile:d": "" },
        remStaged
      )
    ).toEqual({ "profile:b": "sk-b" });

    // Retry with only remaining operations -> succeeds without replaying A, C, or c_def
    setAttempts.length = 0;
    delAttempts.length = 0;
    shouldFail = false;
    const retry = await commitSettingsWithStagedSecrets({
      draft: structuredClone(DEFAULT_APP_SETTINGS),
      pendingDeletedSecretRefs: remPendingDel,
      stagedSecrets: remStaged,
      onSave,
      setSecretFn,
      deleteSecretFn,
    });
    expect(retry.secretErrors).toEqual([]);
    expect(retry.remainingStagedSecrets).toEqual({});
    expect(retry.remainingPendingDeletedSecretRefs).toEqual([]);
    expect(retry.succeededSecretRefs).toEqual(["profile:d_def", "profile:b", "profile:d"]);
    expect(pruneKeyDraftInputs({ "profile:b": "sk-b" }, retry.remainingStagedSecrets)).toEqual({});
    expect(setAttempts).toEqual([["profile:b", "sk-b"]]);
    expect(delAttempts).toEqual(["profile:d_def", "profile:d"]);
  });
});

describe("Legacy compatibility: Router/package/AIS trace summary & provenance", () => {
  it("maps execution_unknown and not_executed honestly without calling them failures", () => {
    const unknownDisplay = getExecutionStateDisplay("execution_unknown");
    expect(unknownDisplay.label).not.toMatch(/failed/i);
    expect(unknownDisplay.label).toContain("unknown");
    expect(unknownDisplay.tone).toBe("warn");

    const notExecDisplay = getExecutionStateDisplay("not_executed");
    expect(notExecDisplay.label).not.toMatch(/error|failed/i);
    expect(notExecDisplay.tone).toBe("muted");

    const partialAis = getAisStatusDisplay("PARTIAL");
    expect(partialAis.label).not.toMatch(/failed/i);
    expect(partialAis.tone).toBe("warn");
  });

  it("summarizes normal success cleanly and keeps AIS hidden when NOT_NEEDED", () => {
    const summary = buildTraceSummary(makeLegacyTrace({ elapsedMs: 1460 }));
    expect(summary.executionState).toBe("executed_success");
    expect(summary.executionStateTone).toBe("ok");
    expect(summary.isCancelled).toBe(false);
    expect(summary.hasFallback).toBe(false);
    expect(summary.aisRelevant).toBe(false);
    expect(summary.aisStatusLabel).toBeNull();
    expect(summary.packageLabel).toBe("TECHNICAL [TECH-AUDIT]");
    expect(summary.usageLabel).toBe("200 tok");
    expect(summary.elapsedLabel).toBe("1.5s");
  });

  it("preserves cancellation provenance (user_cancelled + execution_unknown + fallbacks: []) accurately", () => {
    const cancelledTrace = makeLegacyTrace({
      executionState: "execution_unknown",
      fallbacks: [],
      warnings: ["user_cancelled"],
      executionSteps: [
        {
          seq: 1,
          phase: "source_load",
          executorId: "hub-loader",
          executorKind: "deterministic",
          state: "executed_success",
        },
        {
          seq: 2,
          phase: "main",
          executorId: "codex-1",
          executorKind: "cli-codex",
          state: "execution_unknown",
          detail: "user_cancelled",
        },
      ],
    });
    const summary = buildTraceSummary(cancelledTrace);
    expect(summary.executionState).toBe("execution_unknown");
    expect(summary.executionStateTone).toBe("warn");
    expect(summary.isCancelled).toBe(true);
    expect(summary.cancellationLabel).toBe("Stopped by user");
    expect(summary.cancellationNote).toContain("may have been sent");
    expect(summary.hasFallback).toBe(false);
    expect(summary.warningCount).toBe(0);
  });

  it("derives Main and AIS fallback labels from phase/fromProfile/toProfile without hardcoding CLI -> API", () => {
    const mainFbTrace = makeLegacyTrace({
      fallbacks: [
        {
          phase: "main",
          fromProfile: "Codex CLI",
          toProfile: "OpenAI API",
          reason: "HTTP 429 rate limit",
          primaryExecutionState: "executed_failed",
        },
      ],
      ais: {
        status: "PARTIAL",
        executor: "local_pipeline (Brave + GPT)",
        reason: "Partial reads before gap",
        requestedSpans: ["release date"],
        semanticScope: "release date",
        queries: ["python release"],
        cacheHits: 0,
        bypassCache: true,
        supportedFindings: ["Fact 1 [S1]"],
        sources: [],
        conflicts: [],
        decisiveGaps: ["Missing official changelog"],
      },
      warnings: ["Cảnh báo 1"],
      totalUsage: undefined,
    });
    const mainSummary = buildTraceSummary(mainFbTrace);
    expect(mainSummary.hasFallback).toBe(true);
    expect(mainSummary.fallbackLabel).toBe("Fallback Main: Codex CLI → OpenAI API");
    expect(mainSummary.fallbackLabel).not.toContain("CLI → API fallback");
    expect(mainSummary.fallbackPaths).toEqual(["Codex CLI → OpenAI API"]);
    expect(mainSummary.aisRelevant).toBe(true);
    expect(mainSummary.aisTone).toBe("warn");
    expect(mainSummary.aisStatusLabel).toBe("AIS: Partial evidence");
    expect(mainSummary.warningCount).toBe(1);
    expect(mainSummary.usageLabel).toBeNull();

    const aisFbTrace = makeLegacyTrace({
      fallbacks: [
        {
          phase: "ais",
          fromProfile: "CLI Native (Codex)",
          toProfile: "local_pipeline (Brave + GPT-4.1-mini)",
          reason: "CLI web access timeout",
          primaryExecutionState: "executed_failed",
        },
      ],
    });
    const aisSummary = buildTraceSummary(aisFbTrace);
    expect(aisSummary.hasFallback).toBe(true);
    expect(aisSummary.fallbackLabel).toBe(
      "Fallback AIS: CLI Native (Codex) → local_pipeline (Brave + GPT-4.1-mini)"
    );
    expect(aisSummary.fallbackLabel).not.toContain("CLI → API fallback");
    expect(aisSummary.fallbackPaths).toEqual([
      "CLI Native (Codex) → local_pipeline (Brave + GPT-4.1-mini)",
    ]);

    const multiFbTrace = makeLegacyTrace({
      fallbacks: [
        {
          phase: "ais",
          fromProfile: "CLI Native (Codex)",
          toProfile: "local_pipeline (Brave + GPT)",
          reason: "Quota",
        },
        {
          phase: "main",
          fromProfile: "Codex CLI",
          toProfile: "OpenAI API",
          reason: "HTTP 429",
        },
      ],
    });
    const multiSummary = buildTraceSummary(multiFbTrace);
    expect(multiSummary.fallbackLabel).toBe("2 fallbacks");
    expect(multiSummary.fallbackPaths).toEqual([
      "CLI Native (Codex) → local_pipeline (Brave + GPT)",
      "Codex CLI → OpenAI API",
    ]);
    expect(multiSummary.fallbackEntries).toEqual([
      "Fallback AIS: CLI Native (Codex) → local_pipeline (Brave + GPT)",
      "Fallback Main: Codex CLI → OpenAI API",
    ]);
  });

  it("preserves full package/leaf/AIS provenance and keeps sources strictly distinct from actualReads", () => {
    const sourceA = {
      index: 1,
      title: "Search snippet A",
      url: "https://example.com/snippet-only",
      readLevel: "cli_search_hit" as const,
      snippet: "Search hit only",
    };
    const sourceB = {
      index: 2,
      title: "Verified read B",
      url: "https://example.com/verified-doc",
      readLevel: "extracted_page" as const,
      content: "Full page content",
    };

    const trace = makeLegacyTrace({
      selectedPackages: ["HUB-PKG-TECHNICAL", "HUB-PKG-SECURITY"],
      selectedLeaves: ["TECH-AUDIT", "SEC-BOUNDARY"],
      ais: {
        status: "PARTIAL",
        executor: "local_pipeline",
        reason: "One source fetched, one search-only",
        requestedSpans: ["M4.3 validation", "Credential keyring"],
        semanticScope: "Central Hub M4.3 specs",
        applicability: "Central-Hub-App desktop",
        qualityTarget: "Official primary docs only",
        queries: ["central hub spec"],
        cacheHits: 0,
        bypassCache: true,
        supportedFindings: ["Read B confirms credential rule [S2]"],
        sources: [sourceA, sourceB],
        actualReads: [sourceB],
        conflicts: [],
        decisiveGaps: ["Source A not fetched"],
      },
    });

    const detail = buildLegacyTraceDetailModel(trace);
    expect(detail.selectedPackages).toEqual(["HUB-PKG-TECHNICAL", "HUB-PKG-SECURITY"]);
    expect(detail.selectedLeaves).toEqual(["TECH-AUDIT", "SEC-BOUNDARY"]);
    expect(detail.ais.requestedSpans).toEqual(["M4.3 validation", "Credential keyring"]);
    expect(detail.ais.semanticScope).toBe("Central Hub M4.3 specs");
    expect(detail.ais.applicability).toBe("Central-Hub-App desktop");
    expect(detail.ais.qualityTarget).toBe("Official primary docs only");
    expect(detail.ais.observedSourceCount).toBe(2);
    expect(detail.ais.actualReadCount).toBe(1);
    expect(detail.ais.observedSources.map((s) => s.url)).toEqual([
      "https://example.com/snippet-only",
      "https://example.com/verified-doc",
    ]);
    expect(detail.ais.actualReads?.map((s) => s.url)).toEqual([
      "https://example.com/verified-doc",
    ]);
  });
});

describe("M4.3 Keyboard shortcuts & deterministic Escape precedence", () => {
  it("enforces deterministic Escape precedence and NEVER stops a running turn", () => {
    expect(
      resolveEscapeAction({
        showSettings: true,
        renamingSessionId: "s1",
        deleteConfirmId: "s2",
      })
    ).toBe("close_settings");

    expect(
      resolveEscapeAction({
        showSettings: false,
        renamingSessionId: "s1",
        deleteConfirmId: "s2",
      })
    ).toBe("cancel_rename");

    expect(
      resolveEscapeAction({
        showSettings: false,
        renamingSessionId: null,
        deleteConfirmId: "s2",
      })
    ).toBe("cancel_delete_confirm");

    expect(
      resolveEscapeAction({
        showSettings: false,
        renamingSessionId: null,
        deleteConfirmId: null,
      })
    ).toBe("noop");

    // Running turn + Escape with no overlay -> still noop (never cancels M4.2B turn)
    expect(
      resolveGlobalShortcut(
        { key: "Escape", ctrlKey: false, metaKey: false, altKey: false, shiftKey: false },
        { busy: true, showSettings: false, renamingSessionId: null, deleteConfirmId: null }
      )
    ).toBe("noop");
  });

  it("routes Ctrl+N, Ctrl+K, Ctrl+, safely according to busy/modal/editing state", () => {
    const idleState = {
      busy: false,
      showSettings: false,
      renamingSessionId: null,
      deleteConfirmId: null,
    };

    expect(
      resolveGlobalShortcut(
        {
          key: "n",
          ctrlKey: true,
          metaKey: false,
          altKey: false,
          shiftKey: false,
          targetTagName: "TEXTAREA",
        },
        idleState
      )
    ).toBe("new_chat");

    // Suppressed in normal text INPUT (avoid conflict while typing search filter)
    expect(
      resolveGlobalShortcut(
        {
          key: "n",
          ctrlKey: true,
          metaKey: false,
          altKey: false,
          shiftKey: false,
          targetTagName: "INPUT",
        },
        idleState
      )
    ).toBe("noop");

    // Ignored while busy (no concurrent execution)
    expect(
      resolveGlobalShortcut(
        {
          key: "n",
          ctrlKey: true,
          metaKey: false,
          altKey: false,
          shiftKey: false,
          targetTagName: "BODY",
        },
        { ...idleState, busy: true }
      )
    ).toBe("noop");

    // Ctrl+K focuses session filter (even when busy, unless modal/rename active)
    expect(
      resolveGlobalShortcut(
        {
          key: "k",
          ctrlKey: true,
          metaKey: false,
          altKey: false,
          shiftKey: false,
          targetTagName: "TEXTAREA",
        },
        { ...idleState, busy: true }
      )
    ).toBe("focus_filter");

    // Ctrl+, opens Settings when idle, stays locked while busy
    expect(
      resolveGlobalShortcut(
        {
          key: ",",
          ctrlKey: true,
          metaKey: false,
          altKey: false,
          shiftKey: false,
          targetTagName: "TEXTAREA",
        },
        idleState
      )
    ).toBe("open_settings");

    expect(
      resolveGlobalShortcut(
        {
          key: ",",
          ctrlKey: true,
          metaKey: false,
          altKey: false,
          shiftKey: false,
          targetTagName: "BODY",
        },
        { ...idleState, busy: true }
      )
    ).toBe("noop");

    // IME composing ignores shortcuts
    expect(
      resolveGlobalShortcut(
        {
          key: "n",
          ctrlKey: true,
          metaKey: false,
          altKey: false,
          shiftKey: false,
          isComposing: true,
          targetTagName: "TEXTAREA",
        },
        idleState
      )
    ).toBe("noop");
  });
});


describe("Legacy settings compatibility: backward-read, forward-clean settings", () => {
  it.each(["missing-cli", "openai-default"])("ignores obsolete routing and AIS bindings (%s) on load and save", async (preferredCliProfileId) => {
    const legacy = {
      ...structuredClone(DEFAULT_APP_SETTINGS), hubDir: "missing directory", activeRouterProfileId: "missing-router",
      ais: { preferredMode: "invalid", preferredCliProfileId, fallbackLocalMode: "invalid", timeBudgetSecs: 27, braveSecretRef: "custom:brave" },
      fallback: { enabled: false, apiProfileId: "openai-default" },
    };
    const current = normalizeAppSettings(JSON.parse(JSON.stringify(legacy)));
    expect(current).not.toHaveProperty("hubDir");
    expect(current).not.toHaveProperty("activeRouterProfileId");
    expect(current.ais).toEqual({ timeBudgetSecs: 27, braveSecretRef: "custom:brave" });
    expect(current.profiles).toEqual(legacy.profiles);
    expect(current.fallback).toEqual(legacy.fallback);
    // Also defend the save path against structurally compatible old objects.
    expect(validateSettingsDraft(legacy).valid).toBe(true);
    const onSave = vi.fn(), deleteSecretFn = vi.fn();
    const result = await commitSettingsWithStagedSecrets({ draft: legacy, pendingDeletedSecretRefs: ["removed:profile"],
      stagedSecrets: {}, onSave, setSecretFn: vi.fn(), deleteSecretFn });
    const saved = JSON.parse(JSON.stringify(onSave.mock.calls[0][0]));
    expect(saved).toEqual(current);
    expect(result.savedDraft.profiles.map((p) => p.secretRef)).toEqual(legacy.profiles.map((p) => p.secretRef));
    expect(deleteSecretFn).toHaveBeenCalledWith("removed:profile");
    expect(onSave.mock.invocationCallOrder[0]).toBeLessThan(deleteSecretFn.mock.invocationCallOrder[0]);
  });
});
