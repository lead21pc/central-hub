import type { ModelMessage } from "../adapters/types";
import type { ChatMessage, ChatSession, HistoryContextMode } from "./types";

export type HistoryMessage = ModelMessage & { id?: string };
export type HistoryContextPolicy = Pick<ChatSession, "historyContextMode" | "contextBoundaryAfterMessageId">;

export const INVALID_HISTORY_BOUNDARY_WARNING =
  "Configured history boundary was invalid; full history was used.";

// Keep the existing App eligibility rule; boundary validation never discards
// incomplete or inconsistent history to manufacture a valid cut.
export function eligibleHistory(messages: readonly ChatMessage[]): HistoryMessage[] {
  return messages.filter((m) => !m.error).map((m) => ({ id: m.id, role: m.role, content: m.content }));
}

function hasCompleteIdentifiedTurns(history: readonly HistoryMessage[]): boolean {
  const ids = new Set<string>();
  return history.length % 2 === 0 && history.every((m, i) => {
    if (typeof m.id !== "string" || !m.id.trim() || m.id !== m.id.trim() || ids.has(m.id)) return false;
    ids.add(m.id);
    return m.role === (i % 2 === 0 ? "user" : "assistant");
  });
}

export interface ResolvedHistoryContext {
  history: HistoryMessage[];
  mode: HistoryContextMode;
  warning?: typeof INVALID_HISTORY_BOUNDARY_WARNING;
}

export function resolveActiveHistory(
  history: HistoryMessage[],
  policy?: HistoryContextPolicy
): ResolvedHistoryContext {
  if (policy?.historyContextMode === "full" ||
    (policy?.historyContextMode === undefined && policy?.contextBoundaryAfterMessageId === undefined)) {
    return { history, mode: "full" };
  }
  const anchor = policy?.contextBoundaryAfterMessageId;
  const index = typeof anchor === "string" ? history.findIndex((m) => m.id === anchor) : -1;
  if (policy?.historyContextMode !== "boundary" || index < 0 || index % 2 !== 1 ||
    !hasCompleteIdentifiedTurns(history)) {
    return { history, mode: "full", warning: INVALID_HISTORY_BOUNDARY_WARNING };
  }
  return { history: history.slice(index + 1), mode: "boundary" };
}

export const resolveMainHistory = resolveActiveHistory;

export function canStartNewHistoryContext(messages: readonly ChatMessage[]): boolean {
  const history = eligibleHistory(messages);
  return history.length > 0 && hasCompleteIdentifiedTurns(history);
}

export function startNewHistoryContext(session: ChatSession): ChatSession {
  if (!canStartNewHistoryContext(session.messages)) return session;
  const history = eligibleHistory(session.messages);
  return { ...session, historyContextMode: "boundary", contextBoundaryAfterMessageId: history.at(-1)!.id!,
    updatedAt: new Date().toISOString() };
}

export function useFullHistory(session: ChatSession): ChatSession {
  const { historyContextMode: _mode, contextBoundaryAfterMessageId: _boundary, ...rest } = session;
  return { ...rest, updatedAt: new Date().toISOString() };
}
