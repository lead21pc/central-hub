import { describe,expect,it } from "vitest";
import { applyTurnFailureToSessions } from "../chatInteraction";
import { canStartNewHistoryContext,eligibleHistory,INVALID_HISTORY_BOUNDARY_WARNING,resolveMainHistory,startNewHistoryContext,useFullHistory } from "../historyContext";
import { createNewSession,normalizeChatSessions } from "../persistence";
import type { ChatSession } from "../types";
function session(n = 30, kind = "F1"): ChatSession {
  const result = createNewSession();
  for (let i = 1; i <= n; i++) {
    const fact = kind === "F1" && i === 1 ? "code=ORBIT-17" : kind === "F4" && i === 1 ? "code=ALPHA-3"
      : kind === "F4" && i === 5 ? "code=BETA-9" : kind === "F7" && i === 1 ? "base=40"
      : kind === "F7" && i === 5 ? "adjustment=2" : "neutral";
    result.messages.push({ id: `u${i}`, role: "user", content: `[T${i}] ${fact}`.padEnd(700, "."), createdAt: result.createdAt },
      { id: `a${i}`, role: "assistant", content: `[T${i}] acknowledged`.padEnd(718, "."), createdAt: result.createdAt });
  }
  return result;
}
function boundaryAfter(s: ChatSession, turn: number): ChatSession {
  const prefix = startNewHistoryContext({ ...s, messages: s.messages.slice(0, turn * 2) });
  return { ...prefix, messages: s.messages };
}

describe("M6.3B3 session boundary selection and storage", () => {
  it("defaults legacy/new sessions to full without writing default metadata", () => {
    const s = session(); const old = normalizeChatSessions(JSON.parse(JSON.stringify([s]))).sessions[0];
    for (const value of [old, createNewSession()]) {
      expect(value).not.toHaveProperty("historyContextMode"); expect(value).not.toHaveProperty("contextBoundaryAfterMessageId");
      expect(resolveMainHistory(eligibleHistory(value.messages), value).mode).toBe("full");
    }
  });
  it("starts at the eligible completed end, moves one anchor, and restores full without changing messages", () => {
    const s = session(16); const first = boundaryAfter(s, 10); const second = startNewHistoryContext({ ...first, messages: s.messages.slice(0, 30) });
    expect(first.contextBoundaryAfterMessageId).toBe("a10"); expect(second.contextBoundaryAfterMessageId).toBe("a15");
    const moved = { ...second, messages: s.messages };
    expect(resolveMainHistory(eligibleHistory(moved.messages), moved).history.map((m) => m.id)).toEqual(["u16", "a16"]);
    const restored = useFullHistory(moved); expect(restored.messages).toBe(s.messages);
    expect(restored).not.toHaveProperty("contextBoundaryAfterMessageId"); expect(resolveMainHistory(eligibleHistory(restored.messages), restored).history).toHaveLength(32);
    expect(canStartNewHistoryContext([])).toBe(false);
  });
  it("uses the existing error exclusion for setting and executing boundaries", () => {
    const s = session(2); const failed = applyTurnFailureToSessions({ sessions: [s], targetSessionId: s.id, sentPrompt: "failed prompt", errMsg: "ERROR_ONLY", executionState: "execution_unknown" })[0];
    const bounded = startNewHistoryContext(failed); expect(bounded.contextBoundaryAfterMessageId).toBe("a2");
    expect(bounded.messages).toBe(failed.messages); expect(eligibleHistory(bounded.messages)).toHaveLength(4);
    expect(resolveMainHistory(eligibleHistory(bounded.messages), bounded).history).toEqual([]);
  });
  it("rejects ambiguous IDs and incomplete pairs without silently dropping history", () => {
    const s = boundaryAfter(session(2), 1); const history = eligibleHistory(s.messages);
    for (const bad of [[...history, { id: "u3", role: "user" as const, content: "incomplete" }],
      history.map((m, i) => i === 3 ? { ...m, id: "a1" } : m), history.map((m) => ({ ...m, id: undefined }))]) {
      const result = resolveMainHistory(bad, s); expect(result.mode).toBe("full"); expect(result.history).toBe(bad);
      expect(result.warning).toBe(INVALID_HISTORY_BOUNDARY_WARNING);
    }
    expect(startNewHistoryContext({ ...s, messages: s.messages.slice(0, 3) }).contextBoundaryAfterMessageId).toBe("a1");
  });
});
