import { afterEach,describe,expect,it,vi } from "vitest";
import { type ModelResponse } from "../../adapters/types";
import { createAisBudgetScope } from "../../ais/timeBudget";
import { PRESETS } from "../../ui/providerPresets";
import { DEFAULT_APP_SETTINGS,normalizeAppSettings,normalizeChatSessions } from "../persistence";
import type { ProviderProfile } from "../types";
import { assertLocalBudget,budgetStatus,cycleStart,DEFAULT_LOCAL_BUDGET,EMPTY_LEDGER,parseUsageLedger,resolveLoadedUsageLedger,upsertUsage,usageRecordId,type UsageLedger,type UsageRecord } from "../usageLedger";

const p = { ...DEFAULT_APP_SETTINGS.profiles[0], id: "test:m62:profile", secretRef: "" };
const answer = (text = "answer", n = 10): ModelResponse => ({ text, model: "fixture", usage: { inputTokens: n, outputTokens: 0, totalTokens: n } });
const record = (n?: number, completeness: UsageRecord["completeness"] = n === undefined ? "unknown" : "complete"): UsageRecord => ({
  id: usageRecordId("turn", "main", p.id), turnId: "turn", timestamp: new Date().toISOString(), profileId: p.id,
  executorKind: p.kind, phase: "main", completeness, ...(n !== undefined ? { usage: answer("", n).usage } : {}),
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe("M6.2 compatibility and templates", () => {
  it("defaults old settings to English and retains saved DeepSeek/custom profiles", () => {
    const old = { ...DEFAULT_APP_SETTINGS, uiLanguage: undefined, profiles: [
      { ...p, id: "deepseek", baseUrl: "https://api.deepseek.com/v1", model: "deepseek-chat" },
      { ...p, id: "custom", baseUrl: "https://custom.invalid/v1" }] };
    const loaded = normalizeAppSettings(old);
    expect(loaded.uiLanguage).toBe("en"); expect(loaded.profiles).toEqual(old.profiles);
    expect(normalizeAppSettings({ ...old, uiLanguage: "vi" }).uiLanguage).toBe("vi");
    expect(PRESETS).not.toHaveProperty("deepseek");
    expect(PRESETS.kimi).toMatchObject({ kind: "openai-compatible", model: "kimi-k3.1-pro", streaming: true });
    expect(PRESETS.gemini).toMatchObject({ kind: "openai-compatible", model: "gemini-4-hydrogen", streaming: true });
    expect(old.profiles[1].baseUrl).toBe("https://custom.invalid/v1");
    expect(normalizeChatSessions([{ id: "legacy", title: "unchanged", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), messages: [] }]).sessions).toHaveLength(1);
  });
});

describe("M6.2 ledger and local budgets", () => {
  it("backup recovery never fabricates complete coverage or 100% remaining", () => {
    const recovered = parseUsageLedger(JSON.stringify({ ...EMPTY_LEDGER, incompleteBefore: new Date().toISOString() }));
    const profile = { ...p, localBudget: { ...DEFAULT_LOCAL_BUDGET, enabled: true, tokenBudget: 100, hardBlockEnabled: true } };
    expect(budgetStatus(profile, recovered)).toMatchObject({ completeness: "unknown", remaining: undefined, blocked: false });
    const next = upsertUsage(recovered, [record(30)]);
    expect(budgetStatus(profile, next)).toMatchObject({ completeness: "partial", remaining: 70 });
    expect(parseUsageLedger(JSON.stringify(next))).toEqual(next);
    const reset = { ...profile, localBudget: { ...profile.localBudget, cycle: "manual" as const, manualResetAt: new Date(Date.now() + 1000).toISOString() } };
    expect(budgetStatus(reset, next).completeness).toBe("complete");
  });
  it("warns at 20%, blocks only with opt-in and never invents unknown-only remaining", () => {
    const profile: ProviderProfile = { ...p, localBudget: { ...DEFAULT_LOCAL_BUDGET, enabled: true, tokenBudget: 100 } };
    const ledger = upsertUsage(EMPTY_LEDGER, [record(80)]);
    expect(budgetStatus(profile, ledger)).toMatchObject({ remaining: 20, warn: true, blocked: false });
    const hard = { ...profile, localBudget: { ...profile.localBudget!, hardBlockEnabled: true } };
    expect(() => assertLocalBudget(hard, ledger)).toThrow(/LOCAL_TOKEN_BUDGET/);
    expect(budgetStatus(hard, upsertUsage(EMPTY_LEDGER, [record()]))).toMatchObject({ remaining: undefined, remainingPercent: undefined, blocked: false, completeness: "unknown" });
    expect(budgetStatus(hard, upsertUsage(EMPTY_LEDGER, [record(80, "partial")]))).toMatchObject({ remaining: 20, completeness: "partial", blocked: true });
  });
  it("uses local daily/monthly boundaries and manual reset retains historical records", () => {
    const now = new Date(2026, 11, 3, 17, 15);
    expect(cycleStart({ ...DEFAULT_LOCAL_BUDGET, cycle: "daily" }, now)).toEqual(new Date(2026, 11, 3));
    expect(cycleStart(DEFAULT_LOCAL_BUDGET, now)).toEqual(new Date(2026, 11, 1));
    const ledger = upsertUsage(EMPTY_LEDGER, [record(80)]);
    const profile = { ...p, localBudget: { ...DEFAULT_LOCAL_BUDGET, cycle: "manual" as const, manualResetAt: new Date(Date.now() + 1000).toISOString() } };
    expect(budgetStatus(profile, ledger).knownUsed).toBe(0); expect(ledger.records).toHaveLength(1);
  });
  it("M4b-A/B: recovers from status=ok with malformed ledger schema, marks incomplete history, and persists subsequent usage", () => {
    const nowIso = "2026-12-12T10:00:00.000Z";
    const resolved = resolveLoadedUsageLedger({
      envelope: { status: "ok", raw: JSON.stringify({ version: 1, records: [{ broken: true }] }) },
      inMemoryLedger: EMPTY_LEDGER,
      nowIso,
    });
    expect(resolved.ready).toBe(true);
    expect(resolved.recovered).toBe(true);
    expect(resolved.shouldPersist).toBe(true);
    expect(resolved.recoveryReason).toBeTruthy();
    expect(resolved.ledger.incompleteBefore).toBe(nowIso);
    expect(resolved.ledger.records).toEqual([]);

    const afterTurn = upsertUsage(resolved.ledger, [record(40)]);
    const reloaded = resolveLoadedUsageLedger({
      envelope: { status: "ok", raw: JSON.stringify(afterTurn) },
      inMemoryLedger: EMPTY_LEDGER,
      nowIso: "2026-12-12T10:05:00.000Z",
    });
    expect(reloaded.ready).toBe(true);
    expect(reloaded.recovered).toBe(false);
    expect(reloaded.shouldPersist).toBe(false);
    expect(reloaded.ledger.records).toHaveLength(1);
    expect(reloaded.ledger.incompleteBefore).toBe(nowIso);
  });
  it("M4b-C/D: early in-memory records before ledger load trigger persistence while clean valid loads do not", () => {
    const earlyRecord = record(25);
    const inMem: UsageLedger = upsertUsage(EMPTY_LEDGER, [earlyRecord]);
    const withEarly = resolveLoadedUsageLedger({
      envelope: { status: "ok", raw: JSON.stringify(EMPTY_LEDGER) },
      inMemoryLedger: inMem,
    });
    expect(withEarly.ready).toBe(true);
    expect(withEarly.recovered).toBe(false);
    expect(withEarly.shouldPersist).toBe(true);
    expect(withEarly.ledger.records).toEqual([earlyRecord]);
    expect(withEarly.ledger.incompleteBefore).toBeUndefined();

    const cleanLoad = resolveLoadedUsageLedger({
      envelope: { status: "ok", raw: JSON.stringify(withEarly.ledger) },
      inMemoryLedger: EMPTY_LEDGER,
    });
    expect(cleanLoad.ready).toBe(true);
    expect(cleanLoad.recovered).toBe(false);
    expect(cleanLoad.shouldPersist).toBe(false);
    expect(cleanLoad.ledger.incompleteBefore).toBeUndefined();
    expect(cleanLoad.ledger.records).toEqual([earlyRecord]);
  });
});

describe("M6.2 scoped AIS time budget", () => {
  it("cleans up timers and user listeners; user Stop dominates an expiry race", () => {
    vi.useFakeTimers(); const user = new AbortController();
    const scope = createAisBudgetScope(user.signal, 1); vi.advanceTimersByTime(1000);
    expect(scope.expired).toBe(true); expect(user.signal.aborted).toBe(false);
    user.abort(); expect(scope.expired).toBe(false); scope.dispose();
    const next = createAisBudgetScope(undefined, 1); next.dispose(); vi.advanceTimersByTime(1000);
    expect(next.signal.aborted).toBe(false); expect(vi.getTimerCount()).toBe(0);
  });
});
