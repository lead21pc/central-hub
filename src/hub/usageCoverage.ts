import {
  classifyExecutionError,
  type ModelAdapter,
  type TokenUsage,
  type UsageCompleteness,
  type UsageCoverage,
} from "../adapters/types";

import type { ProviderProfile } from "./types";
import { aggregateUsage, usageRecordId, type UsagePhase, type UsageRecord } from "./usageLedger";
type Phase = UsagePhase;
type Receipt = { known: boolean; complete: boolean; usage?: TokenUsage; profile?: ProviderProfile };

// Per-turn receipts: coverage never infers missing amounts. Retain returned usage even
// when Stop subsequently prevents the terminal result from being accepted as success.
export class TurnUsageCoverage {
  constructor(private readonly options?: {
    turnId: string; timestamp: string;
    onRecords?: (records: UsageRecord[]) => void;
    beforeDispatch?: (profile: ProviderProfile, records: UsageRecord[]) => void;
  }) {}

  get records(): UsageRecord[] {
    if (!this.options) return [];
    const groups = new Map<string, UsageRecord[]>();
    for (const [phase, receipts] of Object.entries(this.attempts)) {
      for (const a of receipts) {
        if (!a.profile) continue;
        const id = usageRecordId(this.options.turnId, phase as Phase, a.profile.id);
        const r: UsageRecord = { id, turnId: this.options.turnId, timestamp: this.options.timestamp,
          profileId: a.profile.id, executorKind: a.profile.kind, phase: phase as Phase,
          ...(a.usage ? { usage: a.usage } : {}), completeness: a.complete ? "complete" : a.known ? "partial" : "unknown" };
        groups.set(id, [...(groups.get(id) ?? []), r]);
      }
    }
    return [...groups.values()].map((rs) => {
      const aggregate = aggregateUsage(rs);
      const usage = rs.reduce<TokenUsage>((sum, r) => ({ inputTokens: sum.inputTokens + (r.usage?.inputTokens ?? 0),
        outputTokens: sum.outputTokens + (r.usage?.outputTokens ?? 0), totalTokens: sum.totalTokens + (r.usage?.totalTokens ?? 0),
        cachedTokens: (sum.cachedTokens ?? 0) + (r.usage?.cachedTokens ?? 0),
        cacheWriteTokens: (sum.cacheWriteTokens ?? 0) + (r.usage?.cacheWriteTokens ?? 0) }), { inputTokens: 0, outputTokens: 0, totalTokens: 0 });
      return { ...rs[0], ...(aggregate.hasKnown ? { usage } : { usage: undefined }), completeness: aggregate.completeness };
    });
  }

  private attempts: Record<Phase, Array<Receipt>> = {
    router: [], ais: [], main: [],
  };

  async observe<T extends { usage?: (Pick<TokenUsage, "inputTokens" | "outputTokens" | "totalTokens"> & { cachedTokens?: number | null; cacheWriteTokens?: number | null }) | null; usageCompleteness?: UsageCompleteness }>(
    phase: Phase, call: () => Promise<T>, codex = false, profile?: ProviderProfile
  ): Promise<T> {
    if (profile) this.options?.beforeDispatch?.(profile, this.records);
    try {
      const result = await call();
      const u = result.usage;
      const known = !!u && [u.inputTokens, u.outputTokens, u.totalTokens]
        .every((n) => Number.isFinite(n) && n >= 0);
      this.attempts[phase].push({
        known, profile,
        complete: known && !codex && (result.usageCompleteness ?? "complete") === "complete",
        ...(known && u ? { usage: { inputTokens: u.inputTokens, outputTokens: u.outputTokens,
          totalTokens: u.totalTokens, ...(u.cachedTokens ? { cachedTokens: u.cachedTokens } : {}),
          ...(u.cacheWriteTokens ? { cacheWriteTokens: u.cacheWriteTokens } : {}) } } : {}),
      });
      this.options?.onRecords?.(this.records);
      return result;
    } catch (err) {
      // A proven pre-dispatch rejection contributes no token-consuming attempt.
      if (classifyExecutionError(err) !== "not_executed") {
        this.attempts[phase].push({ known: false, complete: false, profile });
      }
      this.options?.onRecords?.(this.records);
      throw err;
    }
  }

  knownUsage(phase: Phase): TokenUsage | undefined {
    const items = this.attempts[phase].flatMap((attempt) => attempt.usage ? [attempt.usage] : []);
    if (items.length === 0) return undefined;
    const sum: TokenUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
    for (const u of items) {
      sum.inputTokens += u.inputTokens; sum.outputTokens += u.outputTokens; sum.totalTokens += u.totalTokens;
      if (u.cachedTokens) sum.cachedTokens = (sum.cachedTokens ?? 0) + u.cachedTokens;
      if (u.cacheWriteTokens) sum.cacheWriteTokens = (sum.cacheWriteTokens ?? 0) + u.cacheWriteTokens;
    }
    return sum;
  }

  adapter(adapter: ModelAdapter, phase: Phase, turnId: string): ModelAdapter {
    return {
      profile: adapter.profile, capabilities: adapter.capabilities,
      complete: (req) => this.observe(phase, () => adapter.complete({ ...req, turnId }), adapter.profile.kind === "cli-codex", adapter.profile),
      stream: (req, onDelta) => this.observe(phase, () => adapter.stream({ ...req, turnId }, onDelta), adapter.profile.kind === "cli-codex", adapter.profile),
      testConnection: () => adapter.testConnection(),
    };
  }

  get value(): UsageCoverage {
    const classify = (items: Array<{ known: boolean; complete: boolean }>): UsageCompleteness | undefined =>
      items.length === 0 ? undefined : items.every((a) => a.complete) ? "complete"
        : items.some((a) => a.known) ? "partial" : "unknown";
    return Object.fromEntries(Object.entries({
      router: classify(this.attempts.router), ais: classify(this.attempts.ais),
      main: classify(this.attempts.main), total: classify(Object.values(this.attempts).flat()),
    }).filter(([, value]) => value !== undefined)) as UsageCoverage;
  }
}
