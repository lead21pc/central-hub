import { makeClaim } from "../evidence";
import type { EstimateEnv, Registry, Services, TransformResult } from "../registry";
import { transformPlugged } from "../registry";
import type { Case, EntityRef, Step } from "../types";

/** Hard cost ceiling per turn, in USD. */
export const DEFAULT_CAP_USD = 1;

const nowIso = (services?: Services) => services?.now?.() ?? new Date().toISOString();

function withStep(c: Case, id: string, f: (s: Step) => Step): Case {
  return { ...c, steps: c.steps.map((s) => (s.id === id ? f(s) : s)) };
}

/**
 * Money already spent or reserved in the current turn: actual cost of finished steps,
 * and the estimate of approved or running ones.
 */
export function committedUsd(c: Case): number {
  return c.steps
    .filter((s) => s.turn === c.turn)
    .reduce((sum, s) => {
      if (s.status === "done" || s.status === "failed") return sum + (s.actualUsd ?? 0);
      if (s.status === "approved" || s.status === "running") return sum + s.estimate.usd;
      return sum;
    }, 0);
}

export function proposeStep(reg: Registry, c: Case, transformId: string, inputs: EntityRef[], now = new Date().toISOString(), env?: EstimateEnv): Case {
  const t = reg.transform(transformId);
  if (!t) throw new Error(`Unknown transform ${transformId}.`);
  const plugged = transformPlugged(t);
  const step: Step = {
    id: `step_${c.steps.length + 1}_${Date.parse(now).toString(36)}`,
    transformId,
    label: t.label,
    inputIds: inputs.map((r) => `${r.kind}:${r.id}`),
    estimate: t.estimate(c, inputs, env),
    status: plugged ? "proposed" : "not_plugged",
    log: plugged ? [] : [`Not plugged in yet: arrives in ${t.milestone}.`],
    createdAt: now,
    turn: c.turn,
    ...(plugged ? {} : { pluggedIn: t.milestone }),
  };
  return { ...c, steps: [...c.steps, step], updatedAt: now };
}

/** Approve a proposed step, or block it when it would take the turn over the cap. */
export function approveStep(c: Case, stepId: string, capUsd = DEFAULT_CAP_USD): Case {
  const step = c.steps.find((s) => s.id === stepId);
  if (!step || (step.status !== "proposed" && step.status !== "blocked_by_cap")) return c;
  if (step.estimate.unknown) {
    return withStep(c, stepId, (s) => ({
      ...s,
      status: "blocked_by_cap",
      log: [...s.log, "Blocked: the price of this step is unknown, so it cannot be checked against the cap."],
    }));
  }
  const total = committedUsd(c) + step.estimate.usd;
  if (total > capUsd + 1e-9) {
    return withStep(c, stepId, (s) => ({
      ...s,
      status: "blocked_by_cap",
      log: [...s.log, `Blocked: this turn would reach $${total.toFixed(3)}, over the $${capUsd.toFixed(2)} cap.`],
    }));
  }
  return withStep(c, stepId, (s) => ({ ...s, status: "approved" }));
}

export function skipStep(c: Case, stepId: string): Case {
  return withStep(c, stepId, (s) => (s.status === "proposed" || s.status === "blocked_by_cap" || s.status === "approved" ? { ...s, status: "skipped" } : s));
}

/** Start a new turn: the cost meter restarts, earlier steps stay in the record. */
export function startNewTurn(c: Case, now = new Date().toISOString()): Case {
  return { ...c, turn: c.turn + 1, updatedAt: now };
}

const s0 = (c: Case, id: string) => c.steps.find((s) => s.id === id);

function applyAdditions(c: Case, r: TransformResult): Case {
  const a = r.add;
  const next: Case = {
    ...c,
    notes: [...c.notes, ...(a.notes ?? [])],
    sources: [...c.sources, ...(a.sources ?? [])],
    reads: [...c.reads, ...(a.reads ?? [])],
    quotes: [...c.quotes, ...(a.quotes ?? [])].map((q) => {
      const check = a.quoteChecks?.find((x) => x.quoteId === q.id);
      return check ? { ...q, verified: check.verified, ...(check.offset !== undefined ? { offset: check.offset } : {}) } : q;
    }),
    candidates: [...c.candidates, ...(a.candidates ?? [])],
    matches: [...c.matches, ...(a.matches ?? [])],
    offers: [...c.offers, ...(a.offers ?? [])].map((o) => {
      const check = a.offerChecks?.find((x) => x.offerId === o.id);
      if (!check) return o;
      const { excluded: _old, ...rest } = o;
      return { ...rest, conditions: check.conditions, ...(check.excluded ? { excluded: check.excluded } : {}) };
    }),
    claims: c.claims,
    ...(a.specDraft ? { specDraft: a.specDraft } : c.specDraft ? { specDraft: c.specDraft } : {}),
    ...(c.modelReads || a.modelReads ? { modelReads: [...(c.modelReads ?? []), ...(a.modelReads ?? [])] } : {}),
  };
  if (a.sourceGroups?.length) {
    const groups = new Map(a.sourceGroups.map((g) => [g.sourceId, g.originGroup]));
    next.sources = next.sources.map((s) => (groups.has(s.id) ? { ...s, originGroup: groups.get(s.id)! } : s));
  }
  // Claims pass through makeClaim against the case as it will be, so no transform can add an unquoted verdict.
  next.claims = [...c.claims, ...(a.claims ?? []).map((cl) => makeClaim(next, cl))];
  if (a.claimUpdates?.length) {
    const updates = new Map(a.claimUpdates.map((u) => [u.claimId, u]));
    next.claims = next.claims.map((cl) => {
      const u = updates.get(cl.id);
      return u ? makeClaim(next, { ...cl, verdict: u.verdict, quoteIds: u.quoteIds, ...(u.readIds ? { readIds: u.readIds } : {}) }) : cl;
    });
  }
  return next;
}

/** Run one approved step. Returns the case with the step finished or failed; never throws for transform errors. */
export async function runStep(reg: Registry, c: Case, stepId: string, services: Services, signal?: AbortSignal, capUsd = DEFAULT_CAP_USD): Promise<Case> {
  const step = c.steps.find((s) => s.id === stepId);
  if (!step || step.status !== "approved") return c;
  const t = reg.transform(step.transformId);
  if (!t?.run) {
    return withStep(c, stepId, (s) => ({ ...s, status: "not_plugged", log: [...s.log, "Transform is not plugged in."] }));
  }
  const inputs: EntityRef[] = step.inputIds.map((x) => {
    const [kind, ...rest] = x.split(":");
    return { kind: kind as EntityRef["kind"], id: rest.join(":") };
  });
  const running = withStep(c, stepId, (s) => ({ ...s, status: "running", log: [...s.log, `Started ${nowIso(services)}.`] }));
  try {
    // This step's own reservation is its estimate; what it may spend is the cap less everything else.
    const capLeftUsd = Math.max(0, capUsd - (committedUsd(running) - step.estimate.usd));
    const result = await t.run({ case: running, inputs, services, signal, stepId, capLeftUsd });
    const merged = applyAdditions(running, result);
    return {
      ...withStep(merged, stepId, (s) => ({ ...s, status: "done", actualUsd: result.actualUsd, ...(result.actualBasis ? { actualBasis: result.actualBasis } : {}), log: [...s.log, ...result.log, `Finished ${nowIso(services)}.`] })),
      updatedAt: nowIso(services),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // A step that failed part-way may still have been billed. Without a measured figure the cap keeps the estimate.
    const measured = (error as { actualUsd?: unknown } | null)?.actualUsd;
    const actualUsd = typeof measured === "number" ? measured : s0(running, stepId)?.estimate.usd ?? 0;
    return withStep(running, stepId, (s) => ({ ...s, status: "failed", actualUsd,
      actualBasis: typeof measured === "number" ? "Measured before the failure" : "Failed before usage was known: counted at the estimate", log: [...s.log, `Failed: ${message}`] }));
  }
}
