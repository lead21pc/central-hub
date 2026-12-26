import { describe, expect, it } from "vitest";
import {
  createNewSession,
  DEFAULT_APP_SETTINGS,
  loadInitialAppState,
  PersistenceSaveTracker,
  UnreadHistoryGuard,
  type PersistedLoadEnvelope,
} from "../persistence";
import type { ChatSession } from "../types";

const session = (id: string, text: string): ChatSession => ({
  id,
  title: id,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  messages: [{ id: `${id}_m`, role: "user", content: text, createdAt: "2026-01-01T00:00:00.000Z" }],
});

/** Same wiring as App, over an in-memory sessions.json whose reads can be made to fail. */
function harness(stored: ChatSession[]) {
  const disk = { sessions: stored, locked: true, writes: 0 };
  let current: ChatSession[] = [];
  const tracker = new PersistenceSaveTracker([], DEFAULT_APP_SETTINGS);
  const load = async (): Promise<PersistedLoadEnvelope> => {
    if (disk.locked) throw "I/O error reading 'sessions.json'";
    return { status: "ok", raw: JSON.stringify(disk.sessions) };
  };
  const guard = new UnreadHistoryGuard({
    load,
    save: async (next) => {
      disk.writes += 1;
      disk.sessions = next;
    },
    current: () => current,
    adopt: (merged) => {
      current = merged;
      tracker.adoptSessions(merged);
    },
  });
  return {
    disk,
    tracker,
    guard,
    current: () => current,
    start: async () => {
      const loaded = await loadInitialAppState({
        loadSettingsEnvelope: async () => ({ status: "missing" }),
        loadSessionsEnvelope: load,
      });
      current = loaded.sessions;
      guard.setUnread(loaded.sessionsUnread);
      tracker.syncLoaded(loaded.sessions, loaded.settings, loaded.unpersistedRestore);
      return loaded;
    },
    commit: (next: ChatSession[]) => {
      current = next;
      return tracker.saveSessionsTracked(next, guard.write);
    },
    retry: () => tracker.retryPending({ saveSessions: guard.write, saveSettings: async () => {} }),
  };
}

const ids = (sessions: ChatSession[]) => sessions.map((s) => s.id).sort();

describe("unread sessions.json is never overwritten", () => {
  it("refuses saves while the file is unreadable, then merges the stored history", async () => {
    const h = harness([session("old", "history")]);
    const loaded = await h.start();
    expect(loaded.sessionsUnread).toBe(true);
    expect(h.tracker.state.errorMessage).toContain("left unchanged");

    expect(await h.commit([session("new", "turn 1")])).toBe(false);
    expect(await h.commit([session("new", "turn 2")])).toBe(false);
    expect(h.disk.writes).toBe(0);
    expect(ids(h.disk.sessions)).toEqual(["old"]);

    h.disk.locked = false;
    expect(await h.commit([session("new", "turn 3")])).toBe(true);
    expect(ids(h.disk.sessions)).toEqual(["new", "old"]);
    expect(ids(h.current())).toEqual(["new", "old"]);
    expect(h.tracker.state.errorMessage).toBeNull();
  });

  it("loads the stored history through Retry without any new turn", async () => {
    const h = harness([session("old", "history")]);
    await h.start();
    expect(await h.retry()).toBe(false);
    h.disk.locked = false;
    expect(await h.retry()).toBe(true);
    expect(ids(h.current())).toContain("old");
    expect(ids(h.tracker.state.sessions)).toContain("old");
  });

  it("keeps the stored history when overlapping saves race with the first read", async () => {
    const h = harness([session("old", "history")]);
    await h.start();
    h.disk.locked = false;
    await Promise.all([h.commit([session("a", "1")]), h.commit([session("a", "2")])]);
    expect(ids(h.disk.sessions)).toEqual(["a", "old"]);
    expect(h.disk.sessions.find((s) => s.id === "a")?.messages[0].content).toBe("2");
  });

  it("keeps both versions when an older backup was imported while history was unread", async () => {
    const h = harness([session("s", "newer on disk")]);
    await h.start();
    h.disk.locked = false;
    await h.commit([session("s", "older backup")]);
    expect(h.disk.sessions.map((s) => s.messages[0].content).sort()).toEqual(["newer on disk", "older backup"]);
  });

  it("protects a save that happens before the initial load finished", async () => {
    const h = harness([session("old", "history")]);
    h.disk.locked = false;
    await h.commit([createNewSession()]);
    expect(ids(h.disk.sessions)).toContain("old");
  });

  it("writes directly, including deletions, once history was read", async () => {
    const h = harness([session("old", "history"), session("keep", "x")]);
    h.disk.locked = false;
    expect((await h.start()).sessionsUnread).toBe(false);
    await h.commit([session("keep", "x")]);
    expect(ids(h.disk.sessions)).toEqual(["keep"]);
  });
});
