import { BudgetFields } from "./UsagePanel";
import { useUiText } from "./i18n";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Check,
  Copy,
  Globe,
  KeyRound,
  Plus,
  RefreshCcw,
  ShieldCheck,
  Terminal,
  Trash2,
  Undo2,
  Wifi,
  X,
} from "lucide-react";
import {
  createModelAdapter,
  isCliProfileKind,
  providerKindBadge,
} from "../adapters/factory";
import { getExecutorCapabilities } from "../adapters/types";
import {
  checkCliTool,
  clearAisCache,
  cliCodexTurn,
  cliRunProcess,
  deleteSecret,
  getAppDataDir,
  hasSecret,
  httpJsonRequest,
  httpStreamRequest,
  setSecret,
} from "../bridge/tauriBridge";
import { DEFAULT_AIS_SETTINGS, DEFAULT_FALLBACK_SETTINGS } from "../hub/orchestrator";
import { stageProfileRemovalInDraft } from "../hub/persistence";
import type { AppSettings, ProviderProfile } from "../hub/types";
import {
  commitSettingsWithStagedSecrets,
  computeCredentialDisplayState,
  loadCredentialStatuses,
  pruneKeyDraftInputs,
  validateSettingsDraft,
  type CredentialStatusEntry,
  type SettingsSectionId,
  type StagedSecretChange,
} from "./settingsValidation";

interface Props {
  settings: AppSettings;
  onSave: (next: AppSettings) => Promise<void>;
  onLanguageChange: (language: "en" | "vi") => Promise<void>;
  onClose: () => void;
}

import { PRESETS } from "./providerPresets";

const SECTION_META: Array<{ id: SettingsSectionId; label: string }> = [
  { id: "hub", label: "1. Hub" },
  { id: "models", label: "2. Models" },
  { id: "ais", label: "3. AIS" },
  { id: "fallback", label: "4. Fallback" },
  { id: "credentials", label: "5. Credentials" },
];

export function SettingsModal({ settings, onSave, onLanguageChange, onClose }: Props) {
  const { t, owned } = useUiText();
  const [draft, setDraft] = useState<AppSettings>(() => ({
    ...structuredClone(settings),
    ais: { ...DEFAULT_AIS_SETTINGS, ...(settings.ais ?? {}) },
    fallback: { ...DEFAULT_FALLBACK_SETTINGS, ...(settings.fallback ?? {}) },
  }));
  const [activeSection, setActiveSection] = useState<SettingsSectionId>("models");
  const [selectedProfileId, setSelectedProfileId] = useState<string>(
    settings.activeMainProfileId || settings.profiles[0]?.id || ""
  );
  const [appDataDir, setAppDataDir] = useState<string>("");
  const [secretStatus, setSecretStatus] = useState<Record<string, CredentialStatusEntry>>({});
  const [stagedSecrets, setStagedSecrets] = useState<Record<string, StagedSecretChange>>({});
  const [keyDraftInputs, setKeyDraftInputs] = useState<Record<string, string>>({});
  const [aisStatusMessage, setAisStatusMessage] = useState("");
  const [testResult, setTestResult] = useState<{ ok: boolean; detail: string } | null>(null);
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [pendingDeletedSecretRefs, setPendingDeletedSecretRefs] = useState<string[]>([]);
  const [showValidationErrors, setShowValidationErrors] = useState(false);
  const [saveModalError, setSaveModalError] = useState<string | null>(null);

  const modalRef = useRef<HTMLDivElement | null>(null);
  const sectionRefs = useRef<Record<SettingsSectionId, HTMLDivElement | null>>({
    hub: null,
    models: null,
    ais: null,
    fallback: null,
    credentials: null,
  });
  const fieldRefs = useRef<Record<string, HTMLElement | null>>({});
  const pendingFocusFieldRef = useRef<string | null>(null);

  const selectedProfile = draft.profiles.find((p) => p.id === selectedProfileId) ?? null;
  const selectedIsCli = selectedProfile ? isCliProfileKind(selectedProfile.kind) : false;
  const selectedCaps = selectedProfile ? getExecutorCapabilities(selectedProfile) : null;
  const apiProfiles = draft.profiles.filter((p) => p.kind === "openai-compatible");
  const aisCfg = draft.ais ?? DEFAULT_AIS_SETTINGS;
  const fallbackCfg = draft.fallback ?? DEFAULT_FALLBACK_SETTINGS;

  const validation = useMemo(() => validateSettingsDraft(draft), [draft]);

  const errorsBySection = useMemo(() => {
    const counts: Record<SettingsSectionId, number> = {
      hub: 0,
      models: 0,
      ais: 0,
      fallback: 0,
      credentials: 0,
    };
    for (const err of validation.errors) {
      counts[err.section] += 1;
    }
    return counts;
  }, [validation.errors]);

  useEffect(() => {
    modalRef.current?.focus();
    getAppDataDir().then(setAppDataDir).catch(() => {});
  }, []);

  useEffect(() => {
    let active = true;
    const refs = new Set<string>();
    refs.add(aisCfg.braveSecretRef.trim() || DEFAULT_AIS_SETTINGS.braveSecretRef);
    for (const p of draft.profiles) {
      if (p.secretRef.trim()) refs.add(p.secretRef.trim());
    }
    void loadCredentialStatuses(Array.from(refs), hasSecret).then((entries) => {
      if (active) setSecretStatus(entries);
    });
    return () => {
      active = false;
    };
  }, [draft.profiles, aisCfg.braveSecretRef]);

  useEffect(() => {
    if (!pendingFocusFieldRef.current) return;
    const key = pendingFocusFieldRef.current;
    pendingFocusFieldRef.current = null;
    requestAnimationFrame(() => {
      const target = fieldRefs.current[key];
      if (target) {
        target.scrollIntoView({ behavior: "auto", block: "center" });
        target.focus();
      }
    });
  }, [activeSection, selectedProfileId, showValidationErrors]);

  const jumpToSection = (section: SettingsSectionId) => {
    setActiveSection(section);
    requestAnimationFrame(() => {
      sectionRefs.current[section]?.scrollIntoView({ behavior: "auto", block: "start" });
    });
  };

  const registerFieldRef = (key: string) => (el: HTMLElement | null) => {
    fieldRefs.current[key] = el;
  };

  const updateSelectedProfile = (patch: Partial<ProviderProfile>) => {
    if (!selectedProfile) return;
    setDraft((prev) => ({
      ...prev,
      profiles: prev.profiles.map((p) => (p.id === selectedProfile.id ? { ...p, ...patch } : p)),
    }));
  };

  const findExistingPreset = (presetKey: keyof typeof PRESETS): ProviderProfile | undefined => {
    const preset = PRESETS[presetKey];
    if (isCliProfileKind(preset.kind)) {
      return draft.profiles.find((p) => p.kind === preset.kind);
    }
    const targetUrl = preset.baseUrl.trim().replace(/\/+$/, "").toLowerCase();
    return draft.profiles.find(
      (p) =>
        p.kind === "openai-compatible" &&
        p.baseUrl.trim().replace(/\/+$/, "").toLowerCase() === targetUrl
    );
  };

  const addOrSelectPreset = (presetKey: keyof typeof PRESETS) => {
    const existing = findExistingPreset(presetKey);
    if (existing) {
      setSelectedProfileId(existing.id);
      setTestResult(null);
      return;
    }

    const { needsKey, ...preset } = PRESETS[presetKey];
    const id = `${presetKey}-${Date.now().toString(36)}`;
    const nextProfile: ProviderProfile = {
      id,
      secretRef: needsKey ? `profile:${id}` : "",
      ...preset,
    };
    setDraft((prev) => ({
      ...prev,
      activeMainProfileId: prev.activeMainProfileId || id,
      profiles: [...prev.profiles, nextProfile],
    }));
    setSelectedProfileId(id);
    setTestResult(null);
  };

  const duplicateSelectedProfile = () => {
    if (!selectedProfile) return;
    const id = `${selectedProfile.kind}-${Date.now().toString(36)}`;
    const needsKey = !isCliProfileKind(selectedProfile.kind) && Boolean(selectedProfile.secretRef);
    const copy: ProviderProfile = {
      ...selectedProfile,
      id,
      name: `${selectedProfile.name} (2)`,
      secretRef: needsKey ? `profile:${id}` : "",
    };
    setDraft((prev) => ({
      ...prev,
      profiles: [...prev.profiles, copy],
    }));
    setSelectedProfileId(id);
    setTestResult(null);
  };

  const removeProfile = (profile: ProviderProfile) => {
    const staged = stageProfileRemovalInDraft({
      draft,
      pendingDeletedSecretRefs,
      targetProfile: profile,
    });
    setDraft(staged.draft);
    setSelectedProfileId(staged.selectedProfileId);
    setPendingDeletedSecretRefs(staged.pendingDeletedSecretRefs);
    if (profile.secretRef.trim()) {
      setStagedSecrets((prev) => {
        const next = { ...prev };
        delete next[profile.secretRef.trim()];
        return next;
      });
    }
    setTestResult(null);
  };

  const stageSecretValue = (secretRef: string, val: string) => {
    const ref = secretRef.trim();
    if (!ref) return;
    setKeyDraftInputs((prev) => ({ ...prev, [ref]: val }));
    setStagedSecrets((prev) => {
      const next = { ...prev };
      if (val.trim()) {
        next[ref] = { action: "set", value: val.trim() };
      } else if (next[ref]?.action === "set") {
        delete next[ref];
      }
      return next;
    });
  };

  const stageSecretDeletion = (secretRef: string) => {
    const ref = secretRef.trim();
    if (!ref) return;
    setKeyDraftInputs((prev) => ({ ...prev, [ref]: "" }));
    setStagedSecrets((prev) => ({
      ...prev,
      [ref]: { action: "delete" },
    }));
  };

  const revertStagedSecret = (secretRef: string) => {
    const ref = secretRef.trim();
    if (!ref) return;
    setKeyDraftInputs((prev) => ({ ...prev, [ref]: "" }));
    setStagedSecrets((prev) => {
      const next = { ...prev };
      delete next[ref];
      return next;
    });
  };

  const runProfileConnectionTest = async (profile: ProviderProfile) => {
    setTesting(true);
    setTestResult(null);
    try {
      const adapter = createModelAdapter(profile, {
        http: { json: httpJsonRequest, stream: httpStreamRequest },
        cli: { checkTool: checkCliTool, runProcess: cliRunProcess, codexTurn: cliCodexTurn },
      });
      const res = await adapter.testConnection();
      setTestResult(res);
    } catch (err) {
      setTestResult({ ok: false, detail: err instanceof Error ? err.message : String(err) });
    } finally {
      setTesting(false);
    }
  };

  const handleTestConnection = async () => {
    if (!selectedProfile) return;
    if (selectedProfile.kind === "openai-compatible" && selectedProfile.secretRef) {
      const saved = settings.profiles.find((p) => p.id === selectedProfile.id);
      const savedBase = saved?.baseUrl.trim().replace(/\/+$/, "").toLowerCase() ?? "";
      const draftBase = selectedProfile.baseUrl.trim().replace(/\/+$/, "").toLowerCase();
      const stagedChange = stagedSecrets[selectedProfile.secretRef.trim()];
      if (
        !saved ||
        saved.secretRef !== selectedProfile.secretRef ||
        savedBase !== draftBase ||
        stagedChange
      ) {
        setTestResult({
          ok: false,
          detail:
            t("Kiểm tra (Test) dùng cấu hình đã lưu trên hệ thống. Hãy bấm 'Lưu & Kiểm tra' hoặc 'Lưu cài đặt' trước khi kiểm tra endpoint/khóa vừa chỉnh sửa."),
        });
        return;
      }
    }
    await runProfileConnectionTest(selectedProfile);
  };

  const persistAllSettings = async (closeAfterSuccess: boolean): Promise<AppSettings | null> => {
    setShowValidationErrors(true);
    setSaveModalError(null);

    if (!validation.valid) {
      const first = validation.errors[0];
      if (first) {
        if (first.profileId) {
          setSelectedProfileId(first.profileId);
        }
        pendingFocusFieldRef.current = first.fieldKey;
        setActiveSection(first.section);
        requestAnimationFrame(() => {
          sectionRefs.current[first.section]?.scrollIntoView({ behavior: "auto", block: "start" });
          const target = fieldRefs.current[first.fieldKey];
          if (target) {
            target.scrollIntoView({ behavior: "auto", block: "center" });
            target.focus();
          }
        });
      }
      return null;
    }

    setSaving(true);
    try {
      const {
        savedDraft,
        secretErrors,
        remainingStagedSecrets,
        remainingPendingDeletedSecretRefs,
        succeededSecretRefs,
      } = await commitSettingsWithStagedSecrets({
        draft,
        pendingDeletedSecretRefs,
        stagedSecrets,
        onSave,
        setSecretFn: setSecret,
        deleteSecretFn: deleteSecret,
      });

      // Clear plaintext draft secrets ONLY for operations that succeeded; retain failed operations for retry.
      setKeyDraftInputs((prev) => pruneKeyDraftInputs(prev, remainingStagedSecrets));
      setStagedSecrets(remainingStagedSecrets);
      setPendingDeletedSecretRefs(remainingPendingDeletedSecretRefs);

      const refreshedRefs = Array.from(
        new Set([
          ...succeededSecretRefs,
          ...Object.keys(remainingStagedSecrets),
          ...remainingPendingDeletedSecretRefs,
        ])
      );
      if (refreshedRefs.length > 0) {
        const refreshedEntries = await loadCredentialStatuses(refreshedRefs, hasSecret);
        setSecretStatus((prev) => ({ ...prev, ...refreshedEntries }));
      }

      if (secretErrors.length > 0) {
        setSaveModalError(
          t("Đã lưu cài đặt chung, nhưng gặp lỗi với Windows Credential Manager: {0}", secretErrors.join(" | "))
        );
        return null;
      }

      if (closeAfterSuccess) {
        onClose();
      }
      return savedDraft;
    } catch (err) {
      setSaveModalError(err instanceof Error ? err.message : String(err));
      return null;
    } finally {
      setSaving(false);
    }
  };

  const handleSaveAndTest = async () => {
    const saved = await persistAllSettings(false);
    if (!saved) return;
    const target =
      saved.profiles.find((p) => p.id === selectedProfileId) ?? saved.profiles[0] ?? null;
    if (target) {
      await runProfileConnectionTest(target);
    }
  };


  const handleClearAisCache = async () => {
    try {
      await clearAisCache();
      setAisStatusMessage(t("Đã xóa toàn bộ cache tìm kiếm & trang web của AIS."));
    } catch (err) {
      setAisStatusMessage(t("Lỗi xóa cache AIS: {0}", err instanceof Error ? err.message : String(err)));
    }
  };

  const renderFieldError = (fieldKey: string) => {
    const msg = showValidationErrors ? validation.fieldErrors[fieldKey] : undefined;
    if (!msg) return null;
    return (
      <div className="field-error" role="alert">
        {owned(msg)}
      </div>
    );
  };

  const renderCredBadge = (
    entry: CredentialStatusEntry | undefined,
    staged?: StagedSecretChange
  ) => {
    if (!entry && !staged) {
      return <span className="chip cred-badge-missing">{t("Đang kiểm tra khóa…")}</span>;
    }
    const info = computeCredentialDisplayState(entry?.status ?? "unknown", staged);
    const cls =
      info.state === "stored"
        ? "cred-badge-stored"
        : info.state === "deleting_on_save"
          ? "cred-badge-delete"
          : info.state === "unknown"
            ? "cred-badge-unknown"
            : info.state === "replacing" || info.state === "saving_new"
              ? "cred-badge-replacing"
              : "cred-badge-missing";
    return (
      <span className={`chip ${cls}`} title={entry?.error}>
        {owned(info.label)}
      </span>
    );
  };

  const braveRef = aisCfg.braveSecretRef.trim() || DEFAULT_AIS_SETTINGS.braveSecretRef;
  const stagedCount = Object.keys(stagedSecrets).length + pendingDeletedSecretRefs.length;

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        ref={modalRef}
        className="modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="settings-modal-title"
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <h2 id="settings-modal-title">{t("Cài đặt Central Hub & Provider")}</h2>
          <button
            type="button"
            className="icon-btn"
            onClick={onClose}
            title={t("Đóng Cài đặt (Esc)")}
            aria-label={t("Đóng Cài đặt")}
          >
            <X size={18} />
          </button>
        </div>

        <nav className="settings-nav" aria-label={t("Nhóm cài đặt")}>
          {SECTION_META.map((sec) => {
            const errCount = showValidationErrors ? errorsBySection[sec.id] : 0;
            return (
              <button
                key={sec.id}
                type="button"
                className={`settings-nav-btn ${activeSection === sec.id ? "active" : ""}`}
                onClick={() => jumpToSection(sec.id)}
              >
                <span>{owned(sec.label)}</span>
                {sec.id === "credentials" && stagedCount > 0 && (
                  <span className="settings-staged-pill" title={t("Có thay đổi khóa chờ Lưu")}>
                    {stagedCount}
                  </span>
                )}
                {errCount > 0 && (
                  <span className="settings-err-pill" title={t("{0} lỗi cần sửa", errCount)}>
                    {errCount}
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        <div className="modal-body">
          <label className="field-row">{t("Language")} <select aria-label={t("Language")} value={settings.uiLanguage ?? "en"} onChange={(e) => {
            const uiLanguage = e.target.value as "en" | "vi";
            setDraft((prev) => ({ ...prev, uiLanguage })); void onLanguageChange(uiLanguage);
          }}><option value="en">EN</option><option value="vi">VI</option></select></label>
          {/* 1. Hub */}
          <div
            className="section-card"
            ref={(el) => {
              sectionRefs.current.hub = el;
            }}
          >
            <h3>Central Hub</h3>
            <p>{t("Standalone information client. No Project folder required.")}</p>
            <div className="label-tiny">{" "}{t("Thư mục lưu cục bộ (ngoài Git):")}{" "}
              <code>{appDataDir || "%APPDATA%\\com.centralhub.app"}</code>
            </div>
          </div>

          {/* 2. Models */}
          <div
            className="section-card"
            ref={(el) => {
              sectionRefs.current.models = el;
            }}
          >
            <h3>{t("2. Models & Provider Profiles (API / CLI Subscription)")}</h3>
            {renderFieldError("profiles")}
            {renderFieldError("activeMainProfileId")}

            <div className="field-row" style={{ flexWrap: "wrap" }}>
              <span className="label-tiny">{t("API preset:")}</span>
              {(["openai", "openrouter", "kimi", "gemini", "ollama"] as const).map((key) => {
                const exists = Boolean(findExistingPreset(key));
                const label = PRESETS[key].name;
                return (
                  <button
                    key={key}
                    type="button"
                    className="btn btn-sm"
                    onClick={() => addOrSelectPreset(key)}
                    title={exists ? t("Đã có profile — bấm để chuyển tới") : t("Thêm mới profile")}
                  >
                    {exists ? <Check size={13} style={{ color: "var(--ok)" }} /> : <Plus size={13} />}{" "}
                    {label}
                  </button>
                );
              })}
              <span className="label-tiny" style={{ marginLeft: 4 }}>
                CLI:
              </span>
              {(["codex", "claude"] as const).map((key) => {
                const exists = Boolean(findExistingPreset(key));
                const label = key === "codex" ? "Codex CLI" : "Claude CLI";
                return (
                  <button
                    key={key}
                    type="button"
                    className="btn btn-sm"
                    onClick={() => addOrSelectPreset(key)}
                    title={exists ? t("Đã có profile — bấm để chuyển tới") : t("Thêm mới CLI profile")}
                  >
                    {exists ? (
                      <Check size={13} style={{ color: "var(--ok)" }} />
                    ) : (
                      <Terminal size={13} />
                    )}{" "}
                    {label}
                  </button>
                );
              })}
            </div>

            <div className="field-row" style={{ flexWrap: "wrap", paddingTop: 2 }}>
              {draft.profiles.map((p) => {
                const hasProfileErr =
                  showValidationErrors && validation.errors.some((e) => e.profileId === p.id);
                return (
                  <button
                    key={p.id}
                    type="button"
                    className={`btn btn-sm ${p.id === selectedProfileId ? "btn-primary" : ""}`}
                    onClick={() => {
                      setSelectedProfileId(p.id);
                      setTestResult(null);
                    }}
                  >
                    [{providerKindBadge(p.kind)}] {p.name || p.id}
                    {hasProfileErr && <span className="settings-err-dot" title={t("Profile có lỗi")} />}
                  </button>
                );
              })}
            </div>

            {selectedProfile && renderFieldError(`profile:${selectedProfile.id}:localBudget`)}
            {selectedProfile && <BudgetFields profile={selectedProfile} onChange={(profile) =>
              setDraft((prev) => ({ ...prev, profiles: prev.profiles.map((p) => p.id === profile.id ? profile : p) }))} />}
            {selectedProfile && selectedCaps && (
              <>
                <div className="field-row" style={{ flexWrap: "wrap", gap: 6 }}>
                  <span className="chip">{selectedCaps.networkBoundary}</span>
                  <span className="chip">
                    Streaming: {selectedCaps.supportsStreaming ? t("Bật") : t("Tắt")}
                  </span>
                  <span className="chip">
                    JSON Schema: {selectedCaps.supportsJsonSchema ? "Strict" : selectedCaps.supportsJsonMode ? "JSON Object" : "Prompt"}
                  </span>
                  <span className="chip">
                    Native Web Search: {selectedCaps.supportsNativeWebSearch ? t("Có") : t("Không")}
                  </span>
                  {!selectedIsCli && selectedProfile.secretRef.trim() && (
                    <>
                      {renderCredBadge(
                        secretStatus[selectedProfile.secretRef.trim()],
                        stagedSecrets[selectedProfile.secretRef.trim()]
                      )}
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => jumpToSection("credentials")}
                        title={t("Quản lý khóa tại mục 5. Credentials")}
                      >
                        <KeyRound size={12} />{" "}{t("Chỉnh khóa ở Credentials")}{" "}</button>
                    </>
                  )}
                </div>

                <div className="field-grid">
                  <div className="field">
                    <label>{t("Tên hiển thị")}</label>
                    <input
                      ref={registerFieldRef(`profile:${selectedProfile.id}:name`)}
                      className={
                        showValidationErrors &&
                        validation.fieldErrors[`profile:${selectedProfile.id}:name`]
                          ? "field-invalid"
                          : ""
                      }
                      value={selectedProfile.name}
                      onChange={(e) => updateSelectedProfile({ name: e.target.value })}
                    />
                    {renderFieldError(`profile:${selectedProfile.id}:name`)}
                  </div>
                  <div className="field">
                    <label>
                      {selectedIsCli ? t("Model ID (để trống = mặc định của CLI)") : "Model ID *"}
                    </label>
                    <input
                      ref={registerFieldRef(`profile:${selectedProfile.id}:model`)}
                      className={
                        showValidationErrors &&
                        validation.fieldErrors[`profile:${selectedProfile.id}:model`]
                          ? "field-invalid"
                          : ""
                      }
                      value={selectedProfile.model}
                      onChange={(e) => updateSelectedProfile({ model: e.target.value })}
                      placeholder={
                        selectedProfile.kind === "cli-claude"
                          ? t("sonnet / opus / haiku (hoặc để trống)")
                          : selectedProfile.kind === "cli-codex"
                            ? t("gpt-6.1-sol / o4-mini (hoặc để trống)")
                            : "gpt-4.1-mini / deepseek-chat / qwen2.5:14b"
                      }
                    />
                    {renderFieldError(`profile:${selectedProfile.id}:model`)}
                  </div>

                  {!selectedIsCli && (
                    <>
                      <div className="field">
                        <label>{t("Base URL (OpenAI-compatible) *")}</label>
                        <input
                          ref={registerFieldRef(`profile:${selectedProfile.id}:baseUrl`)}
                          className={
                            showValidationErrors &&
                            validation.fieldErrors[`profile:${selectedProfile.id}:baseUrl`]
                              ? "field-invalid"
                              : ""
                          }
                          value={selectedProfile.baseUrl}
                          onChange={(e) => updateSelectedProfile({ baseUrl: e.target.value })}
                          placeholder="https://api.openai.com/v1"
                        />
                        {renderFieldError(`profile:${selectedProfile.id}:baseUrl`)}
                      </div>
                      <div className="field">
                        <label>{t("Chuẩn gọi API")}</label>
                        <select
                          value={selectedProfile.apiMode}
                          onChange={(e) =>
                            updateSelectedProfile({
                              apiMode: e.target.value as ProviderProfile["apiMode"],
                            })
                          }
                        >
                          <option value="chat_completions">{" "}{t("Chat Completions (/v1/chat/completions — phổ quát)")}{" "}</option>
                          <option value="responses">OpenAI Responses (/v1/responses)</option>
                        </select>
                      </div>
                    </>
                  )}
                </div>

                {selectedIsCli ? (
                  <>
                    <div className="note-box">
                      <strong>{t("Chế độ gói thuê bao CLI (")}{providerKindBadge(selectedProfile.kind)}):</strong>{" "}{" "}{t("Không cần Base URL hay API key. Ứng dụng tự gỡ biến môi trường API key, chạy CLI trong thư mục tạm rỗng cô lập và giữ nguyên biên bảo mật trung tính.")}{" "}</div>
                    <div className="checkbox-row">
                      <label>
                        <input
                          type="checkbox"
                          checked={selectedProfile.streaming}
                          onChange={(e) => updateSelectedProfile({ streaming: e.target.checked })}
                        />{" "}{t("Streaming chữ trực tiếp")}{" "}</label>
                      <label>
                        <input
                          type="checkbox"
                          checked={selectedProfile.supportsJsonMode}
                          onChange={(e) =>
                            updateSelectedProfile({ supportsJsonMode: e.target.checked })
                          }
                        />{" "}{t("Structured model output")}{" "}</label>
                    </div>
                  </>
                ) : (
                  <div className="checkbox-row">
                    <label>
                      <input
                        type="checkbox"
                        checked={selectedProfile.streaming}
                        onChange={(e) => updateSelectedProfile({ streaming: e.target.checked })}
                      />{" "}{t("Streaming chữ trực tiếp")}{" "}</label>
                    <label>
                      <input
                        type="checkbox"
                        checked={selectedProfile.supportsTemperature}
                        onChange={(e) =>
                          updateSelectedProfile({ supportsTemperature: e.target.checked })
                        }
                      />{" "}{t("Hỗ trợ temperature")}{" "}</label>
                    <label>
                      <input
                        type="checkbox"
                        checked={selectedProfile.supportsJsonMode}
                        onChange={(e) =>
                          updateSelectedProfile({ supportsJsonMode: e.target.checked })
                        }
                      />{" "}{t("Hỗ trợ JSON mode")}{" "}</label>
                  </div>
                )}

                <div className="field-row" style={{ justifyContent: "space-between", flexWrap: "wrap" }}>
                  <div className="field-row" style={{ flexWrap: "wrap" }}>
                    <button
                      type="button"
                      className="btn"
                      disabled={testing || saving}
                      onClick={handleTestConnection}
                      title={t("Kiểm tra kết nối trên cấu hình đã lưu (Test không tự Save)")}
                    >
                      {selectedIsCli ? <Terminal size={14} /> : <Wifi size={14} />}{" "}
                      {testing
                        ? t("Đang kiểm tra…")
                        : selectedIsCli
                          ? t("Kiểm tra CLI (0 token)")
                          : t("Kiểm tra kết nối (Test)")}
                    </button>
                    <button
                      type="button"
                      className="btn"
                      disabled={testing || saving}
                      onClick={() => void handleSaveAndTest()}
                      title={t("Lưu toàn bộ bản nháp hợp lệ rồi kiểm tra kết nối profile này")}
                    >{" "}{t("Lưu & Kiểm tra")}{" "}</button>
                  </div>
                  <div className="field-row">
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={duplicateSelectedProfile}
                      title={t("Tạo thêm 1 profile khác model dựa trên profile hiện tại")}
                    >
                      <Copy size={13} />{" "}{t("Nhân bản")}{" "}</button>
                    <button
                      type="button"
                      className="btn btn-danger btn-sm"
                      disabled={draft.profiles.length <= 1}
                      title={
                        draft.profiles.length <= 1
                          ? t("Phải giữ lại ít nhất 1 profile")
                          : t("Xóa profile này khỏi bản nháp (xác nhận khi Lưu)")
                      }
                      onClick={() => removeProfile(selectedProfile)}
                    >
                      <Trash2 size={13} />{" "}{t("Xóa profile")}{" "}</button>
                  </div>
                </div>

                {testResult && (
                  <div
                    className="note-box"
                    style={{ color: testResult.ok ? "#86efac" : "#fca5a5" }}
                  >
                    {owned(testResult.detail)}
                  </div>
                )}
              </>
            )}
          </div>

          {/* 3. AIS */}
          <div
            className="section-card"
            ref={(el) => {
              sectionRefs.current.ais = el;
            }}
          >
            <h3 style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <Globe size={15} />{" "}{t("Search and source reading")}</h3>
            {renderFieldError("ais.timeBudgetSecs")}
            <label className="field-row">{t("AIS time budget (seconds)")}
              <input aria-label={t("AIS time budget (seconds)")} type="number" min="1" placeholder={t("Unlimited")} value={aisCfg.timeBudgetSecs ?? ""}
                onChange={(e) => setDraft((prev) => ({ ...prev, ais: { ...aisCfg, timeBudgetSecs: e.target.value ? Number(e.target.value) : null } }))} />
            </label>

            <p>{t("Search uses Brave; reading uses the native HTTP transport.")}</p>
            <div className="field-grid">
              <div className="field">
                <label>{t("Khóa Brave Search (quản lý ở Credentials)")}</label>
                <div className="field-row" style={{ flexWrap: "wrap" }}>
                  {renderCredBadge(secretStatus[braveRef], stagedSecrets[braveRef])}
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => jumpToSection("credentials")}
                  >
                    <KeyRound size={12} />{" "}{t("Chỉnh ở Credentials")}{" "}</button>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={handleClearAisCache}
                    title={t("Xóa cache tìm kiếm và trang web cục bộ của AIS")}
                  >
                    <RefreshCcw size={13} />{" "}{t("Xóa cache AIS")}{" "}</button>
                </div>
              </div>
            </div>

            {aisStatusMessage && <div className="label-tiny">{owned(aisStatusMessage)}</div>}
          </div>

          {/* 4. Fallback */}
          <div
            className="section-card"
            ref={(el) => {
              sectionRefs.current.fallback = el;
            }}
          >
            <h3>{t("4. Chính sách Fallback CLI → API")}</h3>

            <div className="checkbox-row">
              <label>
                <input
                  type="checkbox"
                  checked={fallbackCfg.enabled}
                  onChange={(e) =>
                    setDraft((prev) => ({
                      ...prev,
                      fallback: { ...fallbackCfg, enabled: e.target.checked },
                    }))
                  }
                />{" "}{t("Bật tự động chuyển sang API dự phòng khi CLI gặp lỗi hạn mức/rate-limit hợp lệ")}{" "}</label>
            </div>

            <div className="field">
              <label>{t("Profile API dự phòng (fallback.apiProfileId)")}</label>
              <select
                ref={registerFieldRef("fallback.apiProfileId")}
                disabled={!fallbackCfg.enabled}
                className={
                  showValidationErrors && validation.fieldErrors["fallback.apiProfileId"]
                    ? "field-invalid"
                    : ""
                }
                value={fallbackCfg.apiProfileId ?? ""}
                onChange={(e) =>
                  setDraft((prev) => ({
                    ...prev,
                    fallback: { ...fallbackCfg, apiProfileId: e.target.value || null },
                  }))
                }
              >
                <option value="">{t("Tự động chọn API profile đầu tiên")}</option>
                {apiProfiles.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} ({p.model || t("chưa đặt model")})
                  </option>
                ))}
              </select>
              {renderFieldError("fallback.apiProfileId")}
            </div>

            <div className="note-box">
              <strong>{t("Phạm vi fallback giữ nguyên:")}</strong>{" "}{t("Chỉ tự động chuyển từ CLI sang API khi gặp lỗi hạn mức/rate-limit (ví dụ HTTP 429 hoặc hết hạn mức phiên 5h). Không kích hoạt fallback cho lỗi schema, lỗi vi phạm ranh giới bảo mật, thiếu thực thi trước dispatch, hay khi người dùng bấm")}{" "}<strong>{t("Dừng")}</strong>{t(". Mọi lần fallback đều được ghi trung thực trong Trace.")}{" "}</div>
          </div>

          {/* 5. Credentials */}
          <div
            className="section-card"
            ref={(el) => {
              sectionRefs.current.credentials = el;
            }}
          >
            <h3 style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <KeyRound size={15} /> 5. Credentials (Windows Credential Manager)
            </h3>
            <div className="note-box">{" "}{t("Khóa API được nhập dạng ẩn (masked), không bao giờ hiển thị lại dạng chữ rõ từ Credential Manager. Mọi thao tác nhập khóa mới hoặc đánh dấu xóa khóa chỉ có hiệu lực sau khi bạn bấm")}{" "}<strong>{t("Lưu cài đặt")}</strong>{t("; bấm")}{" "}<strong>{t("Hủy")}</strong>{" "}{t("sẽ bỏ toàn bộ thay đổi chưa lưu.")}{" "}</div>

            {apiProfiles.length === 0 ? (
              <div className="note-box">{t("Chưa có profile OpenAI-compatible API nào.")}</div>
            ) : (
              apiProfiles.map((p) => {
                const ref = p.secretRef.trim();
                const refErrKey = `profile:${p.id}:secretRef`;
                const credEntry = ref ? secretStatus[ref] : undefined;
                const isStored = credEntry?.status === "stored";
                const staged = ref ? stagedSecrets[ref] : undefined;
                const inputVal = ref ? (keyDraftInputs[ref] ?? "") : "";
                return (
                  <div key={p.id} className="cred-card">
                    <div className="field-row" style={{ justifyContent: "space-between", flexWrap: "wrap" }}>
                      <div>
                        <strong>{p.name || p.id}</strong>{" "}
                        <span className="label-tiny">({p.baseUrl || t("chưa có URL")})</span>
                      </div>
                      {ref ? (
                        renderCredBadge(credEntry, staged)
                      ) : (
                        <span className="chip chip-muted">{t("Không dùng secretRef (cục bộ)")}</span>
                      )}
                    </div>

                    {ref && credEntry?.status === "unknown" && (
                      <div className="cred-read-error" role="status">{" "}{t("Không đọc được trạng thái khóa (")}<code>{ref}</code>)
                        {credEntry.error ? `: ${credEntry.error}` : "."}
                      </div>
                    )}

                    <div className="field-grid">
                      <div className="field">
                        <label>{t("Mã tham chiếu (secretRef)")}</label>
                        <input
                          ref={registerFieldRef(refErrKey)}
                          className={
                            showValidationErrors && validation.fieldErrors[refErrKey]
                              ? "field-invalid"
                              : ""
                          }
                          value={p.secretRef}
                          onChange={(e) => {
                            const val = e.target.value;
                            setDraft((prev) => ({
                              ...prev,
                              profiles: prev.profiles.map((item) =>
                                item.id === p.id ? { ...item, secretRef: val } : item
                              ),
                            }));
                          }}
                          placeholder={t("Ví dụ: profile:{0} (để trống nếu không cần auth)", p.id)}
                        />
                        {renderFieldError(refErrKey)}
                      </div>

                      <div className="field">
                        <label>{t("Nhập khóa mới (chỉ lưu khi bấm Lưu cài đặt)")}</label>
                        <div className="field-row">
                          <input
                            type="password"
                            autoComplete="new-password"
                            disabled={!ref}
                            value={inputVal}
                            onChange={(e) => stageSecretValue(ref, e.target.value)}
                            placeholder={
                              !ref
                                ? t("Đặt secretRef để gắn khóa")
                                : isStored
                                  ? t("Nhập khóa mới để thay thế…")
                                  : credEntry?.status === "unknown"
                                    ? t("Nhập khóa để ghi lại…")
                                    : t("Nhập API key mới…")
                            }
                          />
                          {isStored && ref && staged?.action !== "delete" && (
                            <button
                              type="button"
                              className="btn btn-danger btn-sm"
                              onClick={() => stageSecretDeletion(ref)}
                              title={t("Đánh dấu xóa khóa khi bấm Lưu cài đặt")}
                            >{" "}{t("Xóa khóa")}{" "}</button>
                          )}
                          {staged && ref && (
                            <button
                              type="button"
                              className="btn btn-sm"
                              onClick={() => revertStagedSecret(ref)}
                              title={t("Hoàn tác thay đổi khóa chưa lưu")}
                            >
                              <Undo2 size={12} />{" "}{t("Hoàn tác")}{" "}</button>
                          )}
                        </div>
                      </div>
                    </div>
                  </div>
                );
              })
            )}

            {/* Brave Search Credential */}
            {(() => {
              const braveEntry = secretStatus[braveRef];
              const braveStored = braveEntry?.status === "stored";
              return (
                <div className="cred-card">
                  <div className="field-row" style={{ justifyContent: "space-between", flexWrap: "wrap" }}>
                    <div>
                      <strong>{t("Brave Search API Key")}</strong>{" "}
                      <span className="label-tiny">{t("(Dùng cho SEARCH)")}</span>
                    </div>
                    {renderCredBadge(braveEntry, stagedSecrets[braveRef])}
                  </div>
                  {braveEntry?.status === "unknown" && (
                    <div className="cred-read-error" role="status">{" "}{t("Không đọc được trạng thái khóa (")}<code>{braveRef}</code>)
                      {braveEntry.error ? `: ${braveEntry.error}` : "."}
                    </div>
                  )}
                  <div className="field-grid">
                    <div className="field">
                      <label>{t("Mã tham chiếu Brave (ais.braveSecretRef)")}</label>
                      <input
                        ref={registerFieldRef("ais.braveSecretRef")}
                        className={
                          showValidationErrors && validation.fieldErrors["ais.braveSecretRef"]
                            ? "field-invalid"
                            : ""
                        }
                        value={aisCfg.braveSecretRef}
                        onChange={(e) =>
                          setDraft((prev) => ({
                            ...prev,
                            ais: { ...aisCfg, braveSecretRef: e.target.value },
                          }))
                        }
                        placeholder="ais:brave"
                      />
                      {renderFieldError("ais.braveSecretRef")}
                    </div>
                    <div className="field">
                      <label>{t("Nhập Brave API key mới (chỉ lưu khi bấm Lưu cài đặt)")}</label>
                      <div className="field-row">
                        <input
                          type="password"
                          autoComplete="new-password"
                          value={keyDraftInputs[braveRef] ?? ""}
                          onChange={(e) => stageSecretValue(braveRef, e.target.value)}
                          placeholder={
                            braveStored
                              ? t("Nhập khóa mới để thay thế…")
                              : braveEntry?.status === "unknown"
                                ? t("Nhập khóa để ghi lại…")
                                : t("Nhập khóa Brave để dùng SEARCH")
                          }
                        />
                        {braveStored && stagedSecrets[braveRef]?.action !== "delete" && (
                          <button
                            type="button"
                            className="btn btn-danger btn-sm"
                            onClick={() => stageSecretDeletion(braveRef)}
                          >{" "}{t("Xóa khóa")}{" "}</button>
                        )}
                        {stagedSecrets[braveRef] && (
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => revertStagedSecret(braveRef)}
                          >
                            <Undo2 size={12} />{" "}{t("Hoàn tác")}{" "}</button>
                        )}
                      </div>
                    </div>
                  </div>
                </div>
              );
            })()}

            {pendingDeletedSecretRefs.length > 0 && (
              <div className="note-box" style={{ color: "#fde68a" }}>{" "}{t("Khóa của profile đã xóa sẽ chỉ bị xóa khỏi Credential Manager khi bạn bấm")}{" "}
                <strong>{t("Lưu cài đặt")}</strong>: <code>{pendingDeletedSecretRefs.join(", ")}</code>
              </div>
            )}

            <div className="note-box" style={{ display: "flex", alignItems: "flex-start", gap: 8 }}>
              <ShieldCheck size={16} style={{ flexShrink: 0, marginTop: 2, color: "var(--ok)" }} />
              <div>
                <strong>{t("Ràng buộc bảo mật native:")}</strong>{" "}{t("Kiểm tra URL ở giao diện chỉ mang tính tiện ích; tầng Rust vẫn giữ quyền kiểm soát cuối cùng đối với ràng buộc")}{" "}
                <code>profileId + secretRef + endpoint</code>{" "}{t("và bảo vệ chống rò rỉ bí mật.")}{" "}</div>
            </div>
          </div>
        </div>

        {showValidationErrors && !validation.valid && (
          <div className="modal-error-banner" role="alert">
            <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: 1 }} />
            <span>{" "}{t("Có")}{" "}{validation.errors.length}{" "}{t("lỗi cấu hình cần sửa trước khi lưu:")}{" "}
              <strong>{validation.errors[0]?.message}</strong>
            </span>
          </div>
        )}

        {saveModalError && (
          <div className="modal-error-banner" role="alert">
            <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: 1 }} />
            <span>{t("Không thể lưu cài đặt:")}{" "}{owned(saveModalError)}</span>
          </div>
        )}

        <div className="modal-footer">
          <button type="button" className="btn" disabled={saving} onClick={onClose}>{" "}{t("Hủy")}{" "}</button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={saving}
            onClick={() => void persistAllSettings(true)}
          >
            {saving ? t("Đang lưu…") : t("Lưu cài đặt")}
          </button>
        </div>
      </div>
    </div>
  );
}
