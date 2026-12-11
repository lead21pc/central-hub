import { clearMocks,mockIPC } from "@tauri-apps/api/mocks";
import { afterEach,describe,expect,it,vi } from "vitest";
import { createTauriAisTransport } from "../../ais/tauriAisTransport";
import { cliCodexTurn,httpJsonRequest } from "../../bridge/tauriBridge";
const url = "https://example.org/m61b";
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("M6.1B existing native request-ID correlation", () => {
  it("correlates API, CLI and AIS fetch/search with one turn without reusing request IDs", async () => {
    vi.stubGlobal("window", {});
    const turnId = crypto.randomUUID(); const ids: string[] = [];
    try {
      mockIPC((cmd, args) => {
        const payload = args as { requestId?: string; streamId?: string };
        ids.push(payload.requestId ?? payload.streamId!);
        return cmd === "cli_codex_turn" ? { text: "fixture" } : { status: 200, body: "{}", finalUrl: url };
      });
      await httpJsonRequest({ turnId, url, method: "POST" });
      await cliCodexTurn({ turnId, instructions: "fixture", userText: "fixture" });
      const ais = createTauriAisTransport(turnId);
      await ais.fetchPage(url); await ais.braveSearch("fixture", 1, "test:m61b:inmemory");
      expect(ids).toHaveLength(4);
      expect(ids.every((id) => id.startsWith(`${turnId}:`))).toBe(true);
      expect(new Set(ids).size).toBe(4);
    } finally { clearMocks(); }
  });
});
