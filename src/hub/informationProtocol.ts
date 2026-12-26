import { SPECIALISTS, type SpecialistId } from "./applicationContext";
import type { EvidenceNeed, Finding, InformationAttempt, InformationSource, Task, TaskResult } from "./taskState";
import { stripCodeBlocksAndSpans } from "../ais/citationAndBoundary";

export const PROTOCOL = `Return a single JSON object, no prose outside JSON. No execution state fields are allowed.
Initial response (a single direct task with no evidence needs or dependencies may use evaluations:[] and RESPOND complete:true):
{"tasks":[{"id":"T1","objective":"...","constraints":[],"dependencies":[],"specialistContributions":[],"specialistDecisionBasis":"Baseline is sufficient for this single factual question.","evidenceNeeds":[{"id":"E1","question":"...","constraints":[]}]}],"evaluations":[],"nextStep":{"action":"SEARCH|READ|RESPOND",...}}
Research response: {"evaluations":[{"taskId":"T1","evidenceNeeds":[{"id":"E1","question":"...","constraints":[],"sufficient":false,"findings":[]}],"sufficient":false,"result":null,"unresolved":[]}],"nextStep":{...}}
Omit tasks after initial resolution. Accepted tasks/objectives/constraints/dependencies are locked. Evidence needs are upserts, never deletions. Existing need constraints are locked, questions may be refined within the objective. New need IDs must be unique across this turn.
Specialist IDs available are listed separately; select them only on initial tasks. Each initial task requires a nonempty specialistDecisionBasis: a short summary of why the selected contributions materially affect reasoning/evaluation, or why baseline is sufficient for an empty selection. Do not provide private reasoning. specialistContributions alone defines specialist state; the basis is not proof of semantic correctness. Research must not change specialist selection or decision basis. Any selected specialist requires reevaluation with its instruction before its task result or next step can be used.
Finding: {"text":"...","sourceIds":["E1:S1"],"conditions":[],"conflicts":[],"gaps":[],"support":"supported|partial|unsupported"}. Do not mark a need sufficient with gaps/conflicts or without supported findings grounded in successful reads.
Result: {"text":"...","sourceIds":[],"currentCheckSourceIds":[]}. Include all cited IDs. Current/freshness claims require currentCheckSourceIds with current successful actions. Use exact source URLs in Markdown citations. Never cite unread sources as support.
SEARCH: {"action":"SEARCH","taskId":"T1","evidenceNeedId":"E1","query":"...","reason":"material gap this can reduce"}
READ: {"action":"READ","taskId":"T1","evidenceNeedId":"E1","url":"https://...","reason":"material gap this can reduce"}
RESPOND: {"action":"RESPOND","answer":"final synthesis","sourceIds":[],"currentCheckSourceIds":[],"complete":true}. complete must be false if any accepted task/need, dependency or blocker remains unresolved. Give useful independent results and explain the gaps.
At most one nextStep. Use task evaluation sufficient only when all requirements, not merely tool execution, are satisfied. Do not restart a sufficient need. Do not open unrelated objectives. When toolAvailability.search is false, READ a known relevant URL instead of SEARCH. If tools unavailable or budgets exhausted, RESPOND partially with explicit gaps.`;

type Obj = Record<string, unknown>;
// Native schemas constrain structure only. parseProposal/applyEvaluations still
// own semantic acceptance, references, evidence support and execution truth.
const textSchema = { type: "string" };
const stringsSchema = { type: "array", items: textSchema };
function protocolObject<T extends Record<string, unknown>>(properties: T) {
  return { type: "object", properties, required: Object.keys(properties), additionalProperties: false };
}
const needProperties = { id: textSchema, question: textSchema, constraints: stringsSchema };
const resultSchema = protocolObject({ text: textSchema, sourceIds: stringsSchema, currentCheckSourceIds: stringsSchema });
const evaluationSchema = protocolObject({
  taskId: textSchema,
  evidenceNeeds: { type: "array", items: protocolObject({
    ...needProperties, sufficient: { type: "boolean" },
    findings: { type: "array", items: protocolObject({
      text: textSchema, sourceIds: stringsSchema, conditions: stringsSchema,
      conflicts: stringsSchema, gaps: stringsSchema,
      support: { type: "string", enum: ["supported", "partial", "unsupported"] },
    }) },
  }) },
  sufficient: { type: "boolean" }, result: { anyOf: [resultSchema, { type: "null" }] }, unresolved: stringsSchema,
});
const proposalProperties = {
  evaluations: { type: "array", items: evaluationSchema },
  nextStep: { anyOf: [
    protocolObject({ action: { type: "string", enum: ["SEARCH"] }, taskId: textSchema, evidenceNeedId: textSchema, query: textSchema, reason: textSchema }),
    protocolObject({ action: { type: "string", enum: ["READ"] }, taskId: textSchema, evidenceNeedId: textSchema, url: textSchema, reason: textSchema }),
    protocolObject({ action: { type: "string", enum: ["RESPOND"] }, answer: textSchema, sourceIds: stringsSchema, currentCheckSourceIds: stringsSchema, complete: { type: "boolean" } }),
  ] },
};
export const INITIAL_PROPOSAL_SCHEMA = protocolObject({
  tasks: { type: "array", items: protocolObject({
    id: textSchema, objective: textSchema, constraints: stringsSchema, dependencies: stringsSchema,
    specialistContributions: { type: "array", items: { type: "string", enum: Object.keys(SPECIALISTS) } },
    specialistDecisionBasis: { type: "string", minLength: 1 },
    evidenceNeeds: { type: "array", items: protocolObject(needProperties) },
  }) },
  ...proposalProperties,
});
export const RESEARCH_PROPOSAL_SCHEMA = protocolObject(proposalProperties);

function object(v: unknown): Obj {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("Contract: expected object");
  return v as Obj;
}
function keys(o: Obj, allowed: string[]) {
  for (const k of Object.keys(o)) if (!allowed.includes(k)) throw new Error(`Contract: unexpected field ${k}`);
}
function string(v: unknown): string {
  if (typeof v !== "string" || !v.trim()) throw new Error("Contract: expected nonempty string");
  return v;
}
function strings(v: unknown): string[] {
  if (!Array.isArray(v) || !v.every((s) => typeof s === "string" && s.trim())) throw new Error("Contract: expected string array");
  return [...new Set(v as string[])];
}
function array(v: unknown): unknown[] {
  if (!Array.isArray(v)) throw new Error("Contract: expected array");
  return v;
}
function bool(v: unknown): boolean {
  if (typeof v !== "boolean") throw new Error("Contract: expected boolean");
  return v;
}
function id(v: unknown): string {
  const s = string(v);
  if (!/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(s)) throw new Error("Contract: invalid ID");
  return s;
}
export function informationUrl(v: unknown): string {
  const value = string(v);
  const u = new URL(value);
  if (!["http:", "https:"].includes(u.protocol) || u.username || u.password || !u.hostname) throw new Error("Contract: invalid URL");
  return u.href;
}
function need(raw: unknown): EvidenceNeed {
  const o = object(raw);
  keys(o, ["id", "question", "constraints"]);
  return { id: id(o.id), question: string(o.question), constraints: strings(o.constraints), status: "open", findings: [] };
}
export function parseTasks(raw: unknown): Task[] {
  const tasks = array(raw).map((v): Task => {
    const o = object(v);
    keys(o, ["id", "objective", "constraints", "dependencies", "specialistContributions", "specialistDecisionBasis", "evidenceNeeds"]);
    string(o.specialistDecisionBasis); // Kept in the model observation, not long-lived Task state.
    const specialists = strings(o.specialistContributions);
    if (specialists.some((s) => !Object.hasOwn(SPECIALISTS, s))) throw new Error("Contract: unknown specialist");
    return {
      id: id(o.id),
      objective: string(o.objective),
      constraints: strings(o.constraints),
      dependencies: strings(o.dependencies),
      specialistContributions: specialists as SpecialistId[],
      evidenceNeeds: array(o.evidenceNeeds).map(need),
      status: "open", result: null, unresolved: [],
    };
  });
  if (!tasks.length || tasks.length > 12) throw new Error("Contract: expected 1..12 tasks");
  const ids = new Set(tasks.map((t) => t.id));
  const needs = tasks.flatMap((t) => t.evidenceNeeds.map((e) => e.id));
  if (ids.size !== tasks.length || new Set(needs).size !== needs.length) throw new Error("Contract: duplicate ID");
  const visit = (tid: string, path: Set<string>) => {
    if (path.has(tid)) throw new Error("Contract: dependency cycle");
    const t = tasks.find((x) => x.id === tid);
    if (!t) throw new Error("Contract: missing dependency");
    for (const d of t.dependencies) visit(d, new Set([...path, tid]));
  };
  tasks.forEach((t) => visit(t.id, new Set()));
  return tasks;
}
function readSource(sid: string, sources: InformationSource[], attempts: InformationAttempt[]): InformationSource {
  const s = sources.find((x) => x.id === sid);
  if (!s || !s.readAttemptId || !attempts.some((a) => a.id === s.readAttemptId && a.action === "READ" && a.state === "succeeded" && a.evidenceNeedId === s.evidenceNeedId)) {
    throw new Error(`Contract: source not actually read: ${sid}`);
  }
  return s;
}
export function extractMarkdownCitationUrls(text: string): string[] {
  const urls: string[] = [];
  let i = 0;
  while (i < text.length) {
    const marker = text.indexOf("](", i);
    if (marker === -1) break;
    const start = marker + 2;
    const scheme = text.slice(start, start + 8).toLowerCase();
    if (!scheme.startsWith("http://") && !scheme.startsWith("https://")) {
      i = start;
      continue;
    }
    let depth = 0;
    let closedAt = -1;
    let aborted = false;
    for (let k = start; k < text.length; k++) {
      const ch = text[k];
      const code = ch.charCodeAt(0);
      if (code <= 0x1f || code === 0x7f || ch === "<" || ch === ">" || /\s/.test(ch)) {
        aborted = true;
        break;
      }
      if (ch === "(") {
        depth += 1;
      } else if (ch === ")") {
        if (depth === 0) {
          closedAt = k;
          break;
        }
        depth -= 1;
      }
    }
    if (!aborted && closedAt > start) {
      urls.push(text.slice(start, closedAt));
      i = closedAt + 1;
    } else {
      i = start;
    }
  }
  return urls;
}

export function validateResult(raw: unknown, sources: InformationSource[], attempts: InformationAttempt[]): TaskResult {
  const o = object(raw);
  keys(o, ["text", "sourceIds", "currentCheckSourceIds"]);
  const result = { text: string(o.text), sourceIds: strings(o.sourceIds), currentCheckSourceIds: strings(o.currentCheckSourceIds) };
  result.sourceIds.forEach((s) => readSource(s, sources, attempts));
  result.currentCheckSourceIds.forEach((s) => {
    if (!result.sourceIds.includes(s)) throw new Error("Contract: current reference not cited");
    readSource(s, sources, attempts);
  });
  const prose = stripCodeBlocksAndSpans(result.text);
  for (const url of extractMarkdownCitationUrls(prose)) {
    if (!result.sourceIds.some((sid) => informationUrl(sources.find((s) => s.id === sid)!.url) === informationUrl(url))) throw new Error("Contract: citation URL missing read reference");
  }
  for (const match of prose.matchAll(/\b[A-Za-z][A-Za-z0-9_-]*:S\d+\b/g)) {
    if (!result.sourceIds.includes(match[0])) throw new Error("Contract: uncited source ID");
  }
  return result;
}
export type NextStep = { action: "SEARCH"; taskId: string; evidenceNeedId: string; query: string; reason: string }
  | { action: "READ"; taskId: string; evidenceNeedId: string; url: string; reason: string }
  | { action: "RESPOND"; answer: string; sourceIds: string[]; currentCheckSourceIds: string[]; complete: boolean };
export interface Proposal { tasks?: Task[]; evaluations: unknown[]; nextStep: NextStep }
/** Models without a JSON mode often wrap the object in a Markdown fence. */
function parseModelJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    // Greedy up to the last fence, because the JSON strings may contain fences themselves.
    const fenced = /```(?:json)?\s*(\{[\s\S]*\})\s*```/i.exec(text);
    if (!fenced) throw error;
    return JSON.parse(fenced[1]);
  }
}
export function parseProposal(text: string, initial: boolean): Proposal {
  const o = object(parseModelJson(text));
  keys(o, initial ? ["tasks", "evaluations", "nextStep"] : ["evaluations", "nextStep"]);
  const step = object(o.nextStep);
  let nextStep: NextStep;
  if (step.action === "RESPOND") {
    keys(step, ["action", "answer", "sourceIds", "currentCheckSourceIds", "complete"]);
    nextStep = { action: "RESPOND", answer: string(step.answer), sourceIds: strings(step.sourceIds), currentCheckSourceIds: strings(step.currentCheckSourceIds), complete: bool(step.complete) };
  } else {
    if (step.action !== "SEARCH" && step.action !== "READ") throw new Error("Contract: invalid next step");
    keys(step, ["action", "taskId", "evidenceNeedId", step.action === "READ" ? "url" : "query", "reason"]);
    const common = { taskId: id(step.taskId), evidenceNeedId: id(step.evidenceNeedId), reason: string(step.reason) };
    nextStep = step.action === "SEARCH" ? { ...common, action: "SEARCH", query: string(step.query) }
      : { ...common, action: "READ", url: informationUrl(step.url) };
  }
  return { ...(initial ? { tasks: parseTasks(o.tasks) } : {}), evaluations: array(o.evaluations), nextStep };
}
// Mutate only a private copy; invalid proposals cannot partially change accepted state.
export function applyEvaluations(tasks: Task[], evaluations: unknown[], sources: InformationSource[], attempts: InformationAttempt[], applied: Map<string, Set<string>>): Task[] {
  const updated = structuredClone(tasks);
  const seen = new Set<string>();
  for (const raw of evaluations) {
    const o = object(raw);
    keys(o, ["taskId", "evidenceNeeds", "sufficient", "result", "unresolved"]);
    const task = updated.find((t) => t.id === id(o.taskId));
    if (!task || seen.has(task.id)) throw new Error("Contract: invalid task reference");
    seen.add(task.id);
    const ready = task.specialistContributions.every((s) => applied.get(task.id)?.has(s));
    if (!ready) continue; // Reevaluate only after bundled specialist instructions have been supplied.
    const seenNeeds = new Set<string>();
    for (const item of array(o.evidenceNeeds)) {
      const e = object(item);
      keys(e, ["id", "question", "constraints", "sufficient", "findings"]);
      const eid = id(e.id);
      if (seenNeeds.has(eid)) throw new Error("Contract: duplicate need evaluation");
      seenNeeds.add(eid);
      let target = task.evidenceNeeds.find((n) => n.id === eid);
      if (!target) {
        if (updated.some((t) => t.evidenceNeeds.some((n) => n.id === eid))) throw new Error("Contract: need belongs to other task");
        target = need({ id: eid, question: e.question, constraints: e.constraints });
        task.evidenceNeeds.push(target);
      }
      if (JSON.stringify(target.constraints) !== JSON.stringify(strings(e.constraints))) throw new Error("Contract: locked need constraints");
      const findings = array(e.findings).map((rawFinding): Finding => {
        const f = object(rawFinding);
        keys(f, ["text", "sourceIds", "conditions", "conflicts", "gaps", "support"]);
        if (!["supported", "partial", "unsupported"].includes(String(f.support))) throw new Error("Contract: invalid support assessment");
        const finding: Finding = {
          text: string(f.text),
          sourceIds: strings(f.sourceIds),
          conditions: strings(f.conditions),
          conflicts: strings(f.conflicts),
          gaps: strings(f.gaps),
          support: f.support as Finding["support"],
        };
        for (const sid of finding.sourceIds) {
          const s = readSource(sid, sources, attempts);
          if (s.evidenceNeedId !== eid) throw new Error("Contract: source belongs to other need");
        }
        if (finding.support === "supported" && !finding.sourceIds.length) throw new Error("Contract: supported finding without source");
        return finding;
      });
      const sufficient = bool(e.sufficient);
      if (target.status === "sufficient" && !sufficient) throw new Error("Contract: cannot restart a sufficient need during independent research");
      if (sufficient && (!findings.some((f) => f.support === "supported") || findings.some((f) => f.gaps.length || f.conflicts.length))) throw new Error("Contract: sufficient need still has material gaps");
      if (target.status === "blocked" && sufficient) throw new Error("Contract: code-owned blocker remains");
      target.question = string(e.question);
      target.findings = findings;
      if (target.status !== "blocked") target.status = sufficient ? "sufficient" : "open";
    }
    task.unresolved = strings(o.unresolved);
    task.result = o.result === null ? null : validateResult(o.result, sources, attempts);
    const sufficient = bool(o.sufficient);
    if (sufficient && (
      !task.result || task.unresolved.length ||
      task.evidenceNeeds.some((e) => e.status !== "sufficient") ||
      task.dependencies.some((d) => updated.find((t) => t.id === d)?.status !== "complete")
    )) {
      throw new Error("Contract: unconditional completion with unresolved requirements");
    }
    task.status = sufficient ? "complete"
      : task.result ? "partial"
      : task.evidenceNeeds.some((e) => e.status === "blocked") ? "blocked"
      : "open";
  }
  return updated;
}
