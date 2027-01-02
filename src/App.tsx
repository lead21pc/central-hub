import { makeUiText, UiLanguageContext } from "./ui/i18n";
import { AisTimer } from "./ui/AisTimer";
import { UsagePanel } from "./ui/UsagePanel";
import { assertLocalBudget, budgetStatus, EMPTY_LEDGER, parseUsageLedger, resolveLoadedUsageLedger, upsertUsage, type UsageLedger } from "./hub/usageLedger";
import { loadUsageLedgerEnvelope, saveUsageLedger } from "./bridge/tauriBridge";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Check,
  Copy,
  CornerUpLeft,
  PanelLeftOpen,
  RotateCcw,
  Send,
  Settings,
  Square,
  X,
} from "lucide-react";
import { createModelAdapter, providerKindBadge } from "./adapters/factory";
import {
  classifyExecutionError,
  ExecutionError,
  isUserCancelledError,
} from "./adapters/types";
import { createTauriAisTransport } from "./ais/tauriAisTransport";
import {
  checkCliTool,
  cliCodexTurn,
  cliRunProcess,
  httpJsonRequest,
  httpStreamRequest,
  loadSessionsEnvelope,
  loadSettingsEnvelope,
  openExternalUrl,
  pickExportFile,
  pickImportJsonFile,
  readImportFile,
  saveSessions,
  saveSettings,
  preserveSessionsCopy,
  writeExportFile,
} from "./bridge/tauriBridge";
import {
  applyTurnCancelledToSessions,
  applyTurnFailureToSessions,
  clearSessionDraft,
  COMPOSER_MAX_HEIGHT_PX,
  COMPOSER_MIN_HEIGHT_PX,
  computeAutoGrowHeight,
  copyTextToClipboard,
  dismissErrorMessageFromSession,
  finalizeResolvedTurnOutcome,
  findReusableEmptySession,
  getSessionDraft,
  isViewportNearBottom,
  resolveRetryPromptForError,
  restoreDraftIfEmpty,
  setSessionDraft,
  shouldAutoFocusComposer,
  shouldSendOnComposerKeyDown,
  validateExternalUrl,
  type PendingUserMessage,
} from "./hub/chatInteraction";
import { eligibleHistory, startNewHistoryContext, useFullHistory } from "./hub/historyContext";
import {
  DEFAULT_AIS_SETTINGS,
  DEFAULT_FALLBACK_SETTINGS,
  runCentralHubTurn,
} from "./hub/orchestrator";
import {
  createNewSession,
  DEFAULT_APP_SETTINGS,
  deleteSessionFromList,
  exportSessionsToJson,
  exportSessionToMarkdown,
  filterSessionsByTitle,
  loadInitialAppState,
  parseAndMergeImportedSessions,
  PersistenceSaveTracker,
  renameSessionInList,
  sortSessionsByUpdatedAtDesc,
  createSessionsGuard,
  createSettingsGuard,
  mergeSettingsChanges,
} from "./hub/persistence";
import type { AppSettings, ChatMessage, ChatSession, TurnPhase } from "./hub/types";
import { MarkdownContent } from "./ui/MarkdownContent";
import { PersistenceBanner, type IoStatusNotice } from "./ui/PersistenceBanner";
import { SessionSidebar } from "./ui/SessionSidebar";
import { SettingsModal } from "./ui/SettingsModal";
import { TracePanel } from "./ui/TracePanel";
import { HistoryContextControls } from "./ui/HistoryContextControls";
import { resolveGlobalShortcut } from "./ui/keyboardShortcuts";

function toSafeFilenameSlug(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/[\\/:*?"<>|]+/g, "-")
    .replace(/\s+/g, "-")
    .slice(0, 48)
    .replace(/^-+|-+$/g, "");
  return cleaned || "cuoc-tro-chuyen";
}

/**
 * Save the ledger without dropping records another tab added since it was loaded (the workbench
 * writes its own usage). Records are only ever added, so a merge by id is safe. If the saved file
 * cannot be parsed, the in-memory ledger is saved as before.
 */
async function saveMergedLedger(snapshot: UsageLedger, onMerged: (merged: UsageLedger) => void): Promise<void> {
  let toSave = snapshot;
  try {
    const saved = parseUsageLedger((await loadUsageLedgerEnvelope()).raw);
    if (saved.records.some((r) => !snapshot.records.some((x) => x.id === r.id))) {
      toSave = upsertUsage(saved, snapshot.records);
      if (snapshot.incompleteBefore && (!toSave.incompleteBefore || toSave.incompleteBefore < snapshot.incompleteBefore)) toSave.incompleteBefore = snapshot.incompleteBefore;
      onMerged(toSave);
    }
  } catch { /* unreadable saved ledger: keep the in-memory one */ }
  await saveUsageLedger(toSave);
}

export interface AppProps {
  /** Language chosen with the switch at the top right of the window. It wins over the saved setting. */
  uiLanguage?: "en" | "vi";
  onUiLanguageChange?: (language: "en" | "vi") => void;
}

export function App({ uiLanguage: languageOverride, onUiLanguageChange }: AppProps = {}) {
  const [settings, setSettings] = useState<AppSettings>(DEFAULT_APP_SETTINGS);
  const { t, owned } = makeUiText(settings.uiLanguage ?? "en");
  const [ledger, setLedger] = useState<UsageLedger>(EMPTY_LEDGER);
  const ledgerRef = useRef<UsageLedger>(EMPTY_LEDGER);
  const ledgerReadyRef = useRef(false);
  const [ledgerAvailable, setLedgerAvailable] = useState(false);
  const ledgerQueueRef = useRef<Promise<void>>(Promise.resolve());
  const [ledgerError, setLedgerError] = useState<string | null>(null);
  const [aisActiveAt, setAisActiveAt] = useState<number | null>(null);
  const persistLedger = () => {
    if (!ledgerReadyRef.current) return Promise.resolve();
    const snapshot = ledgerRef.current;
    ledgerQueueRef.current = ledgerQueueRef.current.then(() => saveMergedLedger(snapshot, (merged) => {
      ledgerRef.current = upsertUsage(ledgerRef.current, merged.records); setLedger(ledgerRef.current);
    })).then(
      () => setLedgerError(null), (error) => setLedgerError(String(error)));
    return ledgerQueueRef.current;
  };
  const loadLedger = async () => {
    try {
      const loaded = await loadUsageLedgerEnvelope();
      const resolved = resolveLoadedUsageLedger({
        envelope: loaded,
        inMemoryLedger: ledgerRef.current,
      });
      ledgerRef.current = resolved.ledger;
      setLedger(resolved.ledger);
      ledgerReadyRef.current = resolved.ready;
      setLedgerAvailable(resolved.ready);
      setLedgerError(null);
      if (resolved.shouldPersist) {
        await persistLedger();
      }
    } catch (error) {
      setLedgerError(String(error));
    }
  };
  useEffect(() => { void loadLedger(); }, []);
  useEffect(() => { document.documentElement.lang = settings.uiLanguage ?? "en"; }, [settings.uiLanguage]);

  const [sessions, setSessions] = useState<ChatSession[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string>("");
  const [initialLoaded, setInitialLoaded] = useState(false);

  const [draftsBySession, setDraftsBySession] = useState<Record<string, string>>({});
  const [pendingUserMessage, setPendingUserMessage] = useState<PendingUserMessage | null>(null);
  const [busy, setBusy] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [phaseText, setPhaseText] = useState("");
  const [streamingText, setStreamingText] = useState("");
  const [showSettings, setShowSettings] = useState(false);

  const [copiedMessageId, setCopiedMessageId] = useState<string | null>(null);
  const [linkOpenError, setLinkOpenError] = useState<string | null>(null);

  const [sidebarFilter, setSidebarFilter] = useState("");
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [renamingSessionId, setRenamingSessionId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [renameError, setRenameError] = useState<string | null>(null);
  const [deleteConfirmId, setDeleteConfirmId] = useState<string | null>(null);

  const [saveError, setSaveError] = useState<string | null>(null);
  const [retryingSave, setRetryingSave] = useState(false);
  const [recoveryNotices, setRecoveryNotices] = useState<string[]>([]);
  const [ioStatus, setIoStatus] = useState<IoStatusNotice | null>(null);

  const messagesContainerRef = useRef<HTMLElement | null>(null);
  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  const filterInputRef = useRef<HTMLInputElement | null>(null);
  const lastFocusBeforeModalRef = useRef<HTMLElement | null>(null);
  const autoFollowRef = useRef<boolean>(true);
  const isComposingRef = useRef<boolean>(false);
  const prevBusyRef = useRef<boolean>(false);
  const copyTimerRef = useRef<number | null>(null);
  const activeTurnControllerRef = useRef<AbortController | null>(null);
  const activeTurnIdRef = useRef<number>(0);

  const sessionsRef = useRef<ChatSession[]>([]);
  const settingsRef = useRef<AppSettings>(DEFAULT_APP_SETTINGS);
  const draftsRef = useRef<Record<string, string>>({});
  const saveTrackerRef = useRef<PersistenceSaveTracker>(
    new PersistenceSaveTracker([], DEFAULT_APP_SETTINGS)
  );
  const [historyGuard] = useState(
    () =>
      createSessionsGuard({
        load: loadSessionsEnvelope,
        preserveSessionsCopy,
        save: saveSessions,
        current: () => sessionsRef.current,
        adopt: (merged) => {
          sessionsRef.current = merged;
          saveTrackerRef.current.adoptSessions(merged);
          setSessions(merged);
          setRecoveryNotices((prev) => prev.filter((n) => !n.startsWith("Could not read sessions.json")));
        },
      })
  );
  const loadedSettingsRef = useRef<AppSettings>(DEFAULT_APP_SETTINGS);
  const [settingsGuard] = useState(
    () =>
      createSettingsGuard({
        load: loadSettingsEnvelope,
        save: saveSettings,
        base: () => loadedSettingsRef.current,
        current: () => settingsRef.current,
        adopt: (merged) => {
          settingsRef.current = merged;
          saveTrackerRef.current.adoptSettings(merged);
          setSettings(merged);
          setRecoveryNotices((prev) => prev.filter((n) => !n.startsWith("Could not read settings.json")));
        },
      })
  );
  /** What the open settings form started from, so saving it applies only the user's edits. */
  const settingsFormBaseRef = useRef<AppSettings>(DEFAULT_APP_SETTINGS);
  const manuallyRenamedIdsRef = useRef<Set<string>>(new Set());

  const activeSession = useMemo(
    () => sessions.find((s) => s.id === activeSessionId) ?? null,
    [sessions, activeSessionId]
  );

  const visibleSessions = useMemo(
    () => filterSessionsByTitle(sessions, sidebarFilter),
    [sessions, sidebarFilter]
  );

  const currentDraft = getSessionDraft(draftsBySession, activeSessionId);

  const updateDrafts = (updater: (prev: Record<string, string>) => Record<string, string>) => {
    const next = updater(draftsRef.current);
    draftsRef.current = next;
    setDraftsBySession(next);
  };

  const focusComposerIfSafe = (forceExplicit = false) => {
    if (!composerRef.current) return;
    if (!forceExplicit) {
      const hasSel =
        typeof window !== "undefined" && Boolean(window.getSelection()?.toString().trim());
      const activeTag =
        typeof document !== "undefined" ? document.activeElement?.tagName ?? null : null;
      if (
        !shouldAutoFocusComposer({
          showSettings,
          busy,
          renamingSessionId,
          deleteConfirmId,
          activeTagName: activeTag,
          hasTextSelection: hasSel,
        })
      ) {
        return;
      }
    }
    composerRef.current.focus();
  };

  const openSettingsModal = () => {
    if (busy || showSettings) return;
    if (typeof document !== "undefined" && document.activeElement instanceof HTMLElement) {
      lastFocusBeforeModalRef.current = document.activeElement;
    } else {
      lastFocusBeforeModalRef.current = null;
    }
    settingsFormBaseRef.current = settingsRef.current;
    setShowSettings(true);
  };

  const closeSettingsModal = () => {
    setShowSettings(false);
    requestAnimationFrame(() => {
      const prev = lastFocusBeforeModalRef.current;
      lastFocusBeforeModalRef.current = null;
      if (
        prev &&
        prev.isConnected &&
        !(prev as HTMLButtonElement).disabled
      ) {
        prev.focus();
        return;
      }
      focusComposerIfSafe(false);
    });
  };

  const commitSessionsState = async (nextSorted: ChatSession[]) => {
    sessionsRef.current = nextSorted;
    setSessions(nextSorted);
    await saveTrackerRef.current.saveSessionsTracked(nextSorted, historyGuard.write);
    setSaveError(saveTrackerRef.current.state.errorMessage);
  };

  const mutateAndPersistSessions = async (
    updater: (prev: ChatSession[]) => ChatSession[]
  ) => {
    const nextSorted = sortSessionsByUpdatedAtDesc(updater(sessionsRef.current));
    await commitSessionsState(nextSorted);
  };


  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    let active = true;
    (async () => {
      const loaded = await loadInitialAppState({
        loadSettingsEnvelope,
        loadSessionsEnvelope,
        preserveSessionsCopy,
      });
      if (!active) return;

      settingsRef.current = loaded.settings;
      loadedSettingsRef.current = loaded.settings;
      settingsGuard.setUnread(loaded.settingsUnread);
      sessionsRef.current = loaded.sessions;
      historyGuard.setUnread(loaded.sessionsUnread);
      saveTrackerRef.current.syncLoaded(
        loaded.sessions,
        loaded.settings,
        loaded.unpersistedRestore
      );

      setSettings(loaded.settings);
      setSessions(loaded.sessions);
      setActiveSessionId(loaded.activeSessionId);
      setRecoveryNotices(loaded.recoveryNotices);
      setSaveError(saveTrackerRef.current.state.errorMessage);
      setInitialLoaded(true);

    })();
    return () => {
      active = false;
    };
  }, []);

  // Smart auto-scroll: reset follow when switching sessions
  useEffect(() => {
    autoFollowRef.current = true;
    const el = messagesContainerRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [activeSessionId]);

  // Smart auto-scroll: follow streaming / new messages ONLY when user is near bottom
  useEffect(() => {
    const el = messagesContainerRef.current;
    if (!el || !autoFollowRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [activeSession?.messages.length, pendingUserMessage, streamingText, phaseText]);

  // Composer auto-grow bounded between min and max height
  useEffect(() => {
    const el = composerRef.current;
    if (!el) return;
    el.style.height = "auto";
    const { heightPx, overflowY } = computeAutoGrowHeight(
      el.scrollHeight,
      COMPOSER_MIN_HEIGHT_PX,
      COMPOSER_MAX_HEIGHT_PX
    );
    el.style.height = `${heightPx}px`;
    el.style.overflowY = overflowY;
  }, [currentDraft, activeSessionId]);

  // Scoped auto-focus on initial load complete & session switch/create
  useEffect(() => {
    if (!initialLoaded || !activeSessionId) return;
    focusComposerIfSafe(false);
  }, [initialLoaded, activeSessionId]);

  // Scoped auto-focus when a turn finishes (busy true -> false)
  useEffect(() => {
    if (prevBusyRef.current && !busy) {
      focusComposerIfSafe(false);
    }
    prevBusyRef.current = busy;
  }, [busy]);

  // Global desktop keyboard shortcuts & deterministic Escape precedence (M4.3)
  useEffect(() => {
    const onWindowKeyDown = (e: KeyboardEvent) => {
      const targetEl = e.target as HTMLElement | null;
      const action = resolveGlobalShortcut(
        {
          key: e.key,
          ctrlKey: e.ctrlKey,
          metaKey: e.metaKey,
          altKey: e.altKey,
          shiftKey: e.shiftKey,
          defaultPrevented: e.defaultPrevented,
          isComposing: e.isComposing || isComposingRef.current,
          targetTagName: targetEl?.tagName ?? null,
          targetIsContentEditable: Boolean(targetEl?.isContentEditable),
        },
        {
          busy,
          showSettings,
          renamingSessionId,
          deleteConfirmId,
        }
      );

      if (action === "noop") return;

      e.preventDefault();
      switch (action) {
        case "close_settings":
          closeSettingsModal();
          break;
        case "cancel_rename":
          handleCancelRename();
          break;
        case "cancel_delete_confirm":
          setDeleteConfirmId(null);
          break;
        case "open_settings":
          openSettingsModal();
          break;
        case "new_chat":
          handleNewChat();
          break;
        case "focus_filter":
          if (sidebarCollapsed) {
            setSidebarCollapsed(false);
            requestAnimationFrame(() => {
              filterInputRef.current?.focus();
              filterInputRef.current?.select();
            });
          } else {
            filterInputRef.current?.focus();
            filterInputRef.current?.select();
          }
          break;
      }
    };

    window.addEventListener("keydown", onWindowKeyDown);
    return () => window.removeEventListener("keydown", onWindowKeyDown);
  });

  const handleMessagesScroll = () => {
    const el = messagesContainerRef.current;
    if (!el) return;
    autoFollowRef.current = isViewportNearBottom({
      scrollTop: el.scrollTop,
      clientHeight: el.clientHeight,
      scrollHeight: el.scrollHeight,
    });
  };

  const handleSaveSettings = async (draft: AppSettings) => {
    await settingsGuard.ensureRead();
    const next = mergeSettingsChanges(settingsFormBaseRef.current, draft, settingsRef.current);
    await saveSettings(next);
    settingsFormBaseRef.current = draft;
    settingsRef.current = next;
    setSettings(next);
    saveTrackerRef.current.markSettingsSavedExternally(next);
    setSaveError(saveTrackerRef.current.state.errorMessage);
  };

  const handleQuickProfileChange = async (
    field: "activeMainProfileId",
    value: string
  ) => {
    const next: AppSettings = {
      ...settingsRef.current,
      [field]: value,
    };
    settingsRef.current = next;
    setSettings(next);
    await saveTrackerRef.current.saveSettingsTracked(next, settingsGuard.write);
    setSaveError(saveTrackerRef.current.state.errorMessage);
  };

  const handleRetrySave = async () => {
    setRetryingSave(true);
    try {
      await saveTrackerRef.current.retryPending({
        saveSessions: historyGuard.write,
        saveSettings: settingsGuard.write,
      });
      setSaveError(saveTrackerRef.current.state.errorMessage);
    } finally {
      setRetryingSave(false);
    }
  };

  const handleNewChat = () => {
    setRenamingSessionId(null);
    setRenameError(null);
    setDeleteConfirmId(null);

    const current = sessionsRef.current;
    const existingEmpty = findReusableEmptySession(current, draftsRef.current);
    if (existingEmpty) {
      if (
        sidebarFilter &&
        !existingEmpty.title.toLowerCase().includes(sidebarFilter.trim().toLowerCase())
      ) {
        setSidebarFilter("");
      }
      setActiveSessionId(existingEmpty.id);
      return;
    }
    const fresh = createNewSession(undefined, settings.uiLanguage ?? "en");
    if (sidebarFilter && !fresh.title.toLowerCase().includes(sidebarFilter.trim().toLowerCase())) {
      setSidebarFilter("");
    }
    setActiveSessionId(fresh.id);
    void mutateAndPersistSessions((prev) => [fresh, ...prev]);
  };

  const handleSelectSession = (id: string) => {
    setRenamingSessionId(null);
    setRenameError(null);
    setDeleteConfirmId(null);
    setActiveSessionId(id);
  };

  const handleStartRename = (session: ChatSession) => {
    setDeleteConfirmId(null);
    setRenamingSessionId(session.id);
    setRenameDraft(session.title);
    setRenameError(null);
  };

  const handleConfirmRename = () => {
    if (!renamingSessionId) return;
    const res = renameSessionInList(sessionsRef.current, renamingSessionId, renameDraft);
    if (!res.ok) {
      setRenameError(res.error);
      return;
    }
    manuallyRenamedIdsRef.current.add(renamingSessionId);
    setRenamingSessionId(null);
    setRenameDraft("");
    setRenameError(null);
    void commitSessionsState(res.sessions);
  };

  const handleCancelRename = () => {
    setRenamingSessionId(null);
    setRenameDraft("");
    setRenameError(null);
  };

  const handleRequestDelete = (id: string) => {
    setRenamingSessionId(null);
    setRenameError(null);
    setDeleteConfirmId(id);
  };

  const handleConfirmDelete = (id: string) => {
    setDeleteConfirmId(null);
    manuallyRenamedIdsRef.current.delete(id);
    updateDrafts((prev) => clearSessionDraft(prev, id));
    const res = deleteSessionFromList(sessionsRef.current, id, activeSessionId, undefined, settings.uiLanguage ?? "en");
    setActiveSessionId(res.activeSessionId);
    void commitSessionsState(res.sessions);
  };

  const handleExportActiveMarkdown = async () => {
    if (!activeSession) return;
    try {
      const fileName = `${toSafeFilenameSlug(activeSession.title)}.md`;
      const path = await pickExportFile(fileName, "md");
      if (!path) return;
      const md = exportSessionToMarkdown(activeSession);
      await writeExportFile(path, md);
      setIoStatus({
        ok: true,
        message: t("Đã xuất cuộc trò chuyện ra Markdown: {0}", path),
      });
    } catch (err) {
      setIoStatus({
        ok: false,
        message: t("Lỗi xuất Markdown: {0}", err instanceof Error ? err.message : String(err)),
      });
    }
  };

  const handleExportActiveJson = async () => {
    if (!activeSession) return;
    try {
      const fileName = `${toSafeFilenameSlug(activeSession.title)}.json`;
      const path = await pickExportFile(fileName, "json");
      if (!path) return;
      const jsonText = exportSessionsToJson([activeSession]);
      await writeExportFile(path, jsonText);
      setIoStatus({
        ok: true,
        message: t("Đã xuất cuộc trò chuyện ra JSON: {0}", path),
      });
    } catch (err) {
      setIoStatus({
        ok: false,
        message: t("Lỗi xuất JSON: {0}", err instanceof Error ? err.message : String(err)),
      });
    }
  };

  const handleExportAllJson = async () => {
    try {
      const dateTag = new Date().toISOString().slice(0, 10);
      const path = await pickExportFile(`central-hub-sessions-${dateTag}.json`, "json");
      if (!path) return;
      const jsonText = exportSessionsToJson(sessionsRef.current);
      await writeExportFile(path, jsonText);
      setIoStatus({
        ok: true,
        message: t("Đã sao lưu {0} cuộc trò chuyện ra JSON: {1}", sessionsRef.current.length, path),
      });
    } catch (err) {
      setIoStatus({
        ok: false,
        message: t("Lỗi sao lưu JSON: {0}", err instanceof Error ? err.message : String(err)),
      });
    }
  };

  const handleImportJson = async () => {
    try {
      const path = await pickImportJsonFile();
      if (!path) return;
      const rawText = await readImportFile(path);
      const merged = parseAndMergeImportedSessions(sessionsRef.current, rawText);
      if (!activeSessionId || !merged.sessions.some((s) => s.id === activeSessionId)) {
        setActiveSessionId(merged.sessions[0]?.id ?? "");
      }
      await commitSessionsState(merged.sessions);
      const s = merged.summary;
      setIoStatus({
        ok: true,
        message: t("Nhập JSON hoàn tất: đã thêm {0}, bỏ qua {1} bản trùng, đổi ID {2} bản xung đột, bỏ qua {3} mục không hợp lệ.", s.imported, s.skipped, s.renamedCollision, s.invalid),
      });
    } catch (err) {
      setIoStatus({
        ok: false,
        message: t("Không thể nhập tệp sao lưu JSON (dữ liệu hiện tại được giữ nguyên): {0}", err instanceof Error ? err.message : String(err)),
      });
    }
  };

  const handleCopyAssistantMessage = async (msg: ChatMessage) => {
    const res = await copyTextToClipboard(msg.content);
    if (!res.ok) {
      setLinkOpenError(t("Không thể sao chép nội dung: {0}", res.error));
      return;
    }
    setCopiedMessageId(msg.id);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      setCopiedMessageId(null);
      copyTimerRef.current = null;
    }, 1800);
  };

  const handleReusePrompt = (promptText: string) => {
    if (!activeSessionId) return;
    updateDrafts((prev) => setSessionDraft(prev, activeSessionId, promptText));
    window.requestAnimationFrame(() => {
      focusComposerIfSafe(true);
      const el = composerRef.current;
      if (el) {
        const len = el.value.length;
        el.setSelectionRange(len, len);
      }
    });
  };

  const handleDismissErrorMessage = (msgId: string) => {
    if (!activeSessionId || busy) return;
    const res = dismissErrorMessageFromSession(
      sessionsRef.current,
      activeSessionId,
      msgId,
      new Date().toISOString()
    );
    if (res.changed) {
      void commitSessionsState(res.sessions);
    }
  };

  const handleOpenExternalLink = async (rawHref: string) => {
    const check = validateExternalUrl(rawHref);
    if (!check.ok) {
      setLinkOpenError(check.error);
      return;
    }
    try {
      setLinkOpenError(null);
      await openExternalUrl(check.url);
    } catch (err) {
      setLinkOpenError(
        t("Không thể mở liên kết ngoài ({0}): {1}", check.url, err instanceof Error ? err.message : String(err))
      );
    }
  };

  const handleLanguageChange = async (uiLanguage: "en" | "vi") => {
    onUiLanguageChange?.(uiLanguage);
    if (settingsRef.current.uiLanguage === uiLanguage) return;
    const next = { ...settingsRef.current, uiLanguage };
    settingsRef.current = next; setSettings(next);
    await saveTrackerRef.current.saveSettingsTracked(next, settingsGuard.write);
    setSaveError(saveTrackerRef.current.state.errorMessage);
  };

  // The window-level switch sets the language; save it once the saved settings have loaded.
  useEffect(() => {
    if (!initialLoaded || !languageOverride || languageOverride === settingsRef.current.uiLanguage) return;
    void handleLanguageChange(languageOverride);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialLoaded, languageOverride]);

  const handleStop = () => {
    if (!busy || stopping) return;
    setStopping(true);
    setPhaseText("Đang dừng lượt hiện tại…");
    setAisActiveAt(null);
    activeTurnControllerRef.current?.abort();
  };

  const handleHistoryContext = async (start: boolean) => {
    if (busy || !activeSession) return;
    const sessionId = activeSession.id;
    await mutateAndPersistSessions((prev) => prev.map((session) => session.id === sessionId
      ? (start ? startNewHistoryContext(session) : useFullHistory(session)) : session));
  };

  const handleSend = async (overridePrompt?: string) => {
    if (busy || !activeSession) return;
    const targetSessionId = activeSession.id;
    const rawPrompt = overridePrompt ?? getSessionDraft(draftsRef.current, targetSessionId);
    const trimmed = rawPrompt.trim();
    if (!trimmed) return;

    const mainProfile =
      settings.profiles.find((p) => p.id === settings.activeMainProfileId) ??
      settings.profiles[0];

    if (!mainProfile) {
      openSettingsModal();
      return;
    }

    const transports = {
      http: { json: httpJsonRequest, stream: httpStreamRequest },
      cli: { checkTool: checkCliTool, runProcess: cliRunProcess, codexTurn: cliCodexTurn },
    };
    const mainAdapter = createModelAdapter(mainProfile, transports);

    const aisCfg = { ...DEFAULT_AIS_SETTINGS, ...(settings.ais ?? {}) };
    const fallbackCfg = { ...DEFAULT_FALLBACK_SETTINGS, ...(settings.fallback ?? {}) };

    // Fallback sends the conversation to another provider, so only a profile the user chose qualifies.
    const fallbackApiProfile = settings.profiles.find(
      (p) => p.id === fallbackCfg.apiProfileId && p.kind === "openai-compatible"
    );
    const fallbackApiAdapter = fallbackApiProfile
      ? createModelAdapter(fallbackApiProfile, transports)
      : null;


    const priorHistory = eligibleHistory(activeSession.messages);

    const startedIso = new Date().toISOString();
    const userMsg: ChatMessage = {
      id: `m_${Date.now()}_u`,
      role: "user",
      content: rawPrompt,
      createdAt: startedIso,
    };

    const controller = new AbortController();
    const turnId = crypto.randomUUID();
    const turnSequence = activeTurnIdRef.current + 1;
    activeTurnIdRef.current = turnSequence;
    activeTurnControllerRef.current = controller;
    let finalized = false;

    // Show user prompt immediately as ephemeral pending bubble and avoid duplicate text in composer
    const existingDraft = getSessionDraft(draftsRef.current, targetSessionId);
    if (overridePrompt === undefined || existingDraft.trim() === trimmed) {
      updateDrafts((prev) => clearSessionDraft(prev, targetSessionId));
    }
    autoFollowRef.current = true;
    setPendingUserMessage({
      sessionId: targetSessionId,
      content: rawPrompt,
      createdAt: startedIso,
    });
    setBusy(true);
    setStopping(false);
    setStreamingText("");
    setPhaseText("Đang khởi chạy lượt Central Hub…");

    try {
      const result = await runCentralHubTurn({
        turnId,
        onUsageRecords: (records) => {
          const next = upsertUsage(ledgerRef.current, records.map((r) => ({ ...r, sessionId: targetSessionId })));
          ledgerRef.current = next; setLedger(next);
          void persistLedger();
        },
        beforeDispatch: (profile) => {
          if (ledgerReadyRef.current) assertLocalBudget(profile, ledgerRef.current);
        },
        onAisActivity: (startedAt) => {
          if (turnSequence === activeTurnIdRef.current) setAisActiveAt(startedAt);
        },
        history: priorHistory,
        historyContext: activeSession,
        userText: rawPrompt,
        mainAdapter,
        fallbackApiAdapter,
        aisSettings: aisCfg,
        fallbackSettings: fallbackCfg,
        aisTransport: createTauriAisTransport(turnId),
        signal: controller.signal,
        onPhase: (_phase: TurnPhase, _detail: string) => {
          if (finalized || turnSequence !== activeTurnIdRef.current || controller.signal.aborted) return;
          const labels = { loading_hub: "Loading Hub…", parsing_directives: "Parsing directives…", routing: "Evaluating request…", ais_running: "AIS running…", generating: "Generating…", done: "Done", error: "Error" } as const;
          setPhaseText(labels[_phase]);
        },
        onDelta: (delta: string) => {
          if (finalized || turnSequence !== activeTurnIdRef.current || controller.signal.aborted) return;
          setStreamingText((prev) => prev + delta);
        },
      });

      if (finalized || turnSequence !== activeTurnIdRef.current) return;
      finalized = true;

      setPendingUserMessage(null);
      setStreamingText("");
      setPhaseText("");

      const wasStoppedBeforeAcceptance = controller.signal.aborted;
      if (wasStoppedBeforeAcceptance) {
        updateDrafts((prev) => restoreDraftIfEmpty(prev, targetSessionId, rawPrompt));
      }

      await mutateAndPersistSessions((prev) => {
        const resolved = finalizeResolvedTurnOutcome({
          localizeNotice: (source) => makeUiText(settingsRef.current.uiLanguage ?? "en").owned(source),
          signalAborted: wasStoppedBeforeAcceptance,
          sessions: prev,
          drafts: draftsRef.current,
          targetSessionId,
          userMsg,
          assistantAnswer: result.answer,
          trace: result.trace,
          wasManuallyRenamed: manuallyRenamedIdsRef.current.has(targetSessionId),
        });
        return resolved.sessions;
      });
    } catch (err) {
      if (finalized || turnSequence !== activeTurnIdRef.current) return;
      finalized = true;

      setPendingUserMessage(null);
      setStreamingText("");
      setPhaseText("");
      // Restore prompt only if user has not entered a newer draft in this session
      updateDrafts((prev) => restoreDraftIfEmpty(prev, targetSessionId, rawPrompt));

      if (isUserCancelledError(err)) {
        const cancelState: "not_executed" | "execution_unknown" =
          err.executionState === "not_executed" ? "not_executed" : "execution_unknown";
        await mutateAndPersistSessions((prev) =>
          applyTurnCancelledToSessions({
            localizeNotice: (source) => makeUiText(settingsRef.current.uiLanguage ?? "en").owned(source),
            sessions: prev,
            targetSessionId,
            sentPrompt: rawPrompt,
            executionState: cancelState,
            detail: err.message,
            partialTrace: err.partialTrace,
          })
        );
      } else {
        const errMsg = err instanceof Error ? err.message : String(err);
        const execState = classifyExecutionError(err);

        await mutateAndPersistSessions((prev) =>
          applyTurnFailureToSessions({
            localizeNotice: (source) => makeUiText(settingsRef.current.uiLanguage ?? "en").owned(source),
            sessions: prev,
            targetSessionId,
            sentPrompt: rawPrompt,
            errMsg,
            executionState: execState,
            partialTrace: err instanceof ExecutionError ? err.partialTrace : undefined,
          })
        );
      }
    } finally {
      if (turnSequence === activeTurnIdRef.current) {
        activeTurnControllerRef.current = null;
        setAisActiveAt(null);
        setStopping(false);
        setBusy(false);
      }
    }
  };


  const showPendingHere =
    pendingUserMessage !== null && pendingUserMessage.sessionId === activeSessionId;

  return (
    <UiLanguageContext.Provider value={settings.uiLanguage ?? "en"}>
    <div className={`layout ${sidebarCollapsed ? "layout-collapsed" : ""}`}>
      {!sidebarCollapsed && (
        <SessionSidebar
          sessions={visibleSessions}
          activeSessionId={activeSessionId}
          busy={busy}
          filter={sidebarFilter}
          filterInputRef={filterInputRef}
          renamingSessionId={renamingSessionId}
          renameDraft={renameDraft}
          renameError={renameError}
          deleteConfirmId={deleteConfirmId}
          onCollapse={() => setSidebarCollapsed(true)}
          onNewChat={handleNewChat}
          onFilterChange={setSidebarFilter}
          onSelectSession={handleSelectSession}
          onStartRename={handleStartRename}
          onRenameDraftChange={(val) => {
            setRenameDraft(val);
            if (renameError) setRenameError(null);
          }}
          onConfirmRename={handleConfirmRename}
          onCancelRename={handleCancelRename}
          onRequestDelete={handleRequestDelete}
          onConfirmDelete={handleConfirmDelete}
          onCancelDelete={() => setDeleteConfirmId(null)}
          onExportActiveMarkdown={() => void handleExportActiveMarkdown()}
          onExportActiveJson={() => void handleExportActiveJson()}
          onExportAllJson={() => void handleExportAllJson()}
          onImportJson={() => void handleImportJson()}
        />
      )}

      <main className="main">
        <header className="topbar">
          <div className="topbar-group">
            {sidebarCollapsed && (
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => setSidebarCollapsed(false)}
                title={t("Mở thanh bên")}
              >
                <PanelLeftOpen size={14} />{" "}{t("Phiên chat")}{" "}</button>
            )}
            <div className="hub-pill"><span className="dot dot-ok" />Central Hub</div>
          </div>

          <div className="topbar-controls">
            <label className="topbar-field">{t("Language")}
              <select aria-label={t("Language")} value={settings.uiLanguage ?? "en"} onChange={(e) => void handleLanguageChange(e.target.value as "en" | "vi")}>
                <option value="en">EN</option><option value="vi">VI</option>
              </select>
            </label>
            <label className="topbar-field">
              <span className="label-tiny">Main:</span>
              <select
                className="select-inline"
                value={settings.activeMainProfileId}
                disabled={busy}
                title={
                  busy
                    ? t("Không thể đổi Main profile trong khi lượt hiện tại đang chạy")
                    : (() => {
                        const p = settings.profiles.find(
                          (x) => x.id === settings.activeMainProfileId
                        );
                        return p
                          ? `[${providerKindBadge(p.kind)}] ${p.name} (${p.model || t("mặc định")})`
                          : "";
                      })()
                }
                onChange={(e) =>
                  void handleQuickProfileChange("activeMainProfileId", e.target.value)
                }
              >
                {settings.profiles.map((p) => (
                  <option key={p.id} value={p.id}>
                    [{providerKindBadge(p.kind)}] {p.name} ({p.model || t("mặc định")})
                  </option>
                ))}
              </select>
            </label>


            <button
              type="button"
              className="btn btn-sm"
              style={{ flexShrink: 0 }}
              onClick={openSettingsModal}
              disabled={busy}
              title={
                busy
                  ? t("Cài đặt tạm khóa trong khi lượt hiện tại đang chạy (bấm Dừng để hủy)")
                  : t("Mở Cài đặt (Ctrl+,)")
              }
            >
              <Settings size={14} />{" "}{t("Cài đặt")}{" "}</button>
          </div>
        </header>

        {activeSession && <HistoryContextControls session={activeSession} busy={busy}
          onStart={() => void handleHistoryContext(true)} onFull={() => void handleHistoryContext(false)} />}
        <UsagePanel available={ledgerAvailable} ledger={ledger} profiles={settings.profiles} sessionId={activeSessionId} error={ledgerError}
          onRetry={() => void (ledgerReadyRef.current ? persistLedger() : loadLedger())} />
        {settings.profiles.filter((p) => ledgerAvailable && budgetStatus(p, ledger).warn).map((p) =>
          <div key={p.id} role="alert" className="phase-banner usage-warning">{p.name}: {t("Local budget warning: known remaining ≤ 20%")}</div>)}
        {ledgerError && <div role="alert" className="phase-banner usage-warning">{t("Usage accounting was not persisted")}: {ledgerError}</div>}
        <PersistenceBanner
          saveError={saveError}
          retryingSave={retryingSave}
          recoveryNotices={recoveryNotices}
          ioStatus={ioStatus}
          onRetrySave={() => void handleRetrySave()}
          onDismissRecovery={() => setRecoveryNotices([])}
          onDismissIoStatus={() => setIoStatus(null)}
        />

        {linkOpenError && (
          <div className="persistence-banners">
            <div className="p-banner p-banner-err" role="alert">
              <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: 2 }} />
              <div style={{ flex: 1 }}>{owned(linkOpenError)}</div>
              <button
                type="button"
                className="icon-btn"
                title={t("Đóng thông báo")}
                onClick={() => setLinkOpenError(null)}
              >
                <X size={14} />
              </button>
            </div>
          </div>
        )}

        <section
          className="messages"
          ref={messagesContainerRef}
          onScroll={handleMessagesScroll}
        >

          {activeSession &&
            activeSession.messages.length === 0 &&
            !busy &&
            !showPendingHere && (
              <div className="empty-state">
                <h2>Central Hub Desktop</h2>
                <p>{t("Standalone information client. No Project folder required.")}</p>
                <div className="hint-grid">
                  <div className="hint-card">
                    <strong>{t("Chat thường & chuyên miền")}</strong>{" "}{t("Ask naturally; specialist guidance is applied when useful.")}</div>
                  <div className="hint-card">
                    <strong>Authoring (/AT)</strong>{" "}{t("Đặt")}{" "}<code>/AT</code>, <code>/AT P1</code>{" "}{t("hoặc")}{" "}<code>/AT P2</code>{" "}{t("on the first line to construct a prompt.")}</div>
                  <div className="hint-card">
                    <strong>{t("Search and source reading")}</strong>{" "}{t("Search uses Brave; reading uses the native HTTP transport.")}</div>
                  <div className="hint-card">
                    <strong>{t("An toàn Monorepo")}</strong>{" "}{t("API key lưu trong Windows Credential Manager; lịch sử lưu ngoài thư mục Git.")}{" "}</div>
                </div>
              </div>
            )}

          {activeSession?.messages.map((m) => {
            if (m.role === "user") {
              return (
                <div key={m.id} className="msg-wrap msg-wrap-user">
                  <div className="msg-user">{m.content}</div>
                  <div className="msg-actions msg-actions-user">
                    <button
                      type="button"
                      className="msg-action-btn"
                      disabled={busy}
                      onClick={() => handleReusePrompt(m.content)}
                      title={t("Đưa nội dung yêu cầu này lại vào ô nhập (không tự gửi)")}
                    >
                      <CornerUpLeft size={12} />{" "}{t("Đưa lại vào ô nhập")}{" "}</button>
                  </div>
                </div>
              );
            }

            const retryPrompt = m.error
              ? resolveRetryPromptForError(activeSession.messages, m)
              : null;

            return (
              <div key={m.id} className="msg-wrap msg-wrap-assistant">
                <div className={`msg-assistant ${m.error ? "msg-error" : ""}`}>
                  <MarkdownContent
                    content={m.content}
                    onOpenExternalLink={(href) => void handleOpenExternalLink(href)}
                    onCopyError={(err) => setLinkOpenError(t("Không thể sao chép mã: {0}", err))}
                  />
                  {m.trace && (
                    <TracePanel
                      trace={m.trace}
                      onOpenExternalLink={(href) => void handleOpenExternalLink(href)}
                    />
                  )}

                  {!m.error ? (
                    <div className="msg-actions msg-actions-assistant">
                      <button
                        type="button"
                        className="msg-action-btn"
                        onClick={() => void handleCopyAssistantMessage(m)}
                        title={t("Sao chép toàn bộ nội dung gốc của câu trả lời")}
                      >
                        {copiedMessageId === m.id ? (
                          <>
                            <Check size={12} style={{ color: "var(--ok)" }} />{" "}{t("Đã sao chép")}{" "}</>
                        ) : (
                          <>
                            <Copy size={12} />{" "}{t("Sao chép")}{" "}</>
                        )}
                      </button>
                    </div>
                  ) : (
                    <div className="msg-actions msg-actions-error">
                      {retryPrompt && (
                        <>
                          <button
                            type="button"
                            className="msg-action-btn"
                            disabled={busy}
                            onClick={() => void handleSend(retryPrompt)}
                            title={t("Thực hiện một lượt chạy mới với yêu cầu này (không ghi đè bản ghi lỗi cũ)")}
                          >
                            <RotateCcw size={12} />{" "}{t("Thử lại")}{" "}</button>
                          <button
                            type="button"
                            className="msg-action-btn"
                            disabled={busy}
                            onClick={() => handleReusePrompt(retryPrompt)}
                            title={t("Đưa yêu cầu gây lỗi lại vào ô nhập để chỉnh sửa")}
                          >
                            <CornerUpLeft size={12} />{" "}{t("Đưa lại vào ô nhập")}{" "}</button>
                        </>
                      )}
                      <button
                        type="button"
                        className="msg-action-btn msg-action-btn-danger"
                        disabled={busy}
                        onClick={() => handleDismissErrorMessage(m.id)}
                        title={t("Xóa thông báo lỗi này khỏi cuộc trò chuyện")}
                      >
                        <X size={12} />{" "}{t("Xóa thông báo")}{" "}</button>
                    </div>
                  )}
                </div>
              </div>
            );
          })}

          {showPendingHere && pendingUserMessage && (
            <div className="msg-wrap msg-wrap-user">
              <div className="msg-user msg-pending">{pendingUserMessage.content}</div>
            </div>
          )}

          {busy && phaseText && <div className="phase-banner">{owned(phaseText)} <AisTimer startedAt={aisActiveAt} /></div>}

          {busy && streamingText && (
            <div className="msg-wrap msg-wrap-assistant">
              <div className="msg-assistant">
                <MarkdownContent
                  content={streamingText}
                  onOpenExternalLink={(href) => void handleOpenExternalLink(href)}
                  onCopyError={(err) => setLinkOpenError(t("Không thể sao chép mã: {0}", err))}
                />
              </div>
            </div>
          )}
        </section>

        <footer className="composer">
          <div className="composer-inner">
            <textarea
              ref={composerRef}
              value={currentDraft}
              disabled={busy}
              onChange={(e) => {
                const val = e.target.value;
                updateDrafts((prev) => setSessionDraft(prev, activeSessionId, val));
              }}
              onCompositionStart={() => {
                isComposingRef.current = true;
              }}
              onCompositionEnd={() => {
                isComposingRef.current = false;
              }}
              onKeyDown={(e) => {
                if (
                  shouldSendOnComposerKeyDown({
                    key: e.key,
                    shiftKey: e.shiftKey,
                    isComposing: e.nativeEvent.isComposing || isComposingRef.current,
                    keyCode: e.keyCode,
                  })
                ) {
                  e.preventDefault();
                  void handleSend();
                }
              }}
              placeholder={t("Nhập yêu cầu của bạn… (Enter để gửi, Shift+Enter xuống dòng)")}
              rows={2}
            />
            {busy ? (
              <button
                type="button"
                className="btn btn-stop"
                disabled={stopping}
                onClick={handleStop}
                style={{ height: 46 }}
                title={t("Dừng lượt đang chạy hiện tại")}
              >
                <Square size={14} /> {stopping ? t("Đang dừng…") : t("Dừng")}
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-primary"
                disabled={!currentDraft.trim()}
                onClick={() => void handleSend()}
                style={{ height: 46 }}
              >
                <Send size={15} />{" "}{t("Gửi")}{" "}</button>
            )}
          </div>
        </footer>
      </main>

      {showSettings && (
        <SettingsModal
          settings={settings}
          onSave={handleSaveSettings}
          onLanguageChange={handleLanguageChange}
          onClose={closeSettingsModal}
        />
      )}
    </div>
    </UiLanguageContext.Provider>
  );
}
