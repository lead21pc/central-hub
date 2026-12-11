import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { createNewSession } from "../../hub/persistence";
import { startNewHistoryContext } from "../../hub/historyContext";
import { HistoryContextControls } from "../HistoryContextControls";
import { UiLanguageContext, makeUiText } from "../i18n";

describe("M6.3B3 history controls localization", () => {
  const s = createNewSession();
  s.messages = [{ id: "u1", role: "user", content: "RAW_MESSAGE", createdAt: s.createdAt },
    { id: "a1", role: "assistant", content: "RAW_ANSWER", createdAt: s.createdAt }];
  const render = (language: "en" | "vi", session = s, busy = false) => renderToStaticMarkup(
    <UiLanguageContext.Provider value={language}><HistoryContextControls session={session} busy={busy} onStart={() => {}} onFull={() => {}} /></UiLanguageContext.Provider>);
  it("uses English by default and renders EN/VI full and boundary controls", () => {
    const full = render("en"), boundary = render("en", startNewHistoryContext(s));
    expect(full).toContain("History context"); expect(full).toContain("Full"); expect(full).toContain("Start new model context");
    expect(full).not.toContain("Use full history"); expect(boundary).toContain("Since boundary"); expect(boundary).toContain("Use full history");
    expect(boundary).toContain("Earlier messages remain in this conversation");
    expect(render("vi", startNewHistoryContext(s))).toContain("Dùng toàn bộ lịch sử");
    expect(render("vi")).toContain("Bắt đầu ngữ cảnh model mới");
  });
  it("disables actions while busy and starting a boundary on an empty/incomplete session", () => {
    expect(render("en", startNewHistoryContext(s), true).match(/disabled=""/g)).toHaveLength(2);
    expect(render("en", createNewSession())).toContain('disabled=""');
    expect(render("en", { ...s, messages: s.messages.slice(0, 1) })).toContain('disabled=""');
  });
  it("surfaces localized invalid-boundary fallback and allows full-history restoration", () => {
    const invalid = { ...s, historyContextMode: "boundary" as const, contextBoundaryAfterMessageId: "missing" };
    expect(render("en", invalid)).toContain("Configured history boundary was invalid; full history was used.");
    expect(render("en", invalid)).toContain('role="alert"'); expect(render("vi", invalid)).toContain("Mốc ngữ cảnh không hợp lệ");
    expect(render("en", invalid)).toContain("Use full history");
    expect(makeUiText("vi").owned("Configured history boundary was invalid; full history was used.")).toContain("toàn bộ lịch sử");
  });
});
