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
        // The production Rust command is synchronous: validation/write completes before reply.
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
