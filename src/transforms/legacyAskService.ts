import { createModelAdapter } from "../adapters/factory";
import { createTauriAisTransport } from "../ais/tauriAisTransport";
import {
  checkCliTool,
  cliCodexTurn,
  cliRunProcess,
  httpJsonRequest,
  httpStreamRequest,
  loadSettings,
  loadUsageLedgerEnvelope,
  saveUsageLedger,
} from "../bridge/tauriBridge";
import { modelCostUsd, priceFor } from "../core/pricing";
import { DEFAULT_CAP_USD } from "../core/steps/engine";
import type { LegacyAskResult } from "../core/registry";
import { DEFAULT_AIS_SETTINGS, DEFAULT_FALLBACK_SETTINGS, runCentralHubTurn } from "../hub/orchestrator";
import type { CurrentTurnTrace } from "../hub/types";
import { assertLocalBudget, EMPTY_LEDGER, parseUsageLedger, resolveLoadedUsageLedger, upsertUsage, type UsageRecord } from "../hub/usageLedger";

export interface LegacyTurn {
  answer: string;
  trace: CurrentTurnTrace;
  usageRecords: UsageRecord[];
}

let ledgerQueue: Promise<void> = Promise.resolve();

/**
 * Add usage records to the saved usage ledger, so workbench and measurement runs show in the
 * chat tab's usage panel and count against its local budget. Records are only ever added. If the
 * saved ledger cannot be read, nothing is written, so a damaged file is never replaced.
 */
export function appendUsageRecords(records: readonly UsageRecord[], sessionId: string): Promise<void> {
  if (!records.length) return ledgerQueue;
  ledgerQueue = ledgerQueue.then(async () => {
    const envelope = await loadUsageLedgerEnvelope();
    const saved = parseUsageLedger(envelope.raw);
    await saveUsageLedger(upsertUsage(saved, records.map((r) => ({ ...r, sessionId }))));
  }).catch((error) => { console.warn("Usage ledger not updated:", error); });
  return ledgerQueue;
}

/**
 * One turn of the current Central Hub pipeline with the saved main profile and no chat history.
 * The local token budget is checked before sending, and usage is added to the usage ledger.
 */
export interface LegacyTurnOptions {
  sessionId: string;
  signal?: AbortSignal;
  /** Stop the turn once reported usage passes this many USD. */
  capUsd?: number;
  /** Profile to run on. Default: the chat tab's main profile. */
  profileId?: string;
  /** Refuse to start when the cap cannot be applied: a CLI profile, or a model with no price on file. */
  requirePrice?: boolean;
}

/** A saved model profile, as the measurement tab lists it. No secrets: keys stay in the credential store. */
export interface ProfileChoice {
  id: string;
  name: string;
  kind: string;
  model: string;
  isMain: boolean;
  priced: boolean;
}

export async function listProfilesViaTauri(): Promise<ProfileChoice[]> {
  const settings = await loadSettings();
  if (!settings) return [];
  return settings.profiles.map((p) => ({
    id: p.id, name: p.name, kind: p.kind, model: p.model, isMain: p.id === settings.activeMainProfileId,
    priced: p.kind === "openai-compatible" && priceFor(p.model) !== null,
  }));
}

export async function runLegacyTurnViaTauri(question: string, opts: LegacyTurnOptions): Promise<LegacyTurn> {
  const { sessionId, signal, capUsd } = opts;
  const settings = await loadSettings();
  if (!settings) throw new Error("No saved settings yet: add a model profile in the chat tab's Settings first.");
  const profile = (opts.profileId ? settings.profiles.find((p) => p.id === opts.profileId) : undefined)
    ?? settings.profiles.find((p) => p.id === settings.activeMainProfileId) ?? settings.profiles[0];
  if (!profile) throw new Error("No model profile: add one in Settings.");
  if (opts.profileId && profile.id !== opts.profileId) throw new Error("The chosen profile no longer exists: pick another one.");
  if (opts.requirePrice && (profile.kind !== "openai-compatible" || priceFor(profile.model) === null)) {
    throw new Error(`The cap cannot be applied to ${profile.name} (${profile.model}): pick an API profile whose model has a price on file.`);
  }
  const transports = {
    http: { json: httpJsonRequest, stream: httpStreamRequest },
    cli: { checkTool: checkCliTool, runProcess: cliRunProcess, codexTurn: cliCodexTurn },
  };
  const ledger = resolveLoadedUsageLedger({ envelope: await loadUsageLedgerEnvelope(), inMemoryLedger: EMPTY_LEDGER });
  const fallbackCfg = { ...DEFAULT_FALLBACK_SETTINGS, ...(settings.fallback ?? {}) };
  const fallbackProfile = settings.profiles.find((p) => p.id === fallbackCfg.apiProfileId && p.kind === "openai-compatible");
  const turnId = crypto.randomUUID();
  let usageRecords: UsageRecord[] = [];
  // The cap stops the turn as soon as reported usage passes it. Usage with no price on file cannot be capped.
  const stop = new AbortController();
  const onOuterAbort = () => stop.abort();
  signal?.addEventListener("abort", onOuterAbort, { once: true });
  if (signal?.aborted) stop.abort();
  const spentUsd = () => {
    const sum = usageRecords.reduce((a, r) => ({ i: a.i + (r.usage?.inputTokens ?? 0), o: a.o + (r.usage?.outputTokens ?? 0), c: a.c + (r.usage?.cachedTokens ?? 0), w: a.w + (r.usage?.cacheWriteTokens ?? 0) }), { i: 0, o: 0, c: 0, w: 0 });
    return modelCostUsd(profile.model, sum.i, sum.o, sum.c, sum.w);
  };
  let capped = false;
  try {
    const result = await runCentralHubTurn({
      turnId,
      userText: question,
      history: [],
      mainAdapter: createModelAdapter(profile, transports),
      fallbackApiAdapter: fallbackProfile ? createModelAdapter(fallbackProfile, transports) : null,
      aisSettings: { ...DEFAULT_AIS_SETTINGS, ...(settings.ais ?? {}) },
      fallbackSettings: fallbackCfg,
      aisTransport: createTauriAisTransport(turnId),
      onUsageRecords: (records) => {
        usageRecords = upsertUsage({ version: 1, records: usageRecords }, records).records;
        const spent = spentUsd();
        if (capUsd !== undefined && spent !== null && spent > capUsd && !capped) { capped = true; stop.abort(); }
      },
      beforeDispatch: (p) => { if (ledger.ready) assertLocalBudget(p, upsertUsage(ledger.ledger, usageRecords)); },
      signal: stop.signal,
    });
    return { answer: result.answer, trace: result.trace as CurrentTurnTrace, usageRecords };
  } catch (error) {
    const spent = spentUsd();
    const message = capped ? `Stopped at the $${capUsd!.toFixed(2)} cap after $${(spent ?? 0).toFixed(3)}.` : error instanceof Error ? error.message : String(error);
    throw Object.assign(new Error(message), { ...(spent !== null ? { actualUsd: spent } : {}), ...(capped ? { stoppedAtCap: true } : {}) });
  } finally {
    signal?.removeEventListener("abort", onOuterAbort);
    void appendUsageRecords(usageRecords, sessionId);
  }
}

/** The "Hỏi nhanh (pipeline cũ)" service used by the workbench. */
export async function legacyAskViaTauri(question: string, signal?: AbortSignal): Promise<LegacyAskResult> {
  const turn = await runLegacyTurnViaTauri(question, { sessionId: "workbench", signal, capUsd: DEFAULT_CAP_USD });
  return { answer: turn.answer, model: turn.trace.mainModel, ...(turn.trace.totalUsage ? { usage: turn.trace.totalUsage } : {}) };
}
