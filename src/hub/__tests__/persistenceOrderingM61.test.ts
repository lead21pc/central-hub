import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { describe, expect, it, vi } from "vitest";
import { saveSessions } from "../../bridge/tauriBridge";
import { createNewSession, DEFAULT_APP_SETTINGS, PersistenceSaveTracker } from "../persistence";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

describe("M6.1A BUG-5 — component risk vs synchronous native-command fixture", () => {
  it("reproduces stale writes with an arbitrarily reordered asynchronous component writer", async () => {
    const tracker = new PersistenceSaveTracker([], DEFAULT_APP_SETTINGS);
    const a = [{ ...createNewSession(), title: "A" }];
    const b = [{ ...a[0], title: "B" }];
    const gateA = deferred();
    const gateB = deferred();
    let disk = a;
    const saveA = tracker.saveSessionsTracked(a, async (value) => { await gateA.promise; disk = value; });
    const saveB = tracker.saveSessionsTracked(b, async (value) => { await gateB.promise; disk = value; });
    gateB.resolve(); await saveB;
    gateA.resolve(); await saveA;
    // Characterization of the M6.0 component fixture, NOT evidence of native write scheduling.
    expect(disk).toEqual(a);
    expect(tracker.state.sessions).toEqual(b);
    expect(tracker.state.hasUnpersistedChanges).toBe(false);
  });

  it("does not reproduce stale disk via the real save bridge when synchronous writes precede reversed IPC responses", async () => {
    const dir = mkdtempSync(join(tmpdir(), "central-hub-m61-ordering-"));
    vi.stubGlobal("window", {});
    const replies = [deferred(), deferred()];
    const observedPayloads: string[] = [];
    try {
      mockIPC((command, args) => {
        expect(command).toBe("save_sessions");
        const raw = (args as { sessionsJson: string }).sessionsJson;
        const index = observedPayloads.length;
        observedPayloads.push(raw);
        // The production Rust command writes before it replies and skips a save older than the last one.
        // This disk fixture does NOT claim to exercise WebView IPC or Rust itself.
        expect(Array.isArray(JSON.parse(raw))).toBe(true);
        const temp = join(dir, `sessions-${index}.tmp`);
        writeFileSync(temp, raw);
        renameSync(temp, join(dir, "sessions.json"));
        return replies[index].promise;
      });
      const tracker = new PersistenceSaveTracker([], DEFAULT_APP_SETTINGS);
      const a = [{ ...createNewSession(), title: "A" }];
      const b = [{ ...a[0], title: "B" }];
      const saveA = tracker.saveSessionsTracked(a, saveSessions);
      const saveB = tracker.saveSessionsTracked(b, saveSessions);
      expect(observedPayloads.map((raw) => JSON.parse(raw)[0].title)).toEqual(["A", "B"]);
      replies[1].resolve(); await saveB;
      replies[0].resolve(); await saveA;
      expect(JSON.parse(readFileSync(join(dir, "sessions.json"), "utf8"))).toEqual(b);
      expect(tracker.state.sessions).toEqual(b);
      expect(tracker.state.hasUnpersistedChanges).toBe(false);
    } finally {
      clearMocks(); vi.unstubAllGlobals(); rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("M4a — PersistenceSaveTracker monotonic completion ordering", () => {
  it("M4a-A: late success of older save A must not clear dirty/error state from newer failed save B (sessions & settings)", async () => {
    const tracker = new PersistenceSaveTracker([], DEFAULT_APP_SETTINGS);

    // Sessions: A starts -> B starts -> B fails -> A succeeds late
    const a = [{ ...createNewSession(), title: "A" }];
    const b = [{ ...a[0], title: "B" }];
    let resolveA!: () => void;
    let rejectB!: (err: Error) => void;
    const pA = tracker.saveSessionsTracked(a, () => new Promise<void>((res) => { resolveA = res; }));
    const pB = tracker.saveSessionsTracked(b, () => new Promise<void>((_res, rej) => { rejectB = rej; }));

    rejectB(new Error("Disk full B"));
    expect(await pB).toBe(false);
    expect(tracker.state.hasUnpersistedChanges).toBe(true);
    expect(tracker.state.errorMessage).toContain("Disk full B");

    resolveA();
    await pA;
    expect(tracker.state.sessions).toEqual(b);
    expect(tracker.state.hasUnpersistedChanges).toBe(true);
    expect(tracker.state.errorMessage).toContain("Disk full B");

    // Settings: S1 starts -> S2 starts -> S2 fails -> S1 succeeds late
    const s1 = { ...DEFAULT_APP_SETTINGS, uiLanguage: "en" as const };
    const s2 = { ...DEFAULT_APP_SETTINGS, uiLanguage: "vi" as const };
    let resolveS1!: () => void;
    let rejectS2!: (err: Error) => void;
    const pS1 = tracker.saveSettingsTracked(s1, () => new Promise<void>((res) => { resolveS1 = res; }));
    const pS2 = tracker.saveSettingsTracked(s2, () => new Promise<void>((_res, rej) => { rejectS2 = rej; }));

    rejectS2(new Error("Settings write denied"));
    expect(await pS2).toBe(false);
    resolveS1();
    await pS1;
    expect(tracker.state.settings).toEqual(s2);
    expect(tracker.state.hasUnpersistedChanges).toBe(true);
    expect(tracker.state.errorMessage).toContain("Settings write denied");
  });

  it("M4a-B: newer successful save B clears dirty/error even when older save A fails before or after B", async () => {
    const tracker = new PersistenceSaveTracker([], DEFAULT_APP_SETTINGS);
    const a = [{ ...createNewSession(), title: "A" }];
    const b = [{ ...a[0], title: "B" }];

    // Sequential: A fails -> B succeeds
    expect(await tracker.saveSessionsTracked(a, async () => { throw new Error("Transient failure A"); })).toBe(false);
    expect(tracker.state.hasUnpersistedChanges).toBe(true);
    expect(await tracker.saveSessionsTracked(b, async () => {})).toBe(true);
    expect(tracker.state.hasUnpersistedChanges).toBe(false);
    expect(tracker.state.errorMessage).toBeNull();

    // Out-of-order: A starts -> B starts & succeeds -> A fails late
    let rejectA!: (err: Error) => void;
    let resolveB!: () => void;
    const pA = tracker.saveSessionsTracked(a, () => new Promise<void>((_res, rej) => { rejectA = rej; }));
    const pB = tracker.saveSessionsTracked(b, () => new Promise<void>((res) => { resolveB = res; }));
    resolveB();
    expect(await pB).toBe(true);
    rejectA(new Error("Stale failure A"));
    await pA;
    expect(tracker.state.hasUnpersistedChanges).toBe(false);
    expect(tracker.state.errorMessage).toBeNull();
  });

  it("M4a-C: normal sequential saves and retryPending succeed cleanly", async () => {
    const tracker = new PersistenceSaveTracker([], DEFAULT_APP_SETTINGS);
    const s1 = [{ ...createNewSession(), title: "One" }];
    const cfg = { ...DEFAULT_APP_SETTINGS, uiLanguage: "vi" as const };
    expect(await tracker.saveSessionsTracked(s1, async () => {})).toBe(true);
    expect(await tracker.saveSettingsTracked(cfg, async () => {})).toBe(true);
    expect(tracker.state.hasUnpersistedChanges).toBe(false);
    expect(tracker.state.errorMessage).toBeNull();
    expect(tracker.state.sessions).toEqual(s1);
    expect(tracker.state.settings).toEqual(cfg);
  });
});
