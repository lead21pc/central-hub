import { createModelAdapter } from "../adapters/factory";
import { createTauriAisTransport } from "../ais/tauriAisTransport";
import {
  checkCliTool,
  cliCodexTurn,
  cliRunProcess,
  httpJsonRequest,
  httpStreamRequest,
  loadSettings,
} from "../bridge/tauriBridge";
import { priceFor } from "../core/pricing";
import type { LoopModelCall, LoopModelResult, SearchHit } from "../core/registry";
import { DEFAULT_AIS_SETTINGS } from "../hub/orchestrator";
import { usageRecordId } from "../hub/usageLedger";
import { LOOP_MODEL_DEFAULT } from "./aisLoop";
import { appendUsageRecords } from "./legacyAskService";

/** The API profile whose key and endpoint the loop uses, and the model it asks for there. */
export interface LoopModelChoice {
  profileId: string;
  model: string;
}

export const LOOP_MODEL_KEY = "ais.loopModel.v1";

export function loadLoopChoice(storage: Pick<Storage, "getItem">): LoopModelChoice | null {
  try {
    const raw = JSON.parse(storage.getItem(LOOP_MODEL_KEY) ?? "null") as Partial<LoopModelChoice> | null;
    return raw && typeof raw.profileId === "string" && typeof raw.model === "string" && priceFor(raw.model) ? { profileId: raw.profileId, model: raw.model } : null;
  } catch { return null; }
}

export function saveLoopChoice(storage: Pick<Storage, "setItem">, choice: LoopModelChoice): void {
  try { storage.setItem(LOOP_MODEL_KEY, JSON.stringify(choice)); } catch { /* storage unavailable */ }
}

/** The first OpenAI-compatible API profile, with gpt-6.1-terra. CLI profiles are never used: their cost cannot be capped. */
export function defaultLoopChoice(profiles: Array<{ id: string; kind: string; isMain: boolean }>): LoopModelChoice | null {
  const api = profiles.filter((p) => p.kind === "openai-compatible");
  const p = api.find((x) => x.isMain) ?? api[0];
  return p ? { profileId: p.id, model: LOOP_MODEL_DEFAULT } : null;
}

const transports = {
  http: { json: httpJsonRequest, stream: httpStreamRequest },
  cli: { checkTool: checkCliTool, runProcess: cliRunProcess, codexTurn: cliCodexTurn },
};

/**
 * One model call of the loop on the chosen profile and model. The rules go first with a cache
 * breakpoint, the data after them; usage is added to the usage ledger like any other call.
 */
export function createLoopModelViaTauri(choice: () => LoopModelChoice | null) {
  return async function model(call: LoopModelCall): Promise<LoopModelResult> {
    const picked = choice();
    if (!picked) throw new Error("No model for the AIS loop: pick an API profile and model above the case list.");
    const settings = await loadSettings();
    const profile = settings?.profiles.find((p) => p.id === picked.profileId);
    if (!profile) throw new Error("The profile chosen for the AIS loop no longer exists: pick another one.");
    if (profile.kind !== "openai-compatible") throw new Error("The AIS loop runs only on an API profile, so its cost can be capped.");
    if (!priceFor(picked.model)) throw new Error(`No price on file for ${picked.model}: the cap cannot be applied.`);
    const turnId = `ais-loop:${crypto.randomUUID()}`;
    const ask = (model: string) => createModelAdapter({ ...profile, model }, transports).complete({
      turnId, instructions: call.instructions, cacheablePrefixChars: call.instructions.length,
      messages: [{ role: "user", content: call.input }], jsonMode: true, jsonSchema: call.schema,
      reasoningEffort: call.effort, signal: call.signal,
    });
    const wanted = call.model && priceFor(call.model) ? call.model : picked.model;
    let res;
    let used = wanted;
    try { res = await ask(wanted); } catch (error) {
      // A profile whose key or endpoint does not offer the smaller model falls back to the loop's own model.
      if (wanted === picked.model || call.signal?.aborted || !isModelUnavailable(error)) throw error;
      used = picked.model;
      res = await ask(used);
    }
    void appendUsageRecords([{
      id: usageRecordId(turnId, "ais", profile.id), turnId, timestamp: new Date().toISOString(), profileId: profile.id,
      executorKind: profile.kind, phase: "ais", ...(res.usage ? { usage: res.usage } : {}), completeness: res.usage ? "complete" : "unknown",
    }], "workbench");
    return { text: res.text, model: res.model || used, ...(res.usage ? { usage: res.usage } : {}) };
  };
}

/** An error that says the endpoint does not serve the requested model. */
export function isModelUnavailable(error: unknown): boolean {
  const m = error instanceof Error ? error.message : String(error);
  return /\b(404|400)\b/.test(m) && /model/i.test(m) || /model[^.]*(not found|does not exist|not available|unsupported)/i.test(m);
}

/** Brave web search with the key saved in Windows Credential Manager. */
export async function braveSearchViaTauri(query: string, count: number, signal?: AbortSignal): Promise<SearchHit[]> {
  const settings = await loadSettings();
  const secretRef = settings?.ais?.braveSecretRef ?? DEFAULT_AIS_SETTINGS.braveSecretRef;
  return createTauriAisTransport().braveSearch(query, count, secretRef, signal);
}
