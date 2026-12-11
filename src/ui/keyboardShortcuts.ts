export type EscapeAction =
  | "close_settings"
  | "cancel_rename"
  | "cancel_delete_confirm"
  | "noop";

export type ShortcutAction =
  | EscapeAction
  | "new_chat"
  | "focus_filter"
  | "open_settings";

export interface ShortcutUiState {
  busy: boolean;
  showSettings: boolean;
  renamingSessionId: string | null;
  deleteConfirmId: string | null;
}

export interface ShortcutKeyEventLike {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  defaultPrevented?: boolean;
  isComposing?: boolean;
  targetTagName?: string | null;
  targetIsContentEditable?: boolean;
}

/**
 * Deterministic Escape precedence (M4.3):
 * 1. Modal/dialog open -> close modal ONLY
 * 2. Inline rename active -> cancel rename ONLY
 * 3. Delete confirmation active -> cancel delete confirmation ONLY
 * 4. Otherwise -> no-op
 * NEVER stops a running turn (M4.2B Stop remains explicit).
 */
export function resolveEscapeAction(
  state: Pick<ShortcutUiState, "showSettings" | "renamingSessionId" | "deleteConfirmId">
): EscapeAction {
  if (state.showSettings) {
    return "close_settings";
  }
  if (state.renamingSessionId !== null) {
    return "cancel_rename";
  }
  if (state.deleteConfirmId !== null) {
    return "cancel_delete_confirm";
  }
  return "noop";
}

function isNonTextareaInputTarget(evt: ShortcutKeyEventLike): boolean {
  if (evt.targetIsContentEditable) return true;
  const tag = (evt.targetTagName ?? "").toUpperCase();
  return tag === "INPUT" || tag === "SELECT";
}

export function resolveGlobalShortcut(
  evt: ShortcutKeyEventLike,
  state: ShortcutUiState
): ShortcutAction {
  if (evt.defaultPrevented || evt.isComposing) {
    return "noop";
  }

  if (evt.key === "Escape" && !evt.ctrlKey && !evt.metaKey && !evt.altKey) {
    return resolveEscapeAction(state);
  }

  const primaryMod = (evt.ctrlKey || evt.metaKey) && !evt.altKey && !evt.shiftKey;
  if (!primaryMod) {
    return "noop";
  }

  const lowerKey = evt.key.toLowerCase();

  // Ctrl+, opens Settings when idle (allowed even from inputs/textarea because it has no editing conflict)
  if (evt.key === ",") {
    if (state.busy || state.showSettings) {
      return "noop";
    }
    return "open_settings";
  }

  // While Settings modal is open, suppress background workspace shortcuts
  if (state.showSettings) {
    return "noop";
  }

  // Ctrl+K focuses session filter (no native Windows text-editing conflict, suppressed while inline renaming)
  if (lowerKey === "k") {
    if (state.renamingSessionId !== null) {
      return "noop";
    }
    return "focus_filter";
  }

  // Ctrl+N starts a new chat when idle (never creates concurrent turns while busy, suppressed during inline edit)
  if (lowerKey === "n") {
    if (state.busy || state.renamingSessionId !== null || state.deleteConfirmId !== null) {
      return "noop";
    }
    if (isNonTextareaInputTarget(evt)) {
      return "noop";
    }
    return "new_chat";
  }

  return "noop";
}
