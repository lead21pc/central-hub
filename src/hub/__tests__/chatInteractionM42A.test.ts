import { makeCurrentTrace } from "./fixtures/currentTrace";
import { describe, expect, it, vi } from "vitest";
import {
  applyTurnFailureToSessions,
  applyTurnSuccessToSessions,
  clearSessionDraft,
  computeAutoGrowHeight,
  copyTextToClipboard,
  dismissErrorMessageFromSession,
  extractCodeBlockText,
  extractCodeLanguage,
  findReusableEmptySession,
  getSessionDraft,
  isViewportNearBottom,
  resolveRetryPromptForError,
  setSessionDraft,
  shouldAutoFocusComposer,
  shouldSendOnComposerKeyDown,
  validateExternalUrl,
} from "../chatInteraction";
import {
  DEFAULT_APP_SETTINGS,
  normalizeChatSessions,
  PersistenceSaveTracker,
} from "../persistence";
import type { ChatMessage, ChatSession } from "../types";

function makeSession(id: string, messages: ChatMessage[] = []): ChatSession {
  return {
    id,
    title: `Session ${id}`,
    createdAt: "2026-12-03T04:00:00.000Z",
    updatedAt: "2026-12-03T04:00:00.000Z",
    messages,
  };
}

describe("M4.2A Chat, Message, Composer & Markdown UX", () => {
  describe("Copy & Code block extraction", () => {
    it("copies raw assistant text and returns clipboard error cleanly if copy fails", async () => {
      const written: string[] = [];
      const okRes = await copyTextToClipboard("Raw **markdown** `code`", async (val) => {
        written.push(val);
      });
      expect(okRes).toEqual({ ok: true });
      expect(written).toEqual(["Raw **markdown** `code`"]);

      const failRes = await copyTextToClipboard("hello", async () => {
        throw new Error("Clipboard denied");
      });
      expect(failRes.ok).toBe(false);
      if (!failRes.ok) {
        expect(failRes.error).toContain("Clipboard denied");
      }
    });

    it("extracts fenced code body without backticks, language labels, or trailing extra newline", () => {
      expect(extractCodeLanguage("language-python")).toBe("python");
      expect(extractCodeLanguage("language-ts")).toBe("ts");
      expect(extractCodeLanguage(undefined)).toBeNull();

      expect(extractCodeBlockText("const x = 1;\nconsole.log(x);\n")).toBe(
        "const x = 1;\nconsole.log(x);"
      );
      expect(extractCodeBlockText("plain text")).toBe("plain text");
    });
  });

  describe("Smart auto-scroll", () => {
    it("follows when near bottom, stops when scrolled upward, and resumes on return to bottom", () => {
      // At bottom (distance = 0 <= 120)
      expect(
        isViewportNearBottom({ scrollTop: 800, clientHeight: 400, scrollHeight: 1200 })
      ).toBe(true);

      // Slightly above bottom (distance = 100 <= 120)
      expect(
        isViewportNearBottom({ scrollTop: 700, clientHeight: 400, scrollHeight: 1200 })
      ).toBe(true);

      // User scrolled upward beyond threshold (distance = 350 > 120) -> stop forced scroll
      expect(
        isViewportNearBottom({ scrollTop: 450, clientHeight: 400, scrollHeight: 1200 })
      ).toBe(false);

      // User returns near bottom (distance = 40 <= 120) -> resume follow
      expect(
        isViewportNearBottom({ scrollTop: 760, clientHeight: 400, scrollHeight: 1200 })
      ).toBe(true);
    });
  });

  describe("Composer: IME guard, auto-grow, drafts per session & auto-focus", () => {
    it("handles Enter, Shift+Enter, and blocks IME composition Enter", () => {
      expect(shouldSendOnComposerKeyDown({ key: "Enter", shiftKey: false })).toBe(true);
      expect(shouldSendOnComposerKeyDown({ key: "Enter", shiftKey: true })).toBe(false);
      expect(
        shouldSendOnComposerKeyDown({ key: "Enter", shiftKey: false, isComposing: true })
      ).toBe(false);
      expect(shouldSendOnComposerKeyDown({ key: "Enter", shiftKey: false, keyCode: 229 })).toBe(
        false
      );
      expect(shouldSendOnComposerKeyDown({ key: "a", shiftKey: false })).toBe(false);
    });

    it("auto-grows compactly up to max height and switches to internal scroll beyond max", () => {
      expect(computeAutoGrowHeight(30, 46, 220)).toEqual({ heightPx: 46, overflowY: "hidden" });
      expect(computeAutoGrowHeight(120, 46, 220)).toEqual({ heightPx: 120, overflowY: "hidden" });
      expect(computeAutoGrowHeight(420, 46, 220)).toEqual({ heightPx: 220, overflowY: "auto" });
    });

    it("isolates drafts per session and clears only the sent session draft", () => {
      let drafts: Record<string, string> = {};
      drafts = setSessionDraft(drafts, "sA", "Draft cho phiên A");
      drafts = setSessionDraft(drafts, "sB", "Draft cho phiên B");

      expect(getSessionDraft(drafts, "sA")).toBe("Draft cho phiên A");
      expect(getSessionDraft(drafts, "sB")).toBe("Draft cho phiên B");

      // Send succeeds on sA -> clears ONLY sA, preserves sB
      drafts = clearSessionDraft(drafts, "sA");
      expect(getSessionDraft(drafts, "sA")).toBe("");
      expect(getSessionDraft(drafts, "sB")).toBe("Draft cho phiên B");

      // Empty session holding an unsent draft MUST NOT be reused as empty when creating New Chat
      const emptyWithDraft = makeSession("sB", []);
      expect(findReusableEmptySession([emptyWithDraft], drafts)).toBeUndefined();

      // Truly empty session (no messages AND no non-whitespace draft) IS still reusable
      const trulyEmpty = makeSession("sEmpty", []);
      expect(findReusableEmptySession([emptyWithDraft, trulyEmpty], drafts)?.id).toBe("sEmpty");
    });

    it("does not disrupt focus during modal, rename, delete confirm, filter input, or text selection", () => {
      expect(
        shouldAutoFocusComposer({
          showSettings: false,
          busy: false,
          renamingSessionId: null,
          deleteConfirmId: null,
          activeTagName: "BODY",
          hasTextSelection: false,
        })
      ).toBe(true);

      expect(
        shouldAutoFocusComposer({
          showSettings: true,
          busy: false,
          renamingSessionId: null,
          deleteConfirmId: null,
        })
      ).toBe(false);

      expect(
        shouldAutoFocusComposer({
          showSettings: false,
          busy: false,
          renamingSessionId: "s1",
          deleteConfirmId: null,
        })
      ).toBe(false);

      expect(
        shouldAutoFocusComposer({
          showSettings: false,
          busy: false,
          renamingSessionId: null,
          deleteConfirmId: null,
          activeTagName: "INPUT",
        })
      ).toBe(false);

      expect(
        shouldAutoFocusComposer({
          showSettings: false,
          busy: false,
          renamingSessionId: null,
          deleteConfirmId: null,
          hasTextSelection: true,
        })
      ).toBe(false);
    });
  });

  describe("Pending prompt, retry, reuse & dismiss error persistence", () => {
    it("commits exactly one user + one assistant message on success (no duplicate)", () => {
      const s1 = makeSession("s1");
      const userMsg: ChatMessage = {
        id: "u1",
        role: "user",
        content: "Phân tích kiến trúc",
        createdAt: "2026-12-03T04:01:00.000Z",
      };

      const afterSuccess = applyTurnSuccessToSessions({
        sessions: [s1],
        targetSessionId: "s1",
        userMsg,
        assistantAnswer: "Kết quả phân tích.",
        trace: makeCurrentTrace(),
        wasManuallyRenamed: false,
        nowIso: "2026-12-03T04:01:02.000Z",
      });

      expect(afterSuccess[0].messages).toHaveLength(2);
      expect(afterSuccess[0].messages.filter((m) => m.role === "user")).toHaveLength(1);
      expect(afterSuccess[0].messages[0].content).toBe("Phân tích kiến trúc");
      expect(afterSuccess[0].messages[1].content).toBe("Kết quả phân tích.");
    });

    it("records retryText & execution_unknown wording on failure while keeping error excluded from model history", () => {
      const s1 = makeSession("s1");
      const afterFail = applyTurnFailureToSessions({
        sessions: [s1],
        targetSessionId: "s1",
        sentPrompt: "Kiểm tra timeout",
        errMsg: "Stream truncated",
        executionState: "execution_unknown",
        nowIso: "2026-12-03T04:02:00.000Z",
      });

      expect(afterFail[0].messages).toHaveLength(1);
      const errEntry = afterFail[0].messages[0];
      expect(errEntry.error).toBe("Stream truncated");
      expect(errEntry.retryText).toBe("Kiểm tra timeout");
      expect(errEntry.executionState).toBe("execution_unknown");
      expect(errEntry.content).toContain("UNKNOWN");

      // Excluded from model history
      const modelHistory = afterFail[0].messages.filter((m) => !m.error);
      expect(modelHistory).toHaveLength(0);

      // Resolvable for Retry / Reuse and survives M4.1 normalize roundtrip
      expect(resolveRetryPromptForError(afterFail[0].messages, errEntry)).toBe("Kiểm tra timeout");
      const normalized = normalizeChatSessions(JSON.parse(JSON.stringify(afterFail)));
      expect(normalized.sessions[0].messages[0].retryText).toBe("Kiểm tra timeout");
      expect(normalized.sessions[0].messages[0].executionState).toBe("execution_unknown");

      // Retry creates a NEW attempt without rewriting the old error record
      const afterRetrySuccess = applyTurnSuccessToSessions({
        sessions: afterFail,
        targetSessionId: "s1",
        userMsg: {
          id: "u2",
          role: "user",
          content: "Kiểm tra timeout",
          createdAt: "2026-12-03T04:03:00.000Z",
        },
        assistantAnswer: "Thành công ở lượt mới.",
        trace: makeCurrentTrace(),
        wasManuallyRenamed: false,
        nowIso: "2026-12-03T04:03:02.000Z",
      });
      expect(afterRetrySuccess[0].messages).toHaveLength(3);
      expect(afterRetrySuccess[0].messages[0].error).toBe("Stream truncated");
      expect(afterRetrySuccess[0].messages[2].content).toBe("Thành công ở lượt mới.");
    });

    it("dismisses ONLY error messages and persists through M4.1 PersistenceSaveTracker", async () => {
      const okUser: ChatMessage = {
        id: "m_u",
        role: "user",
        content: "Xin chào",
        createdAt: "2026-12-03T04:00:00.000Z",
      };
      const okAssistant: ChatMessage = {
        id: "m_a",
        role: "assistant",
        content: "Chào bạn",
        createdAt: "2026-12-03T04:00:01.000Z",
      };
      const errMsg: ChatMessage = {
        id: "m_e",
        role: "assistant",
        content: "Lỗi mạng",
        createdAt: "2026-12-03T04:00:02.000Z",
        error: "HTTP 502",
        retryText: "Thử lại prompt",
      };
      const sessions = [makeSession("s1", [okUser, okAssistant, errMsg])];

      // Refuses to dismiss successful messages
      expect(dismissErrorMessageFromSession(sessions, "s1", "m_u").changed).toBe(false);
      expect(dismissErrorMessageFromSession(sessions, "s1", "m_a").changed).toBe(false);

      // Dismisses error message cleanly
      const dismissed = dismissErrorMessageFromSession(
        sessions,
        "s1",
        "m_e",
        "2026-12-03T04:05:00.000Z"
      );
      expect(dismissed.changed).toBe(true);
      expect(dismissed.sessions[0].messages.map((m) => m.id)).toEqual(["m_u", "m_a"]);

      // Persists through M4.1 PersistenceSaveTracker (surfaces error on failure, clears on retry)
      const tracker = new PersistenceSaveTracker(sessions, DEFAULT_APP_SETTINGS);
      const saveFn = vi.fn(async () => {});
      const ok = await tracker.saveSessionsTracked(dismissed.sessions, saveFn);
      expect(ok).toBe(true);
      expect(saveFn).toHaveBeenCalledTimes(1);
    });
  });

  describe("Safe external URL validation", () => {
    it("allows only http:// and https:// URLs and rejects unsafe schemes", () => {
      expect(validateExternalUrl("https://docs.python.org/3/")).toEqual({
        ok: true,
        url: "https://docs.python.org/3/",
      });
      expect(validateExternalUrl("http://127.0.0.1:8080/test")).toEqual({
        ok: true,
        url: "http://127.0.0.1:8080/test",
      });

      for (const bad of [
        "javascript:alert(1)",
        "file:///C:/Windows/win.ini",
        "data:text/html,<script>alert(1)</script>",
        "vbscript:msgbox(1)",
        "ms-msdt:/id",
        "",
        "https://example.com/\nnewline",
      ]) {
        expect(validateExternalUrl(bad).ok).toBe(false);
      }
    });
  });
});
