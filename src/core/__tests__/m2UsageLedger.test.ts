import { beforeEach, describe, expect, it, vi } from "vitest";
import { usageRecordId, type UsageRecord } from "../../hub/usageLedger";

const saved: { raw: string | null; writes: string[] } = { raw: null, writes: [] };

vi.mock("../../bridge/tauriBridge", () => ({
  loadUsageLedgerEnvelope: async () => ({ status: "ok", raw: saved.raw }),
  saveUsageLedger: async (ledger: unknown) => { saved.writes.push(JSON.stringify(ledger)); saved.raw = JSON.stringify(ledger); },
}));

const { appendUsageRecords } = await import("../../transforms/legacyAskService");

const rec = (turnId: string): UsageRecord => ({
  id: usageRecordId(turnId, "main", "p1"), turnId, timestamp: "2027-01-02T09:00:00.000Z", profileId: "p1",
  executorKind: "openai-compatible", phase: "main", completeness: "complete",
  usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
});

describe("workbench usage in the usage ledger", () => {
  beforeEach(() => { saved.raw = null; saved.writes = []; });

  it("adds workbench records and keeps the ones already saved", async () => {
    saved.raw = JSON.stringify({ version: 1, records: [rec("chat-turn")] });
    await appendUsageRecords([rec("bench-turn")], "workbench");
    const ledger = JSON.parse(saved.raw!);
    expect(ledger.records.map((r: UsageRecord) => [r.turnId, r.sessionId])).toEqual([["chat-turn", undefined], ["bench-turn", "workbench"]]);
  });

  it("never overwrites a saved ledger it cannot read", async () => {
    saved.raw = "{not json";
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await appendUsageRecords([rec("bench-turn")], "workbench");
    expect(saved.writes).toEqual([]);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});
