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
} from "../bridge/tauriBridge";
import type { LegacyAskResult } from "../core/registry";
import { DEFAULT_AIS_SETTINGS, DEFAULT_FALLBACK_SETTINGS, runCentralHubTurn } from "../hub/orchestrator";
import { assertLocalBudget, EMPTY_LEDGER, resolveLoadedUsageLedger } from "../hub/usageLedger";

/**
 * The "Hỏi nhanh (pipeline cũ)" service: one turn of the current Central Hub pipeline with the
 * saved main profile, no chat history. The local token budget is checked before sending; usage
 * from the workbench is not yet written to the usage panel (real cost per step arrives in M2).
 */
export async function legacyAskViaTauri(question: string, signal?: AbortSignal): Promise<LegacyAskResult> {
  const settings = await loadSettings();
  if (!settings) throw new Error("No saved settings yet: add a model profile in the chat tab's Settings first.");
  const profile = settings.profiles.find((p) => p.id === settings.activeMainProfileId) ?? settings.profiles[0];
  if (!profile) throw new Error("No model profile: add one in Settings.");
  const transports = {
    http: { json: httpJsonRequest, stream: httpStreamRequest },
    cli: { checkTool: checkCliTool, runProcess: cliRunProcess, codexTurn: cliCodexTurn },
  };
  const ledger = resolveLoadedUsageLedger({ envelope: await loadUsageLedgerEnvelope(), inMemoryLedger: EMPTY_LEDGER });
  const fallbackCfg = { ...DEFAULT_FALLBACK_SETTINGS, ...(settings.fallback ?? {}) };
  const fallbackProfile = settings.profiles.find((p) => p.id === fallbackCfg.apiProfileId && p.kind === "openai-compatible");
  const turnId = crypto.randomUUID();
  const result = await runCentralHubTurn({
    turnId,
    userText: question,
    history: [],
    mainAdapter: createModelAdapter(profile, transports),
    fallbackApiAdapter: fallbackProfile ? createModelAdapter(fallbackProfile, transports) : null,
    aisSettings: { ...DEFAULT_AIS_SETTINGS, ...(settings.ais ?? {}) },
    fallbackSettings: fallbackCfg,
    aisTransport: createTauriAisTransport(turnId),
    beforeDispatch: (p) => { if (ledger.ready) assertLocalBudget(p, ledger.ledger); },
    signal,
  });
  return { answer: result.answer, model: result.trace.mainModel, ...(result.trace.totalUsage ? { usage: result.trace.totalUsage } : {}) };
}
