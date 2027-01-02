import type { TokenUsage } from "../adapters/types";
import type {
  Case,
  CostEstimate,
  EntityKind,
  EntityRef,
  Milestone,
  Mode,
  NicheId,
  Quote,
  ReadRecord,
} from "./types";

/* ---------- Result views: what a niche shows in the centre of the workbench ---------- */

export type Cell =
  | { kind: "text"; text: string; quiet?: boolean }
  | { kind: "verdict"; verdict: import("./types").Verdict }
  | { kind: "match"; state: import("./types").MatchState }
  | { kind: "condition"; state: import("./types").ConditionState }
  | { kind: "origin"; origin: import("./types").CandidateOrigin }
  | { kind: "read"; level: ReadRecord["level"] | "none"; coveragePct?: number | null }
  | { kind: "count"; n: number; label: string };

export interface ResultColumn {
  id: string;
  label: string;
  /** CSS grid track, e.g. "minmax(0, 2fr)" or "120px". */
  track: string;
}

export interface ResultRow {
  id: string;
  ref: EntityRef;
  title: string;
  subtitle?: string;
  /** Dimmed rows: rejected or excluded, kept for the record. */
  muted?: boolean;
  cells: Record<string, Cell>;
}

export interface ResultView {
  title: string;
  columns: ResultColumn[];
  rows: ResultRow[];
  emptyText: string;
  footnote?: string;
}

export interface NicheModule {
  id: NicheId;
  label: string;
  packageLabel: string;
  modes: Mode[];
  /** Milestone that brings this niche's real rules; before it the module shows sample data only. */
  rulesMilestone: Milestone;
  view(c: Case): ResultView;
  /** Transform ids this niche puts first; other applicable transforms follow. */
  preferredTransforms: string[];
}

/* ---------- Transforms: every action is a named, priced step ---------- */

export interface LegacyAskResult {
  answer: string;
  model: string;
  usage?: TokenUsage;
}

/** What the host app gives transforms. Each entry is optional: a missing service makes its step fail with a clear message. */
export interface Services {
  legacyAsk?: (question: string, signal?: AbortSignal) => Promise<LegacyAskResult>;
  /** Fetch a page once and store its text by hash. Backed by the "page-reader" source adapter. */
  readPage?: (url: string, signal?: AbortSignal) => Promise<ReadPageResult>;
  /** Page texts as read, by hash. Quotes are checked against these, never a new fetch. */
  pages?: import("./read/pageStore").PageStore;
  now?: () => string;
}

export interface ReadPageResult {
  finalUrl: string;
  text: string;
  pageHash: string;
  level: Extract<ReadRecord["level"], "full" | "partial">;
  coveragePct: number | null;
  note?: string;
}

export interface TransformContext {
  case: Case;
  inputs: EntityRef[];
  services: Services;
  signal?: AbortSignal;
}

/** Additions a transform makes to a case. Transforms add; they never rewrite what is there. */
export interface CaseAdditions {
  notes?: Case["notes"];
  sources?: Case["sources"];
  reads?: Case["reads"];
  quotes?: Case["quotes"];
  claims?: Case["claims"];
  candidates?: Case["candidates"];
  matches?: Case["matches"];
  offers?: Case["offers"];
  /** Results of code checks on quotes already in the case. Only `verified` and `offset` change. */
  quoteChecks?: Array<{ quoteId: string; verified: Quote["verified"]; offset?: number }>;
}

export interface TransformResult {
  add: CaseAdditions;
  actualUsd: number;
  /** How actualUsd was measured, shown beside the estimate. */
  actualBasis?: string;
  log: string[];
}

export interface Transform {
  id: string;
  label: string;
  description: string;
  /** Entity kinds this transform starts from. */
  appliesTo: EntityKind[];
  niches: NicheId[] | "all";
  /** Milestone that plugs the real implementation. */
  milestone: Milestone;
  /** Name of a paid third-party service, if the step calls one. */
  thirdParty?: string;
  estimate(c: Case, inputs: EntityRef[]): CostEstimate;
  /** Absent until the transform is plugged in. */
  run?: (ctx: TransformContext) => Promise<TransformResult>;
}

/* ---------- Source adapters and verifiers ---------- */

export interface SourceAdapter {
  id: string;
  label: string;
  milestone: Milestone;
  thirdParty?: string;
  fetch?: (target: string, signal?: AbortSignal) => Promise<ReadPageResult>;
}

export interface Verifier {
  id: string;
  label: string;
  milestone: Milestone;
  check?: (quote: Quote, pageText: string) => Quote["verified"];
}

/* ---------- Registry ---------- */

export class Registry {
  private niches = new Map<NicheId, NicheModule>();
  private transforms = new Map<string, Transform>();
  private adapters = new Map<string, SourceAdapter>();
  private verifiers = new Map<string, Verifier>();

  registerNiche(m: NicheModule): this {
    if (this.niches.has(m.id)) throw new Error(`Niche ${m.id} is already registered.`);
    this.niches.set(m.id, m);
    return this;
  }
  registerTransform(t: Transform): this {
    if (this.transforms.has(t.id)) throw new Error(`Transform ${t.id} is already registered.`);
    this.transforms.set(t.id, t);
    return this;
  }
  registerSourceAdapter(a: SourceAdapter): this {
    if (this.adapters.has(a.id)) throw new Error(`Source adapter ${a.id} is already registered.`);
    this.adapters.set(a.id, a);
    return this;
  }
  registerVerifier(v: Verifier): this {
    if (this.verifiers.has(v.id)) throw new Error(`Verifier ${v.id} is already registered.`);
    this.verifiers.set(v.id, v);
    return this;
  }

  niche(id: NicheId): NicheModule | undefined { return this.niches.get(id); }
  transform(id: string): Transform | undefined { return this.transforms.get(id); }
  adapter(id: string): SourceAdapter | undefined { return this.adapters.get(id); }
  verifier(id: string): Verifier | undefined { return this.verifiers.get(id); }
  listNiches(): NicheModule[] { return [...this.niches.values()]; }
  listTransforms(): Transform[] { return [...this.transforms.values()]; }
  listAdapters(): SourceAdapter[] { return [...this.adapters.values()]; }
  listVerifiers(): Verifier[] { return [...this.verifiers.values()]; }

  /** Transforms that can start from this entity in this niche. */
  transformsFor(kind: EntityKind, niche: NicheId): Transform[] {
    return this.listTransforms().filter((t) => t.appliesTo.includes(kind) && (t.niches === "all" || t.niches.includes(niche)));
  }

  /** Transforms offered from an entity, the niche's preferred ones first. */
  suggestionsFor(ref: EntityRef, niche: NicheId): Transform[] {
    const order = this.niche(niche)?.preferredTransforms ?? [];
    const rank = (id: string) => { const i = order.indexOf(id); return i === -1 ? order.length : i; };
    return this.transformsFor(ref.kind, niche).sort((a, b) => rank(a.id) - rank(b.id));
  }
}

export const transformPlugged = (t: Transform): boolean => typeof t.run === "function";
export const adapterPlugged = (a: SourceAdapter): boolean => typeof a.fetch === "function";
export const verifierPlugged = (v: Verifier): boolean => typeof v.check === "function";
