import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { open, save } from "@tauri-apps/plugin-dialog";
import { pickExportFile, pickImportJsonFile } from "../../bridge/tauriBridge";
import { CodexCliAdapter } from "../../adapters/cliCodex";
import { ClaudeCliAdapter } from "../../adapters/cliClaude";
import type { CliTransport } from "../../adapters/cliShared";
import { OpenAICompatibleAdapter } from "../../adapters/openaiCompat";
import { classifyExecutionError, UserCancelledError } from "../../adapters/types";
import { isQuotaOrRateLimitError } from "../../adapters/fallback";
import { createNewSession, DEFAULT_APP_SETTINGS, loadInitialAppState, parseAndMergeImportedSessions } from "../../hub/persistence";
import { applyTurnFailureToSessions } from "../../hub/chatInteraction";
import { PersistenceBanner } from "../PersistenceBanner";
import { getExecutionStateDisplay } from "../traceSummary";
import { computeCredentialDisplayState } from "../settingsValidation";
import { makeUiText } from "../i18n";

vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(), save: vi.fn() }));

describe("English product diagnostics", () => {
  it.each(["codex", "claude"] as const)("reports missing %s without requiring an installed CLI", async (tool) => {
    const profile = { ...DEFAULT_APP_SETTINGS.profiles[0], kind: tool === "codex" ? "cli-codex" as const : "cli-claude" as const };
    const error = `'${tool}' was not found in the system PATH.`;
    const transport: CliTransport = {
      checkTool: async () => ({ available: false, path: "", version: "", error }),
      runProcess: vi.fn(), codexTurn: vi.fn(),
    };
    const adapter = tool === "codex" ? new CodexCliAdapter(profile, transport) : new ClaudeCliAdapter(profile, transport);
    const result = await adapter.testConnection();
    expect(result).toEqual({ ok: false, detail: error });
    expect(classifyExecutionError(new Error(error))).toBe("not_executed");
    const session = createNewSession();
    const failed = applyTurnFailureToSessions({ sessions: [session], targetSessionId: session.id, sentPrompt: "original request", errMsg: result.detail, executionState: "not_executed", localizeNotice: makeUiText().owned });
    expect(failed[0].messages[0].content).toContain(error);
    expect(failed[0].messages[0].content).not.toMatch(/[À-ỹ]/);
    expect(transport.runProcess).not.toHaveBeenCalled();
    expect(transport.codexTurn).not.toHaveBeenCalled();
  });

  it("keeps a missing-key API failure entirely English without a real provider", async () => {
    const adapter = new OpenAICompatibleAdapter(DEFAULT_APP_SETTINGS.profiles[0], {
      json: async () => ({ status: 401, body: '{"error":{"message":"Missing API key"}}' }),
      stream: vi.fn(),
    });
    await expect(adapter.complete({ instructions: "fixture", messages: [{ role: "user", content: "fixture" }] }))
      .rejects.toThrow("Request failed for OpenAI-compatible: HTTP 401: Missing API key");
  });

  it("uses English import/export dialog titles and rejects malformed JSON", async () => {
    vi.mocked(open).mockResolvedValue(null);
    vi.mocked(save).mockResolvedValue(null);
    await pickImportJsonFile();
    expect(open).toHaveBeenCalledWith(expect.objectContaining({ title: "Select conversation history backup (.json)" }));
    await pickExportFile("fixture.json", "json");
    expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ title: "Save conversation history backup (.json)" }));
    await pickExportFile("fixture.md", "md");
    expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ title: "Export conversation as Markdown (.md)" }));
    expect(() => parseAndMergeImportedSessions([], "{broken")).toThrow("Imported file is not valid JSON.");
  });

  it("renders recovery notices in default English while retaining Vietnamese conversation titles", async () => {
    const state = await loadInitialAppState({
      loadSettingsEnvelope: async () => ({ status: "quarantined_corrupt" }),
      loadSessionsEnvelope: async () => ({ status: "recovered_from_backup", raw: "[]" }),
    });
    expect(state.settings.uiLanguage).toBe("en");
    expect(state.sessions[0].title).toBe("New conversation");
    expect(createNewSession(undefined, "vi").title).toBe("Cuộc trò chuyện mới");
    const html = renderToStaticMarkup(<PersistenceBanner saveError={null} retryingSave={false}
      recoveryNotices={state.recoveryNotices} ioStatus={null} onRetrySave={() => {}}
      onDismissRecovery={() => {}} onDismissIoStatus={() => {}} />);
    expect(html).toContain("settings.json was corrupt and quarantined");
    expect(html).toContain("Restored sessions from sessions.json.bak");
    expect(html).not.toMatch(/[À-ỹ]/);
  });

  it.each([
    ["Codex CLI quá thời gian phản hồi (180s).", "Codex CLI timed out (180s).", "execution_unknown"],
    ["codex app-server đã đóng kết nối trước khi hoàn tất lượt.", "codex app-server closed the connection before completing the turn.", "execution_unknown"],
    ["Claude CLI kết thúc tiến trình nhưng thiếu sự kiện 'result' (trạng thái thực thi UNKNOWN).", "Claude CLI exited without a 'result' event (execution state UNKNOWN).", "execution_unknown"],
    ["Chặn chuyển hướng HTTP 307", "Blocked HTTP redirect 307", "executed_failed"],
    ["Từ chối gửi credential", "Refused to send credentials", "not_executed"],
    ["Chưa cấu hình Brave Search API key", "Brave Search API key is not configured", "not_executed"],
    ["Không tìm thấy 'codex' trong PATH hệ thống.", "'codex' was not found in the system PATH.", "not_executed"],
  ])("preserves classification for historical and current diagnostics: %s", (historical, current, state) => {
    for (const message of [historical, current]) expect(classifyExecutionError(new Error(message))).toBe(state);
  });

  it.each([
    "Provider returned invalid JSON.", "Blocked HTTP redirect 307", "Refused to send credentials",
    "'codex' was not found in the system PATH.", "CLI 'codex' is not allowed",
    "Claude CLI exited without a 'result' event (execution state UNKNOWN).", "Claude CLI returned no text content.",
    "Provider ended the stream without a valid terminal event (execution state UNKNOWN).",
  ])("does not treat an English protocol/security failure as a quota fallback: %s", (message) => {
    expect(isQuotaOrRateLimitError(new Error(`${message} 429 rate limit`))).toBe(false);
  });

  it("keeps Vietnamese translations reachable from normalized English helper output", () => {
    const vi = makeUiText("vi");
    expect(vi.owned(getExecutionStateDisplay("execution_unknown").label)).toBe("Không xác định trạng thái thực thi");
    expect(vi.owned(computeCredentialDisplayState("stored").label)).toBe("Đã lưu khóa");
  });

  it("keeps cancellation notices English and quota fallback eligible", () => {
    for (const state of ["not_executed", "execution_unknown"] as const) {
      const error = new UserCancelledError(state);
      expect(error.message).not.toMatch(/[À-ỹ]/);
      expect(classifyExecutionError(error)).toBe(state);
      expect(isQuotaOrRateLimitError(error)).toBe(false);
    }
    expect(isQuotaOrRateLimitError(new Error("429 rate limit"))).toBe(true);
  });
});
