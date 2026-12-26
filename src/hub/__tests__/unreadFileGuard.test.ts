import { describe, expect, it } from "vitest";
import {
  createNewSession,
  DEFAULT_APP_SETTINGS,
  loadInitialAppState,
  PersistenceSaveTracker,
  createSessionsGuard,
  createSettingsGuard,
  mergeSettingsChanges,
  normalizeAppSettings,
  type PersistedLoadEnvelope,
} from "../persistence";
import { DEFAULT_AIS_SETTINGS, DEFAULT_FALLBACK_SETTINGS } from "../orchestrator";
import type { AppSettings, ChatSession } from "../types";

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
  const guard = createSessionsGuard({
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

const profile = (id: string, over: object = {}) => ({ ...DEFAULT_APP_SETTINGS.profiles[0], id, name: id, ...over });
const storedSettings = (): AppSettings => ({
  uiLanguage: "en",
  activeMainProfileId: "work",
  profiles: [
    profile("work", { baseUrl: "https://work.example/v1", model: "m1" }),
    profile("openai-default", { model: "custom-model" }),
  ],
  ais: { ...DEFAULT_AIS_SETTINGS, timeBudgetSecs: 90 },
  fallback: { enabled: true, apiProfileId: "openai-default" },
});
/** The settings form copies the settings it was opened with and fills in optional sections. */
const openForm = (settings: AppSettings): AppSettings => ({
  ...structuredClone(settings),
  ais: { ...DEFAULT_AIS_SETTINGS, ...settings.ais },
  fallback: { ...DEFAULT_FALLBACK_SETTINGS, ...settings.fallback },
});

describe("unusable entries in sessions.json", () => {
  const damaged = () => {
    const s = session("s", "first");
    const at = "2026-01-02T00:00:00.000Z";
    return { ...s, messages: [...s.messages, { id: "m2", role: "assistant", content: "no time" }, { id: "m3", role: "assistant", content: 42, createdAt: at }, { id: "m4", role: "user", content: "last", createdAt: at }] };
  };

  it("keeps the conversation, repairs metadata and preserves the original before anything is saved", async () => {
    let copies = 0;
    const loaded = await loadInitialAppState({
      loadSettingsEnvelope: async () => ({ status: "missing" }),
      loadSessionsEnvelope: async () => ({ status: "ok", raw: JSON.stringify([damaged()]) }),
      preserveSessionsCopy: async () => { copies += 1; return "sessions.skipped.abc.json"; },
    });
    expect(loaded.sessions[0].messages.map((m) => m.content)).toEqual(["first", "no time", "last"]);
    expect(loaded.sessions[0].messages[1].createdAt).toBe("2026-01-01T00:00:00.000Z");
    expect(copies).toBe(1);
    expect(loaded.recoveryNotices).toEqual([
      "Skipped 1 invalid messages while loading sessions.json.",
      "The original history was kept as sessions.skipped.abc.json.",
    ]);
  });

  it("does not write a merged history when the original cannot be preserved", async () => {
    let writes = 0;
    const guard = createSessionsGuard({
      load: async () => ({ status: "ok", raw: JSON.stringify([damaged()]) }),
      preserveSessionsCopy: async () => { throw new Error("disk full"); },
      save: async () => { writes += 1; },
      current: () => [],
      adopt: () => {},
    });
    await expect(guard.write([])).rejects.toThrow("disk full");
    expect(writes).toBe(0);
  });
});

describe("unread settings.json is never overwritten", () => {
  it("refuses saves while unreadable, then applies only the change to the stored settings", async () => {
    const disk = { settings: storedSettings(), locked: true, writes: 0 };
    const load = async (): Promise<PersistedLoadEnvelope> => {
      if (disk.locked) throw "I/O error reading 'settings.json'";
      return { status: "ok", raw: JSON.stringify(disk.settings) };
    };
    const loaded = await loadInitialAppState({
      loadSettingsEnvelope: load,
      loadSessionsEnvelope: async () => ({ status: "missing" }),
    });
    expect(loaded.settingsUnread).toBe(true);
    let current = loaded.settings;
    const tracker = new PersistenceSaveTracker([], DEFAULT_APP_SETTINGS);
    tracker.syncLoaded(loaded.sessions, loaded.settings, loaded.unpersistedRestore);
    expect(tracker.state.errorMessage).toContain("left unchanged");
    const guard = createSettingsGuard({
      load,
      save: async (next) => {
        disk.writes += 1;
        disk.settings = next;
      },
      base: () => loaded.settings,
      current: () => current,
      adopt: (merged) => {
        current = merged;
        tracker.adoptSettings(merged);
      },
    });

    current = { ...current, uiLanguage: "vi" };
    expect(await tracker.saveSettingsTracked(current, guard.write)).toBe(false);
    expect(disk.writes).toBe(0);

    disk.locked = false;
    const retry = { saveSessions: async () => {}, saveSettings: guard.write };
    expect(await tracker.retryPending(retry)).toBe(true);
    expect(disk.settings).toEqual({ ...storedSettings(), uiLanguage: "vi" });
    expect(tracker.state.settings).toEqual(disk.settings);
    expect(tracker.state.errorMessage).toBeNull();
  });

  it("applies form edits made on placeholder defaults without touching other stored values", () => {
    const base = normalizeAppSettings({});
    const draft = openForm(base);
    draft.profiles = [{ ...draft.profiles[0], streaming: false }, draft.profiles[1], profile("added")];
    draft.fallback = { ...draft.fallback!, enabled: !DEFAULT_FALLBACK_SETTINGS.enabled };

    const stored = storedSettings();
    expect(mergeSettingsChanges(base, draft, stored)).toEqual({
      ...stored,
      profiles: [stored.profiles[0], { ...stored.profiles[1], streaming: false }, profile("added")],
      fallback: { ...stored.fallback, enabled: !DEFAULT_FALLBACK_SETTINGS.enabled },
    });
    expect(mergeSettingsChanges(base, openForm(base), stored)).toEqual(stored);
  });

  it("keeps the stored active profile when the chosen placeholder does not exist on disk", () => {
    const base = normalizeAppSettings({});
    const draft = { ...openForm(base), activeMainProfileId: "ollama-local" };
    expect(mergeSettingsChanges(base, draft, storedSettings()).activeMainProfileId).toBe("work");
  });

  it("saves form edits, including deletions, unchanged when the settings were read normally", () => {
    const base = storedSettings();
    const draft = openForm(base);
    draft.profiles = [draft.profiles[1], profile("added")];
    draft.activeMainProfileId = "added";
    draft.fallback = { enabled: false, apiProfileId: null };
    expect(mergeSettingsChanges(base, draft, base)).toEqual(draft);
  });
});
