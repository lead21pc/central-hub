import { makeCurrentTrace } from "./fixtures/currentTrace";
import { makeLegacyTrace } from "./fixtures/legacyTrace";
import { isCurrentTurnTrace } from "../types";
import { describe, expect, it, vi } from "vitest";
import {
  commitSettingsSaveWithDeferredSecrets,
  computeSessionTitleOnFirstMessage,
  DEFAULT_APP_SETTINGS,
  DEFAULT_SESSION_TITLE,
  deleteSessionFromList,
  exportSessionsToJson,
  exportSessionToMarkdown,
  filterSessionsByTitle,
  loadInitialAppState,
  normalizeAppSettings,
  normalizeChatSessions,
  parseAndMergeImportedSessions,
  PersistenceSaveTracker,
  renameSessionInList,
  stageProfileRemovalInDraft,
  stripUtf8Bom,
} from "../persistence";
import type { AppSettings, ChatSession, TurnTrace } from "../types";

function makeSampleSession(overrides: Partial<ChatSession> = {}, trace: TurnTrace = makeCurrentTrace()): ChatSession {
  return {
    id: overrides.id ?? "chat_1",
    title: overrides.title ?? "Phân tích kiến trúc",
    createdAt: overrides.createdAt ?? "2026-12-03T01:00:00.000Z",
    updatedAt: overrides.updatedAt ?? "2026-12-03T01:05:00.000Z",
    messages: overrides.messages ?? [
      {
        id: "m1",
        role: "user",
        content: "Kiểm tra hệ thống",
        createdAt: "2026-12-03T01:00:00.000Z",
      },
      {
        id: "m2",
        role: "assistant",
        content: "Đã kiểm tra đầy đủ.",
        createdAt: "2026-12-03T01:00:02.000Z",
        trace,
      },
    ],
  };
}

describe("M4.1 Persistence Safety, Recovery & Session Management", () => {
  describe("A. Load isolation", () => {
    it("loads valid sessions when settings.json is corrupt/quarantined", async () => {
      const validSession = makeSampleSession({ id: "s_keep", title: "Giữ nguyên phiên này" });
      const res = await loadInitialAppState({
        loadSettingsEnvelope: async () => ({
          status: "quarantined_corrupt",
          raw: null,
          quarantinedPath: "/appdata/settings.corrupt.1.json",
        }),
        loadSessionsEnvelope: async () => ({
          status: "ok",
          raw: JSON.stringify([validSession]),
        }),

      });

      expect(res.sessions).toHaveLength(1);
      expect(res.sessions[0].id).toBe("s_keep");
      expect(res.activeSessionId).toBe("s_keep");
      expect(res.settings).not.toHaveProperty("hubDir");
      expect(res.recoveryNotices.some((n) => n.includes("settings.json was corrupt"))).toBe(true);
    });

    it("loads valid settings and initializes a usable clean session when sessions.json fails", async () => {
      const customSettings = structuredClone(DEFAULT_APP_SETTINGS);
      const res = await loadInitialAppState({
        loadSettingsEnvelope: async () => ({
          status: "ok",
          raw: JSON.stringify(customSettings),
        }),
        loadSessionsEnvelope: async () => {
          throw new Error("I/O error on sessions.json");
        },

      });

      expect(res.settings).not.toHaveProperty("hubDir");
      expect(res.sessions).toHaveLength(1);
      expect(res.activeSessionId).toBe(res.sessions[0].id);
      expect(res.recoveryNotices.some((n) => n.includes("sessions.json"))).toBe(true);
    });
  });

  describe("B. UTF-8 BOM handling", () => {
    it("loads settings.json and sessions.json prefixed with UTF-8 BOM", async () => {
      const s1 = makeSampleSession({ id: "bom_chat" });
      const res = await loadInitialAppState({
        loadSettingsEnvelope: async () => ({
          status: "ok",
          raw: `\uFEFF${JSON.stringify(DEFAULT_APP_SETTINGS)}`,
        }),
        loadSessionsEnvelope: async () => ({
          status: "ok",
          raw: `\uFEFF${JSON.stringify([s1])}`,
        }),

      });

      expect(res.settings).not.toHaveProperty("hubDir");
      expect(res.sessions[0].id).toBe("bom_chat");
      expect(res.recoveryNotices).toEqual([]);
    });

    it("strips only leading UTF-8 BOM and preserves other characters", () => {
      expect(stripUtf8Bom('\uFEFF{"a":1}')).toBe('{"a":1}');
      expect(stripUtf8Bom(' {"a":1}')).toBe(' {"a":1}');
    });
  });

  describe("C. Backup recovery & defensive schema normalization", () => {
    it("recovers from .bak when primary was corrupt and surfaces recovery notice", async () => {
      const restored = makeSampleSession({ id: "from_bak", title: "Khôi phục từ bak" });
      const res = await loadInitialAppState({
        loadSettingsEnvelope: async () => ({ status: "missing", raw: null }),
        loadSessionsEnvelope: async () => ({
          status: "recovered_from_backup",
          raw: JSON.stringify([restored]),
          quarantinedPath: "/appdata/sessions.corrupt.2.json",
        }),

      });

      expect(res.sessions[0].id).toBe("from_bak");
      expect(
        res.recoveryNotices.some((n) => n.includes("Restored sessions from"))
      ).toBe(true);
      expect(res.unpersistedRestore.sessions).toBe(false);
    });

    it("preserves valid .bak data in RAM and marks unpersisted retry when restore write fails", async () => {
      const restored = makeSampleSession({ id: "ram_only_bak", title: "Khôi phục RAM từ bak" });
      const res = await loadInitialAppState({
        loadSettingsEnvelope: async () => ({ status: "missing", raw: null }),
        loadSessionsEnvelope: async () => ({
          status: "recovered_in_memory_restore_failed",
          raw: JSON.stringify([restored]),
          quarantinedPath: "/appdata/sessions.corrupt.3.json",
          detail: "Restoring sessions.json on disk failed: Access denied",
        }),

      });

      expect(res.sessions).toHaveLength(1);
      expect(res.sessions[0].id).toBe("ram_only_bak");
      expect(res.unpersistedRestore.sessions).toBe(true);
      expect(res.unpersistedRestore.errorMessage).toContain("Access denied");
      expect(res.recoveryNotices.some((n) => n.includes("Access denied"))).toBe(true);

      const tracker = new PersistenceSaveTracker([], DEFAULT_APP_SETTINGS);
      tracker.syncLoaded(res.sessions, res.settings, res.unpersistedRestore);
      expect(tracker.state.hasUnpersistedChanges).toBe(true);
      expect(tracker.state.errorMessage).toContain("Access denied");

      let retriedSessions: ChatSession[] = [];
      const retryOk = await tracker.retryPending({
        saveSessions: async (data) => {
          retriedSessions = data;
        },
        saveSettings: async () => {},
      });
      expect(retryOk).toBe(true);
      expect(retriedSessions[0].id).toBe("ram_only_bak");
      expect(tracker.state.hasUnpersistedChanges).toBe(false);
      expect(tracker.state.errorMessage).toBeNull();
    });

    it("normalizes malformed settings objects safely without crashing", () => {
      const normEmpty = normalizeAppSettings({});
      expect(normEmpty).not.toHaveProperty("hubDir");
      expect(normEmpty.profiles.length).toBeGreaterThan(0);
      expect(normEmpty.activeMainProfileId).toBe(normEmpty.profiles[0].id);
      expect(normEmpty).not.toHaveProperty("activeRouterProfileId");

      const normBadKinds = normalizeAppSettings({
        profiles: [
          { id: "bad1", kind: "unknown-provider" },
          {
            id: "good1",
            name: "Codex Local",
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
        activeMainProfileId: "non-existent",
        activeRouterProfileId: "also-missing",
        ais: { preferredMode: "invalid_mode", fallbackLocalMode: "bad_local" },
        fallback: { enabled: "not-bool", apiProfileId: 123 },
      });

      expect(normBadKinds.profiles).toHaveLength(1);
      expect(normBadKinds.profiles[0].id).toBe("good1");
      expect(normBadKinds.activeMainProfileId).toBe("good1");
      expect(normBadKinds).not.toHaveProperty("activeRouterProfileId");
      expect(normBadKinds.ais).not.toHaveProperty("preferredMode");
      expect(normBadKinds.ais).not.toHaveProperty("fallbackLocalMode");
      expect(normBadKinds.fallback?.enabled).toBe(true);
      expect(normBadKinds.fallback?.apiProfileId).toBeNull();
    });

    it("drops invalid session entries without failing entire file and preserves historical Router/native-AIS compatibility", () => {
      const valid = makeSampleSession({ id: "valid_1" }, makeLegacyTrace());
      const rawList = [
        valid,
        { id: "", title: "No ID", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", messages: [] },
        { id: "bad_msgs", title: "Bad", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", messages: "not-array" },
      ];
      const norm = normalizeChatSessions(rawList);
      expect(norm.droppedCount).toBe(2);
      expect(norm.sessions).toHaveLength(1);
      const legacy = norm.sessions[0].messages[1].trace!;
      expect(isCurrentTurnTrace(legacy)).toBe(false);
      if (isCurrentTurnTrace(legacy)) throw new Error("Expected historical trace");
      expect(legacy.executionSteps?.[0].executorKind).toBe(
        "cli-codex"
      );
      expect(norm.sessions[0].messages[1].trace?.fallbacks[0].primaryExecutionState).toBe(
        "executed_failed"
      );
      expect(norm.sessions[0].messages[1].trace?.ais.observedExecutor).toBe("cli_native:codex");
    });
  });

  describe("E. Persistence UI error & retry (in-memory != persistent)", () => {
    it("surfaces save error while keeping in-memory data, then clears error on successful retry", async () => {
      const s1 = makeSampleSession({ id: "mem_1" });
      const tracker = new PersistenceSaveTracker([], DEFAULT_APP_SETTINGS);

      const okFirst = await tracker.saveSessionsTracked([s1], async () => {
        throw new Error("Disk full / Access denied");
      });

      expect(okFirst).toBe(false);
      expect(tracker.state.sessions).toHaveLength(1);
      expect(tracker.state.sessions[0].id).toBe("mem_1");
      expect(tracker.state.hasUnpersistedChanges).toBe(true);
      expect(tracker.state.errorMessage).toContain("Disk full");

      let persistedSnapshot: ChatSession[] = [];
      const retryOk = await tracker.retryPending({
        saveSessions: async (data) => {
          persistedSnapshot = data;
        },
        saveSettings: async () => {},
      });

      expect(retryOk).toBe(true);
      expect(persistedSnapshot).toHaveLength(1);
      expect(tracker.state.hasUnpersistedChanges).toBe(false);
      expect(tracker.state.errorMessage).toBeNull();
    });
  });

  describe("F, G, H. Delete, Rename, Sort DESC, Auto-title guard & Filter", () => {
    it("deletes confirmed session safely and creates a clean session if deleting the last one", () => {
      const a = makeSampleSession({ id: "a", updatedAt: "2026-12-03T01:00:00.000Z" });
      const b = makeSampleSession({ id: "b", updatedAt: "2026-12-03T02:00:00.000Z" });

      const afterDeleteB = deleteSessionFromList([b, a], "b", "b");
      expect(afterDeleteB.sessions.map((s) => s.id)).toEqual(["a"]);
      expect(afterDeleteB.activeSessionId).toBe("a");

      const afterDeleteLast = deleteSessionFromList(afterDeleteB.sessions, "a", "a");
      expect(afterDeleteLast.sessions).toHaveLength(1);
      expect(afterDeleteLast.sessions[0].messages).toEqual([]);
      expect(afterDeleteLast.sessions[0].title).toBe(DEFAULT_SESSION_TITLE);
    });

    it("renames trimmed title, rejects empty draft, sorts updatedAt DESC, and blocks auto-retitle", () => {
      const older = makeSampleSession({
        id: "old",
        title: "Cũ hơn",
        updatedAt: "2026-12-03T01:00:00.000Z",
      });
      const newer = makeSampleSession({
        id: "new",
        title: "Mới hơn",
        updatedAt: "2026-12-03T02:00:00.000Z",
      });

      const rejected = renameSessionInList([newer, older], "old", "   ");
      expect(rejected.ok).toBe(false);
      expect(rejected.sessions[1].title).toBe("Cũ hơn");

      const renamed = renameSessionInList(
        [newer, older],
        "old",
        "  Dự án Feather Core  ",
        "2026-12-03T03:00:00.000Z"
      );
      expect(renamed.ok).toBe(true);
      if (renamed.ok) {
        // 'old' now has newest updatedAt -> moves to index 0
        expect(renamed.sessions.map((s) => s.id)).toEqual(["old", "new"]);
        expect(renamed.sessions[0].title).toBe("Dự án Feather Core");

        // Reload roundtrip preserves exact order and title
        const reloaded = normalizeChatSessions(JSON.parse(JSON.stringify(renamed.sessions)));
        expect(reloaded.sessions.map((s) => s.id)).toEqual(["old", "new"]);
        expect(reloaded.sessions[0].title).toBe("Dự án Feather Core");
      }

      // Empty session manually renamed must NOT be auto-retitled on first message
      const emptyRenamed: ChatSession = {
        id: "e1",
        title: "Tên do người dùng đặt",
        createdAt: "2026-12-03T01:00:00.000Z",
        updatedAt: "2026-12-03T01:00:00.000Z",
        messages: [],
      };
      expect(
        computeSessionTitleOnFirstMessage({
          session: emptyRenamed,
          userText: "Câu hỏi đầu tiên rất dài",
          wasManuallyRenamed: true,
        })
      ).toBe("Tên do người dùng đặt");
    });

    it("filters sessions case-insensitively by title without mutating underlying array", () => {
      const list = [
        makeSampleSession({ id: "1", title: "Audit Central Hub" }),
        makeSampleSession({ id: "2", title: "Món phở bò" }),
      ];
      const snapshotBefore = JSON.stringify(list);
      const filtered = filterSessionsByTitle(list, "central");
      expect(filtered.map((s) => s.id)).toEqual(["1"]);
      expect(JSON.stringify(list)).toBe(snapshotBefore);
    });
  });

  describe("I & J. Export / Import validation, collision handling & secret exclusion", () => {
    it.each(["current", "legacy"])("exports %s traces as versioned JSON and clean Markdown with zero secrets", (kind) => {
      const trace = kind === "legacy" ? makeLegacyTrace() : makeCurrentTrace({ ais: { ...makeCurrentTrace().ais, status: "EXECUTED" } });
      const s1 = makeSampleSession({ id: "exp_1", title: "Báo cáo AIS" }, trace);
      const jsonOut = exportSessionsToJson([s1], "2026-12-03T04:00:00.000Z");
      const parsed = JSON.parse(jsonOut) as { schemaVersion: number; sessions: ChatSession[] };

      expect(parsed.schemaVersion).toBe(1);
      expect(parsed.sessions).toHaveLength(1);
      expect(parsed.sessions[0].messages[1].trace?.ais.status).toBe("EXECUTED");
      expect(jsonOut).not.toMatch(/apiKey|secretRef|braveSecretRef/i);

      const mdOut = exportSessionToMarkdown(s1, "2026-12-03T04:00:00.000Z");
      expect(mdOut).toContain("# Báo cáo AIS");
      expect(mdOut).toContain("## User (2026-12-03T01:00:00.000Z)");
      expect(mdOut).toContain("## Assistant (2026-12-03T01:00:02.000Z)");
      expect(mdOut).not.toContain("executionSteps");
      expect(mdOut).not.toMatch(/apiKey|secretRef/i);
    });

    it("handles valid export, BOM, legacy ChatSession[], duplicate skip, and ID collision rename", () => {
      const existingA = makeSampleSession({
        id: "dup_same",
        title: "Bản giống hệt",
        updatedAt: "2026-12-03T01:00:00.000Z",
      });
      const existingB = makeSampleSession({
        id: "dup_diff",
        title: "Bản gốc trong máy",
        updatedAt: "2026-12-03T02:00:00.000Z",
      });
      const current = [existingB, existingA];

      const incomingSame = structuredClone(existingA);
      const incomingConflict = makeSampleSession({
        id: "dup_diff",
        title: "Bản khác nội dung từ file backup",
        updatedAt: "2026-12-03T03:00:00.000Z",
      });
      const incomingBrandNew = makeSampleSession({
        id: "fresh_import",
        title: "Cuộc trò chuyện mới nhập",
        updatedAt: "2026-12-03T04:00:00.000Z",
      });

      const backupWithBom = `\uFEFF${exportSessionsToJson([
        incomingSame,
        incomingConflict,
        incomingBrandNew,
      ])}`;

      const merged = parseAndMergeImportedSessions(current, backupWithBom);
      expect(merged.summary).toEqual({
        imported: 2,
        skipped: 1,
        renamedCollision: 1,
        invalid: 0,
      });
      expect(merged.sessions).toHaveLength(4);
      // Original 'dup_diff' MUST remain untouched
      expect(merged.sessions.find((s) => s.id === "dup_diff")?.title).toBe("Bản gốc trong máy");
      // Conflicting 'dup_diff' imported under new ID
      const renamedItem = merged.sessions.find((s) => s.id.startsWith("dup_diff-imported-"));
      expect(renamedItem?.title).toBe("Bản khác nội dung từ file backup");

      // Legacy raw ChatSession[] array also works
      const legacyMerged = parseAndMergeImportedSessions(
        [],
        JSON.stringify([incomingBrandNew])
      );
      expect(legacyMerged.summary.imported).toBe(1);
    });

    it("rejects invalid JSON, wrong schemaVersion, or secret-bearing JSON with zero state mutation", () => {
      const current = [makeSampleSession({ id: "safe_1" })];
      const before = JSON.stringify(current);

      expect(() => parseAndMergeImportedSessions(current, "{broken")).toThrow();
      expect(() =>
        parseAndMergeImportedSessions(current, JSON.stringify({ schemaVersion: 99, sessions: [] }))
      ).toThrow(/schemaVersion/);
      expect(() =>
        parseAndMergeImportedSessions(
          current,
          JSON.stringify({ schemaVersion: 1, apiKey: "leaked", sessions: [] })
        )
      ).toThrow(/apiKey/);
      expect(() =>
        parseAndMergeImportedSessions(current, JSON.stringify([{ bad: "entry" }]))
      ).toThrow();

      expect(JSON.stringify(current)).toBe(before);
    });
  });

  describe("K. Settings profile deletion deferred secret safety", () => {
    const twoProfileSettings: AppSettings = {
      activeMainProfileId: "p1",
      profiles: [
        {
          id: "p1",
          name: "OpenAI 1",
          kind: "openai-compatible",
          baseUrl: "https://api.openai.com/v1",
          model: "gpt-4.1-mini",
          apiMode: "chat_completions",
          secretRef: "profile:p1",
          supportsTemperature: false,
          supportsJsonMode: true,
          streaming: true,
        },
        {
          id: "p2",
          name: "Ollama",
          kind: "openai-compatible",
          baseUrl: "http://127.0.0.1:11434/v1",
          model: "qwen2.5:14b",
          apiMode: "chat_completions",
          secretRef: "",
          supportsTemperature: true,
          supportsJsonMode: true,
          streaming: true,
        },
      ],
    };

    it("does NOT delete secret when profile is removed in draft and user Cancels", () => {
      const deleteSecretFn = vi.fn(async () => {});
      const staged = stageProfileRemovalInDraft({
        draft: twoProfileSettings,
        pendingDeletedSecretRefs: [],
        targetProfile: twoProfileSettings.profiles[0],
      });

      expect(staged.draft.profiles.map((p) => p.id)).toEqual(["p2"]);
      expect(staged.pendingDeletedSecretRefs).toEqual(["profile:p1"]);
      // User clicks Cancel -> commitSettingsSaveWithDeferredSecrets is never called
      expect(deleteSecretFn).not.toHaveBeenCalled();
    });

    it("preserves secret if Save fails, and deletes secret ONLY after Save succeeds", async () => {
      const deleteSecretFn = vi.fn(async () => {});
      const staged = stageProfileRemovalInDraft({
        draft: twoProfileSettings,
        pendingDeletedSecretRefs: [],
        targetProfile: twoProfileSettings.profiles[0],
      });

      // Save fails -> secret MUST remain
      await expect(
        commitSettingsSaveWithDeferredSecrets({
          draft: staged.draft,
          pendingDeletedSecretRefs: staged.pendingDeletedSecretRefs,
          onSave: async () => {
            throw new Error("Disk write failed");
          },
          deleteSecretFn,
        })
      ).rejects.toThrow("Disk write failed");
      expect(deleteSecretFn).not.toHaveBeenCalled();

      // Save succeeds -> secret deleted once
      await commitSettingsSaveWithDeferredSecrets({
        draft: staged.draft,
        pendingDeletedSecretRefs: staged.pendingDeletedSecretRefs,
        onSave: async () => {},
        deleteSecretFn,
      });
      expect(deleteSecretFn).toHaveBeenCalledTimes(1);
      expect(deleteSecretFn).toHaveBeenCalledWith("profile:p1");
    });
  });
});
