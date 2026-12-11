import { afterEach,describe,expect,it,vi } from "vitest";
import { type ModelResponse } from "../../adapters/types";
import { createAisBudgetScope } from "../../ais/timeBudget";
import { PRESETS } from "../../ui/providerPresets";
import { DEFAULT_APP_SETTINGS,normalizeAppSettings,normalizeChatSessions } from "../persistence";
import type { ProviderProfile } from "../types";
import { assertLocalBudget,budgetStatus,cycleStart,DEFAULT_LOCAL_BUDGET,EMPTY_LEDGER,parseUsageLedger,upsertUsage,usageRecordId,type UsageRecord } from "../usageLedger";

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
