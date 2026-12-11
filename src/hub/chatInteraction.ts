import { computeSessionTitleOnFirstMessage, sortSessionsByUpdatedAtDesc } from "./persistence";
import type { ChatMessage, ChatSession, ExecutionState, TurnTrace } from "./types";

export const DEFAULT_SCROLL_BOTTOM_THRESHOLD_PX = 120;
export const COMPOSER_MIN_HEIGHT_PX = 46;
export const COMPOSER_MAX_HEIGHT_PX = 220;

export interface PendingUserMessage {
  sessionId: string;
  content: string;
  createdAt: string;
}

export interface ScrollMetrics {
  scrollTop: number;
  clientHeight: number;
  scrollHeight: number;
}

export function isViewportNearBottom(
  metrics: ScrollMetrics,
  thresholdPx: number = DEFAULT_SCROLL_BOTTOM_THRESHOLD_PX
): boolean {
  const distanceFromBottom = metrics.scrollHeight - (metrics.scrollTop + metrics.clientHeight);
  return distanceFromBottom <= thresholdPx;
}

export function shouldSendOnComposerKeyDown(evt: {
  key: string;
  shiftKey: boolean;
  isComposing?: boolean;
  keyCode?: number;
}): boolean {
  if (evt.isComposing === true || evt.keyCode === 229) {
    return false;
  }
  return evt.key === "Enter" && !evt.shiftKey;
}

export function computeAutoGrowHeight(
  scrollHeight: number,
  minPx: number = COMPOSER_MIN_HEIGHT_PX,
  maxPx: number = COMPOSER_MAX_HEIGHT_PX
): { heightPx: number; overflowY: "hidden" | "auto" } {
  const safeScroll = Number.isFinite(scrollHeight) ? scrollHeight : minPx;
  if (safeScroll <= minPx) {
    return { heightPx: minPx, overflowY: "hidden" };
  }
  if (safeScroll > maxPx) {
    return { heightPx: maxPx, overflowY: "auto" };
  }
  return { heightPx: Math.ceil(safeScroll), overflowY: "hidden" };
}

export function getSessionDraft(
  drafts: Readonly<Record<string, string>>,
  sessionId: string
): string {
  if (!sessionId) return "";
  return drafts[sessionId] ?? "";
}

export function setSessionDraft(
  drafts: Readonly<Record<string, string>>,
  sessionId: string,
  value: string
): Record<string, string> {
  if (!sessionId) return { ...drafts };
  if (value === "") {
    if (!(sessionId in drafts)) return { ...drafts };
    const next = { ...drafts };
    delete next[sessionId];
    return next;
  }
  return {
    ...drafts,
    [sessionId]: value,
  };
}

export function clearSessionDraft(
  drafts: Readonly<Record<string, string>>,
  sessionId: string
): Record<string, string> {
  return setSessionDraft(drafts, sessionId, "");
}

export function restoreDraftIfEmpty(
  drafts: Readonly<Record<string, string>>,
  sessionId: string,
  prompt: string
): Record<string, string> {
  if (!sessionId || !prompt.trim()) {
    return { ...drafts };
  }
  const existing = getSessionDraft(drafts, sessionId);
  if (existing.trim().length > 0) {
    return { ...drafts };
  }
  return setSessionDraft(drafts, sessionId, prompt);
}

export function findReusableEmptySession(
  sessions: readonly ChatSession[],
  drafts: Readonly<Record<string, string>>
): ChatSession | undefined {
  return sessions.find(
    (s) => s.messages.length === 0 && getSessionDraft(drafts, s.id).trim().length === 0
  );
}

export function validateExternalUrl(
  raw: string
): { ok: true; url: string } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: "Empty link." };
  }
  if (/[\u0000-\u001F\u007F]/.test(trimmed)) {
    return { ok: false, error: "Link contains invalid control characters." };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: "Invalid link URL." };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return {
      ok: false,
      error: `Refused unsafe protocol '${parsed.protocol}' (only http:// and https:// are allowed).`,
    };
  }
  if (!parsed.hostname.trim()) {
    return { ok: false, error: "Link has no valid hostname." };
  }
  return { ok: true, url: parsed.toString() };
}

export function extractCodeLanguage(className?: string): string | null {
  if (!className) return null;
  const match = className.match(/\blanguage-([A-Za-z0-9_+#.-]+)\b/);
  return match ? match[1] : null;
}

export function extractCodeBlockText(rawCode: string): string {
  return rawCode.replace(/\r?\n$/, "");
}

export async function copyTextToClipboard(
  text: string,
  clipboardWrite?: (val: string) => Promise<void>
): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    if (clipboardWrite) {
      await clipboardWrite(text);
      return { ok: true };
    }
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return { ok: true };
    }
    if (typeof document !== "undefined") {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.left = "-9999px";
      ta.style.top = "-9999px";
      document.body.appendChild(ta);
      ta.select();
      const copied = document.execCommand("copy");
      document.body.removeChild(ta);
      if (copied) return { ok: true };
    }
    return { ok: false, error: "Clipboard is unavailable in this environment." };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function dismissErrorMessageFromSession(
  sessions: readonly ChatSession[],
  sessionId: string,
  messageId: string,
  nowIso?: string
): { changed: boolean; sessions: ChatSession[] } {
  let changed = false;
  const next = sessions.map((s) => {
    if (s.id !== sessionId) return s;
    const target = s.messages.find((m) => m.id === messageId);
    if (!target || !target.error) {
      return s;
    }
    changed = true;
    return {
      ...s,
      updatedAt: nowIso ?? s.updatedAt,
      messages: s.messages.filter((m) => m.id !== messageId),
    };
  });
  return {
    changed,
    sessions: changed ? sortSessionsByUpdatedAtDesc(next) : [...sessions],
  };
}

export function resolveRetryPromptForError(
  messages: readonly ChatMessage[],
  errorMsg: ChatMessage
): string | null {
  if (errorMsg.retryText && errorMsg.retryText.trim().length > 0) {
    return errorMsg.retryText;
  }
  const idx = messages.findIndex((m) => m.id === errorMsg.id);
  if (idx <= 0) return null;
  for (let i = idx - 1; i >= 0; i -= 1) {
    if (messages[i].role === "user" && messages[i].content.trim().length > 0) {
      return messages[i].content;
    }
  }
  return null;
}

export function applyTurnSuccessToSessions(params: {
  sessions: readonly ChatSession[];
  targetSessionId: string;
  userMsg: ChatMessage;
  assistantAnswer: string;
  trace: TurnTrace;
  wasManuallyRenamed: boolean;
  nowIso?: string;
}): ChatSession[] {
  const nowIso = params.nowIso ?? new Date().toISOString();
  const assistantMsg: ChatMessage = {
    id: `m_${Date.now()}_a`,
    role: "assistant",
    content: params.assistantAnswer,
    createdAt: nowIso,
    trace: params.trace,
  };

  const next = params.sessions.map((s) =>
    s.id === params.targetSessionId
      ? {
          ...s,
          title: computeSessionTitleOnFirstMessage({
            session: s,
            userText: params.userMsg.content,
            wasManuallyRenamed: params.wasManuallyRenamed,
          }),
          updatedAt: nowIso,
          messages: [...s.messages, params.userMsg, assistantMsg],
        }
      : s
  );
  return sortSessionsByUpdatedAtDesc(next);
}

export function applyTurnFailureToSessions(params: {
  sessions: readonly ChatSession[];
  targetSessionId: string;
  sentPrompt: string;
  errMsg: string;
  executionState: ExecutionState;
  partialTrace?: TurnTrace;
  nowIso?: string;
  localizeNotice?: (source: string) => string;
}): ChatSession[] {
  const nowIso = params.nowIso ?? new Date().toISOString();
  const localize = params.localizeNotice ?? ((source: string) => source);
  const stateNote =
    params.executionState === "execution_unknown"
      ? "Execution state: UNKNOWN (the previous request may have been sent without an observed terminal result; Retry starts an independent turn)."
      : `Execution state: ${params.executionState}.`;

  const failureNotice: ChatMessage = {
    id: `m_${Date.now()}_err`,
    role: "assistant",
    content: localize(`Could not complete the turn (conversation history and your draft are preserved).\n\n${localize(stateNote)}\n\n${localize(params.errMsg)}`),
    createdAt: nowIso,
    error: params.errMsg,
    retryText: params.sentPrompt,
    executionState: params.executionState,
    ...(params.partialTrace ? { trace: params.partialTrace } : {}),
  };

  const next = params.sessions.map((s) =>
    s.id === params.targetSessionId
      ? {
          ...s,
          updatedAt: nowIso,
          messages: [...s.messages, failureNotice],
        }
      : s
  );
  return sortSessionsByUpdatedAtDesc(next);
}

export function applyTurnCancelledToSessions(params: {
  sessions: readonly ChatSession[];
  targetSessionId: string;
  sentPrompt: string;
  executionState: "not_executed" | "execution_unknown";
  detail?: string;
  partialTrace?: TurnTrace;
  nowIso?: string;
  localizeNotice?: (source: string) => string;
}): ChatSession[] {
  const nowIso = params.nowIso ?? new Date().toISOString();
  const bodyLines: string[] = ["Stopped by user."];
  if (params.executionState === "execution_unknown") {
    bodyLines.push(
      "The request was sent; the provider may continue processing it.",
      "Execution state: execution_unknown (Retry starts an independent turn)."
    );
  } else {
    bodyLines.push(
      "Stopped before dispatching an external request.",
      "Execution state: not_executed."
    );
  }
  const cleanDetail = params.detail?.trim();
  if (
    cleanDetail &&
    !bodyLines.some((line) => line.includes(cleanDetail)) &&
    cleanDetail !== "Stopped by user."
  ) {
    bodyLines.push(`Details: ${cleanDetail}`);
  }

  const cancelNotice: ChatMessage = {
    id: `m_${Date.now()}_cancel`,
    role: "assistant",
    content: bodyLines.map(params.localizeNotice ?? ((source: string) => source)).join("\n\n"),
    createdAt: nowIso,
    error: `user_cancelled (${params.executionState})`,
    retryText: params.sentPrompt,
    executionState: params.executionState,
    ...(params.partialTrace ? { trace: params.partialTrace } : {}),
  };

  const next = params.sessions.map((s) =>
    s.id === params.targetSessionId
      ? {
          ...s,
          updatedAt: nowIso,
          messages: [...s.messages, cancelNotice],
        }
      : s
  );
  return sortSessionsByUpdatedAtDesc(next);
}

/**
 * Deterministic App-level turn finalization boundary:
 * if Stop (`signalAborted`) was observed before a terminal result is accepted,
 * the turn MUST finalize as cancellation (`execution_unknown`) with prompt recovery
 * and MUST NEVER commit a successful user/assistant message pair.
 */
export function finalizeResolvedTurnOutcome(params: {
  signalAborted: boolean;
  sessions: readonly ChatSession[];
  drafts: Readonly<Record<string, string>>;
  targetSessionId: string;
  userMsg: ChatMessage;
  assistantAnswer: string;
  trace: TurnTrace;
  wasManuallyRenamed: boolean;
  nowIso?: string;
  localizeNotice?: (source: string) => string;
}): {
  outcome: "committed_success" | "cancelled";
  sessions: ChatSession[];
  drafts: Record<string, string>;
} {
  if (params.signalAborted) {
    const cancelledTrace: TurnTrace = {
      ...params.trace,
      executionState: "execution_unknown",
      warnings: params.trace.warnings.includes("user_cancelled")
        ? params.trace.warnings
        : [...params.trace.warnings, "user_cancelled"],
    };
    return {
      outcome: "cancelled",
      sessions: applyTurnCancelledToSessions({
        sessions: params.sessions,
        targetSessionId: params.targetSessionId,
        sentPrompt: params.userMsg.content,
        executionState: "execution_unknown",
        partialTrace: cancelledTrace,
        nowIso: params.nowIso,
        localizeNotice: params.localizeNotice,
      }),
      drafts: restoreDraftIfEmpty(params.drafts, params.targetSessionId, params.userMsg.content),
    };
  }

  return {
    outcome: "committed_success",
    sessions: applyTurnSuccessToSessions({
      sessions: params.sessions,
      targetSessionId: params.targetSessionId,
      userMsg: params.userMsg,
      assistantAnswer: params.assistantAnswer,
      trace: params.trace,
      wasManuallyRenamed: params.wasManuallyRenamed,
      nowIso: params.nowIso,
    }),
    drafts: { ...params.drafts },
  };
}

export function shouldAutoFocusComposer(context: {
  showSettings: boolean;
  busy: boolean;
  renamingSessionId: string | null;
  deleteConfirmId: string | null;
  activeTagName?: string | null;
  hasTextSelection?: boolean;
}): boolean {
  if (
    context.showSettings ||
    context.busy ||
    context.renamingSessionId !== null ||
    context.deleteConfirmId !== null
  ) {
    return false;
  }
  if (context.hasTextSelection) {
    return false;
  }
  const tag = (context.activeTagName ?? "").toUpperCase();
  if (tag === "INPUT" || tag === "SELECT") {
    return false;
  }
  return true;
}
