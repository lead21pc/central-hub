import { ExecutionError, type TokenUsage, type UsageCompleteness } from "../adapters/types";
import type { LocalTokenBudget, ProviderKind, ProviderProfile } from "./types";

export type UsagePhase = "router" | "ais" | "main";
export interface UsageRecord {
  id: string;
  turnId: string;
  sessionId?: string;
  timestamp: string;
  profileId: string;
  executorKind: ProviderKind;
  phase: UsagePhase;
  usage?: TokenUsage;
  completeness: UsageCompleteness;
}
export interface UsageLedger { version: 1; records: UsageRecord[]; incompleteBefore?: string }
export const EMPTY_LEDGER: UsageLedger = { version: 1, records: [] };
export const DEFAULT_LOCAL_BUDGET: LocalTokenBudget = {
  enabled: false, tokenBudget: null, cycle: "monthly", warnRemainingPercent: 20,
  hardBlockEnabled: false, blockRemainingPercent: 20,
};

export function normalizeBudget(raw: unknown): LocalTokenBudget {
  const b = (raw && typeof raw === "object" ? raw : {}) as Partial<LocalTokenBudget>;
  return {
    enabled: b.enabled === true,
    tokenBudget: typeof b.tokenBudget === "number" && Number.isFinite(b.tokenBudget) && b.tokenBudget > 0 ? b.tokenBudget : null,
    cycle: b.cycle === "daily" || b.cycle === "manual" ? b.cycle : "monthly",
    warnRemainingPercent: 20,
    hardBlockEnabled: b.hardBlockEnabled === true,
    blockRemainingPercent: b.blockRemainingPercent === 0 ? 0 : 20,
    ...(typeof b.manualResetAt === "string" && Number.isFinite(Date.parse(b.manualResetAt)) ? { manualResetAt: b.manualResetAt } : {}),
  };
}

export function usageRecordId(turnId: string, phase: UsagePhase, profileId: string): string {
  return JSON.stringify([turnId, phase, profileId]);
}
export function upsertUsage(ledger: UsageLedger, incoming: readonly UsageRecord[]): UsageLedger {
  const records = new Map(ledger.records.map((r) => [r.id, r]));
  incoming.forEach((r) => records.set(r.id, r));
  return { ...ledger, version: 1, records: [...records.values()] };
}

// Reject malformed accounting rather than silently treating lost records as zero.
// Copy only accounting fields: no prompts, secrets, responses or trace objects.
export function parseUsageLedger(raw: string | null | undefined): UsageLedger {
  if (!raw) return { version: 1, records: [] };
  const obj = JSON.parse(raw.replace(/^\uFEFF/, ""));
  if (obj?.version !== 1 || !Array.isArray(obj.records)) throw new Error("Invalid usage ledger schema");
  if (obj.incompleteBefore !== undefined && (typeof obj.incompleteBefore !== "string" || !Number.isFinite(Date.parse(obj.incompleteBefore)))) {
    throw new Error("Invalid usage ledger recovery marker");
  }
  const records: UsageRecord[] = obj.records.map((r: UsageRecord) => {
    if (!r || typeof r.turnId !== "string" || typeof r.profileId !== "string"
      || !["router", "ais", "main"].includes(r.phase)
      || !["openai-compatible", "cli-codex", "cli-claude"].includes(r.executorKind)
      || !["complete", "partial", "unknown"].includes(r.completeness)
      || !Number.isFinite(Date.parse(r.timestamp))
      || r.id !== usageRecordId(r.turnId, r.phase, r.profileId)
      || (r.completeness !== "unknown" && !r.usage)
      || (r.usage && ![r.usage.inputTokens, r.usage.outputTokens, r.usage.totalTokens, r.usage.cachedTokens ?? 0, r.usage.cacheWriteTokens ?? 0]
        .every((n) => typeof n === "number" && Number.isFinite(n) && n >= 0))) {
      throw new Error("Invalid usage ledger record");
    }
    return {
      id: r.id, turnId: r.turnId, timestamp: r.timestamp, profileId: r.profileId,
      ...(typeof r.sessionId === "string" ? { sessionId: r.sessionId } : {}),
      executorKind: r.executorKind, phase: r.phase, completeness: r.completeness,
      ...(r.usage ? { usage: { inputTokens: r.usage.inputTokens, outputTokens: r.usage.outputTokens,
        totalTokens: r.usage.totalTokens, ...(r.usage.cachedTokens !== undefined ? { cachedTokens: r.usage.cachedTokens } : {}),
        ...(r.usage.cacheWriteTokens !== undefined ? { cacheWriteTokens: r.usage.cacheWriteTokens } : {}) } } : {}),
    };
  });
  return { ...upsertUsage(EMPTY_LEDGER, records), ...(obj.incompleteBefore ? { incompleteBefore: obj.incompleteBefore } : {}) };
}

export interface UsageLedgerLoadResolution {
  ledger: UsageLedger;
  ready: boolean;
  recovered: boolean;
  shouldPersist: boolean;
  recoveryReason: string | null;
}

const RECOVERED_ENVELOPE_STATUSES = new Set([
  "quarantined_corrupt",
  "recovered_from_backup",
  "recovered_in_memory_restore_failed",
]);

export function resolveLoadedUsageLedger(params: {
  envelope: { status: string; raw?: string | null; detail?: string | null };
  inMemoryLedger: UsageLedger;
  nowIso?: string;
}): UsageLedgerLoadResolution {
  const nowIso = params.nowIso ?? new Date().toISOString();
  const envelopeRecovered = RECOVERED_ENVELOPE_STATUSES.has(params.envelope.status);
  const hadInMemoryRecords = params.inMemoryLedger.records.length > 0;

  let base: UsageLedger;
  let recovered = envelopeRecovered;
  let recoveryReason: string | null = null;
  try {
    base = parseUsageLedger(params.envelope.raw);
  } catch (err) {
    base = { version: 1, records: [], incompleteBefore: nowIso };
    recovered = true;
    recoveryReason = err instanceof Error ? err.message : String(err);
  }

  const next = upsertUsage(base, params.inMemoryLedger.records);
  if (
    params.inMemoryLedger.incompleteBefore &&
    (!next.incompleteBefore || next.incompleteBefore < params.inMemoryLedger.incompleteBefore)
  ) {
    next.incompleteBefore = params.inMemoryLedger.incompleteBefore;
  }
  if (recovered) {
    next.incompleteBefore = nowIso;
  }

  return {
    ledger: next,
    ready: true,
    recovered,
    shouldPersist: recovered || hadInMemoryRecords,
    recoveryReason,
  };
}

export function aggregateUsage(records: readonly UsageRecord[], gap = false) {
  const known = records.filter((r) => r.usage !== undefined);
  const completeness: UsageCompleteness = !gap && records.every((r) => r.completeness === "complete") ? "complete"
    : known.length > 0 ? "partial" : "unknown";
  return {
    knownUsed: known.reduce((n, r) => n + r.usage!.totalTokens, 0),
    hasKnown: (!gap && records.length === 0) || known.length > 0,
    completeness,
  };
}
export function cycleStart(budget: LocalTokenBudget, now = new Date()): Date {
  if (budget.cycle === "manual") return new Date(budget.manualResetAt ?? 0);
  return new Date(now.getFullYear(), now.getMonth(), budget.cycle === "daily" ? now.getDate() : 1);
}
export function budgetStatus(profile: ProviderProfile, ledger: UsageLedger, now = new Date()) {
  const budget = normalizeBudget(profile.localBudget);
  const start = cycleStart(budget, now);
  const aggregate = aggregateUsage(ledger.records.filter((r) => r.profileId === profile.id
    && Date.parse(r.timestamp) >= start.getTime() && Date.parse(r.timestamp) <= now.getTime()),
    !!ledger.incompleteBefore && start.getTime() <= Date.parse(ledger.incompleteBefore));
  const remaining = budget.tokenBudget !== null && aggregate.hasKnown
    ? Math.max(0, budget.tokenBudget - aggregate.knownUsed) : undefined;
  const remainingPercent = remaining !== undefined && budget.tokenBudget
    ? 100 * remaining / budget.tokenBudget : undefined;
  const warn = budget.enabled && remainingPercent !== undefined && remainingPercent <= budget.warnRemainingPercent;
  return { ...aggregate, budget, start, remaining, remainingPercent, warn,
    blocked: budget.enabled && budget.hardBlockEnabled && remainingPercent !== undefined
      && remainingPercent <= budget.blockRemainingPercent };
}
export function assertLocalBudget(profile: ProviderProfile, ledger: UsageLedger): void {
  if (budgetStatus(profile, ledger).blocked) {
    throw new ExecutionError("not_executed", `LOCAL_TOKEN_BUDGET: ${profile.id}`);
  }
}
