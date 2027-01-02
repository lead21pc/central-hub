/**
 * Core data types of Authority Integrity Search.
 *
 * Evidence is structured data, never free text: a verdict of TRUE or FALSE cannot exist without
 * at least one quote, a quote cannot exist without a read record, and a truncated read is
 * "partial" with a percentage, never "full". Later milestones add values to these unions;
 * they do not change the shapes.
 */

export type Milestone = "M1" | "M2" | "M3" | "M4" | "M5" | "M6" | "M7" | "later";

export type Mode = "VERIFY" | "RESEARCH" | "EXPLORE" | "IDENTIFY";
export type Depth = "NORMAL" | "THOROUGH" | "EXTENSIVE";
export const DEPTH_STEP_BUDGET: Record<Depth, number> = { NORMAL: 6, THOROUGH: 12, EXTENSIVE: 24 };

export type NicheId = "verify" | "research" | "shopping" | "food" | "movie" | "music";

/**
 * How code checks a condition against an offer. "max_price" compares the quoted price; "excludes"
 * fails an offer whose page names any of the terms; "quote" needs a quote the model found and code
 * verified. A condition without a check is judged only from quotes.
 */
export type ConditionCheck =
  | { kind: "max_price"; amount: number; currency: string }
  | { kind: "excludes"; terms: string[] }
  | { kind: "quote" };

export interface Condition {
  id: string;
  text: string;
  strength: "HARD" | "SOFT";
  /** The package rule this condition comes from, such as "allergen" in the Food rules. */
  kind?: string;
  check?: ConditionCheck;
}

export interface TaskSpec {
  mode: Mode;
  niche: NicheId;
  depth: Depth;
  /** What the case must answer, in the user's words after clarification. */
  objective: string;
  conditions: Condition[];
  /** Condition ids in the order they break ties. */
  priorityOrder: string[];
  /** Who produced the spec. "fixture" marks sample data. */
  origin: "user" | "at" | "fixture";
  approved: boolean;
  /** Fields the package rules need that the request did not give, each with the question to ask. */
  missing?: MissingField[];
}

export interface MissingField {
  id: string;
  label: string;
  question: string;
}

/** A TaskSpec that AT proposed and that waits for your approval. Nothing in it applies until you approve. */
export interface TaskSpecDraft {
  stepId: string;
  spec: TaskSpec;
  /** Statements to check (VERIFY) or sub-questions (RESEARCH) that approving adds as claims. */
  claims: string[];
  /** Set when AT reads the request as another niche than the case has. */
  nicheNote?: string;
  createdAt: string;
}

export type ClueCertainty = "firm" | "fuzzy";
/** Content clues describe the work; context clues describe where or when the user met it. */
export type ClueRole = "content" | "context";
export type Modality = "text" | "image" | "audio" | "rhythm";

export interface Clue {
  id: string;
  /** The user's own words. Never edited after creation. */
  readonly text: string;
  role: ClueRole;
  certainty: ClueCertainty;
  modality: Modality;
  /** Set when the clue came from the user's answer to a narrowing question. */
  fromQuestionId?: string;
}

export type CandidateOrigin = "SOURCE" | "MODEL_RECALL";
export type CandidateStatus = "open" | "identified" | "REJECTED_BY_USER" | "excluded";

export interface Candidate {
  id: string;
  name: string;
  /** e.g. "series", "film", "recording", "SKU". */
  identityLevel: string;
  summary: string;
  origin: CandidateOrigin;
  status: CandidateStatus;
  /** Why it was excluded or rejected; required for those statuses. */
  statusReason?: string;
}

export type Authority = "primary" | "secondary" | "community" | "unknown";

export interface Source {
  id: string;
  url: string;
  title: string;
  publisher: string;
  /** Copies of the same origin share a group and count as one independent source. */
  originGroup: string;
  authority: Authority;
  /** The search result text. Shown as a lead only: a snippet is never a read and never evidence. */
  snippet?: string;
  /** The search step that found this source, when a search found it. */
  foundBy?: SourceFinding;
}

export interface SourceFinding {
  stepId: string;
  query: string;
  /** search: the first search; counter: a search for evidence against a claim; independent: for another origin. */
  purpose: "search" | "counter" | "independent" | "channel";
  forClaimId?: string;
}

/**
 * snippet: only the search result text was seen, never enough for a verdict.
 * unmeasured: the page was read by hand outside the app and its coverage was not recorded.
 */
export type ReadLevel = "snippet" | "partial" | "full" | "unmeasured" | "failed";

export interface ReadRecord {
  id: string;
  sourceId: string;
  level: ReadLevel;
  /**
   * Share of the page that was read, 0..100. "full" is always 100. null only for "partial":
   * the transport stopped before the end and the server did not say how long the page was.
   */
  coveragePct: number | null;
  /** Length of the stored page text, in characters. */
  pageChars?: number;
  /** sha-256 of the page text as read. Empty when nothing was fetched. */
  pageHash: string;
  readAt: string;
  /** "fixture" marks sample data; "manual" a read done by hand outside the app. */
  how: "app" | "manual" | "fixture";
  note?: string;
}

export interface Quote {
  id: string;
  readRecordId: string;
  /** Verbatim text from the page. */
  text: string;
  /** Character offset in the page text when known. */
  offset?: number;
  verified: "unchecked" | "verified" | "not_found";
}

export type Verdict = "TRUE" | "FALSE" | "CONFLICTED" | "INSUFFICIENT" | "UNCHECKED";

export interface Claim {
  id: string;
  text: string;
  verdict: Verdict;
  quoteIds: string[];
  /** Pages consulted for this claim that gave no verbatim quote. They never make a verdict. */
  readIds?: string[];
  note?: string;
  /** A finding the app read in a page, rather than a claim you typed. */
  origin?: "user" | "finding";
  /** How this finding bears on another claim of the case, as the model judged it. Its quote is checked in code. */
  stance?: { claimId: string; relation: "supports" | "contradicts" };
}

/**
 * One page sent to the model. Each page is sent once, in parts when it is long, so the record
 * says how many parts reached the model. A page whose parts did not all reach it was read in part.
 */
export interface ModelRead {
  id: string;
  pageHash: string;
  readRecordId: string;
  stepId: string;
  model: string;
  chunksSent: number;
  chunksTotal: number;
  charsSent: number;
  at: string;
}

export type ConditionState = "met" | "not_met" | "unknown";

export interface Offer {
  id: string;
  candidateId?: string;
  title: string;
  seller: string;
  /** Price only exists with a quote from the seller page. */
  price?: { amount: number; currency: string; quoteId: string };
  priceReadAt?: string;
  conditions: Record<string, { state: ConditionState; quoteId?: string; note?: string }>;
  /** The read this offer was taken from. Code checks its conditions against that page. */
  readRecordId?: string;
  /** Set when a HARD condition is not met. The offer stays in the case, greyed out, with the reason. */
  excluded?: { conditionId: string; reason: string };
}

export type MatchState = "match" | "contradiction" | "unknown" | "context" | "unverified";

/** Evidence linking one candidate and one clue. */
export interface ClueMatch {
  candidateId: string;
  clueId: string;
  state: MatchState;
  quoteIds: string[];
  note?: string;
}

export interface NarrowingQuestion {
  id: string;
  text: string;
  why: string;
  options: Array<{ key: string; label: string; clueText?: string }>;
  answer?: string;
}

export type StepStatus =
  | "proposed"
  | "approved"
  | "running"
  | "done"
  | "skipped"
  | "failed"
  | "blocked_by_cap"
  | "not_plugged";

export interface CostEstimate {
  usd: number;
  /** How the number was produced, shown beside it. */
  basis: string;
  /** Paid third-party service, not the model API. */
  thirdParty?: string;
  /** No reliable price yet. Such a step is never approved automatically against the cap. */
  unknown?: boolean;
}

export interface Step {
  id: string;
  transformId: string;
  label: string;
  inputIds: string[];
  estimate: CostEstimate;
  actualUsd?: number;
  /** Where the actual cost came from, e.g. token usage the provider reported. */
  actualBasis?: string;
  status: StepStatus;
  log: string[];
  createdAt: string;
  /** The turn this step belongs to. The cost cap applies per turn. */
  turn: number;
  /** Milestone that plugs this transform, when status is not_plugged. */
  pluggedIn?: Milestone;
}

export interface Case {
  id: string;
  title: string;
  niche: NicheId;
  taskSpec: TaskSpec;
  createdAt: string;
  updatedAt: string;
  /** True for the built-in sample cases. */
  sample: boolean;
  /** Current turn number; starting a new turn resets the cost meter. */
  turn: number;
  clues: Clue[];
  candidates: Candidate[];
  sources: Source[];
  reads: ReadRecord[];
  quotes: Quote[];
  claims: Claim[];
  offers: Offer[];
  matches: ClueMatch[];
  questions: NarrowingQuestion[];
  steps: Step[];
  /** Pages sent to the model. Absent in cases saved before M3. */
  modelReads?: ModelRead[];
  /** AT's proposal waiting for approval. */
  specDraft?: TaskSpecDraft;
  /** Free-form answer text from the legacy pipeline, kept apart from verified evidence. */
  notes: Array<{ id: string; label: string; text: string; createdAt: string }>;
}

export type EntityKind = "case" | "claim" | "candidate" | "clue" | "source" | "offer" | "question";

export interface EntityRef {
  kind: EntityKind;
  id: string;
}
