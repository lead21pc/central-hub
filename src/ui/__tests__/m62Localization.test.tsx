import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { DEFAULT_APP_SETTINGS } from "../../hub/persistence";
import { makeUiText, UiLanguageContext, VI } from "../i18n";
import { applyTurnFailureToSessions, applyTurnCancelledToSessions } from "../../hub/chatInteraction";
import { createNewSession } from "../../hub/persistence";
import { EN } from "../uiCatalog";
import { SettingsModal } from "../SettingsModal";
import { PersistenceBanner } from "../PersistenceBanner";
import { MarkdownContent } from "../MarkdownContent";

describe("M6.2 UI translations", () => {
  it("creates localized app error notices without rewriting old conversation content", () => {
    const session = createNewSession();
    const failed = applyTurnFailureToSessions({ sessions: [session], targetSessionId: session.id, sentPrompt: "raw prompt", errMsg: "RAW_PROVIDER_ERROR", executionState: "not_executed", localizeNotice: makeUiText("en").owned });
    expect(failed[0].messages[0].content).toContain("Could not complete the turn");
    expect(failed[0].messages[0].content).toContain("Execution state: not_executed.");
    expect(failed[0].messages[0].content).toContain("RAW_PROVIDER_ERROR");
    const cancelled = applyTurnCancelledToSessions({ sessions: failed, targetSessionId: session.id, sentPrompt: "raw prompt", executionState: "execution_unknown", localizeNotice: makeUiText("en").owned });
    expect(cancelled[0].messages[1].content).toContain("Stopped by user.");
    expect(cancelled[0].messages[0]).toEqual(failed[0].messages[0]);
    expect(makeUiText("vi").owned("Could not save settings:")).toBe("Không thể lưu cài đặt:");
  });
  it("all catalog entries have English fallbacks and matching interpolation slots", () => {
    for (const [key, value] of Object.entries(EN)) {
      expect(value.trim(), key).not.toBe("");
      expect(value, key).not.toMatch(/[À-ỹ]/);
      const diagnostic = key.replace(/\{\d+\}/g, "ASCII_VALUE");
      expect(makeUiText("en").owned(diagnostic), key).not.toMatch(/[À-ỹ]/);
      expect(key.match(/\{\d+\}/g) ?? [], key).toEqual(value.match(/\{\d+\}/g) ?? []);
    }
    for (const key of Object.keys(VI)) expect(makeUiText("en").owned(key)).toBe(key);
    expect(makeUiText("en").owned("Profile ID 'raw-id' bị trùng lặp.")).toBe("Duplicate profile ID 'raw-id'.");
    expect(makeUiText("en").owned("RAW_PROVIDER_ERROR: giữ nguyên")).toBe("RAW_PROVIDER_ERROR: giữ nguyên");
  });
  // Specific historical diagnostics must not leak Vietnamese prefixes through generic slots.
  it.each([
    ["Gói 'OLD_PACKAGE' không tồn tại trong Root Catalog.", "Package 'OLD_PACKAGE' is missing from Root Catalog."],
    ["Lá OLD_LEAF không ở trạng thái ACTIVE (retired).", "Leaf OLD_LEAF is not ACTIVE (retired)."],
    ["Lá OLD_LEAF trỏ tới nguồn bị cấm: old/source.md.", "Leaf OLD_LEAF points to a forbidden source: old/source.md."],
    ["Không đọc được lá OLD_LEAF (old/source.md): missing", "Could not read leaf OLD_LEAF (old/source.md): missing"],
    ["Profile CLI cho AIS Native không tồn tại trong danh sách profile.", "AIS Native CLI profile is missing from the profile list."],
  ])("preserves historical diagnostic translation: %s", (vi, en) => {
    expect(makeUiText("en").owned(vi)).toBe(en);
    expect(makeUiText("en").owned(en)).toBe(en);
    expect(makeUiText("vi").owned(en)).toBe(vi);
    expect(makeUiText("vi").owned(vi)).toBe(vi);
  });
  it("renders English default and Vietnamese settings with raw identifiers untouched", () => {
    const settings = { ...DEFAULT_APP_SETTINGS, profiles: [{ ...DEFAULT_APP_SETTINGS.profiles[0], name: "CUSTOM_RAW_NAME" }] };
    const render = (language: "en" | "vi") => renderToStaticMarkup(<UiLanguageContext.Provider value={language}>
      <SettingsModal settings={settings} onSave={async () => {}} onClose={() => {}} onLanguageChange={async () => {}} />
    </UiLanguageContext.Provider>);
    const en = render("en"); const vi = render("vi");
    expect(en).toContain("Central Hub &amp; Provider Settings"); expect(en).toContain("Checking key…");
    expect(en).not.toMatch(/[ăâđêôơưĂÂĐÊÔƠƯ\u1EA0-\u1EF9]/); expect(vi).toContain("Lưu cài đặt");
    for (const html of [en, vi]) { expect(html).toContain("CUSTOM_RAW_NAME"); expect(html).toContain("gpt-4.1-mini"); }
    expect(en).toContain("Kimi"); expect(en).toContain("Gemini"); expect(en).not.toContain("DeepSeek");
  });
  it("translates persistence UI while leaving conversation content unchanged", () => {
    const content = "Nội dung nguyên bản — keep EXACT";
    for (const language of ["en", "vi"] as const) {
      const html = renderToStaticMarkup(<UiLanguageContext.Provider value={language}>
        <MarkdownContent content={content} onOpenExternalLink={() => {}} />
        <PersistenceBanner saveError="RAW_ERROR" retryingSave={false} recoveryNotices={[]} ioStatus={null}
          onRetrySave={() => {}} onDismissRecovery={() => {}} onDismissIoStatus={() => {}} />
      </UiLanguageContext.Provider>);
      expect(html).toContain(content); expect(html).toContain("RAW_ERROR");
      expect(html).toContain(language === "en" ? "Retry save" : "Thử lưu lại");
    }
  });
});
