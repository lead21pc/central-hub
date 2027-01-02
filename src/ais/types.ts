import type { TokenUsage } from "../adapters/types";
import type { SafeFetchResult } from "../bridge/tauriBridge";

export type AisResearchMode = "VERIFY" | "RESEARCH" | "EXPLORE";
export type AisResearchDepth = "NORMAL" | "THOROUGH" | "EXTENSIVE";

/**
 * Per-action AIS 2.0 execution status (distinct from generic M1 ExecutionState).
 */
export type AisActionStatus = "EXECUTED" | "NOT_EXECUTED" | "UNKNOWN" | "CONFLICTED";
export type AisActionType = "SEARCH" | "READ" | "EXTRACT" | "CACHE_READ";

export type AisReadLevel =
  | "extracted_page"
  | "verified_cli_read"
  | "search_snippet_only"
  | "cli_search_hit"
  | "fetch_failed"
  | "model_self_reported"
  | "cli_observed";

/** Historical trace payload only. The information core never builds this contract. */
export interface AisSearchContract {
  delegatedOperation: string;
  delegatedStage: string;
  evidencePurpose: string;
  mode: AisResearchMode;
  depth: AisResearchDepth;
  question: {
    target: string;
    timeVersion: string;
    conditions: string[];
    inclusions: string[];
    exclusions: string[];
  };
  known: {
    roles: string[];
    facts: string[];
    definitions: string[];
    assumptions: string[];
    suppliedSources: string[];
  };
  decisiveUnknowns: string[];
  sourceAuthority: {
    requiredType: string;
    evidentiaryScope: string;
  };
  updateScope: {
    allowed: string[];
    protected: string[];
  };
  stopCondition: string;
  researchStrategy: {
    qualityTarget: string;
    coverageExpectations: string;
  };
  freshExecutionRequired: boolean;
  explicitReuseAllowed: boolean;
  requestedSpans: string[];
}

export interface AisActionRecord {
  action: AisActionType;
  target: string;
  executor: string;
  status: AisActionStatus;
  evidenceBasis: string;
}

export interface AisSettings {
  timeBudgetSecs?: number | null;
  braveSecretRef: string;
}

export interface FallbackSettings {
  enabled: boolean;
  apiProfileId: string | null;
}

export interface FallbackRecord {
  phase: "router" | "ais" | "main";
  fromProfile: string;
  toProfile: string;
  reason: string;
  primaryExecutionState?: "not_executed" | "execution_started" | "executed_failed" | "execution_unknown";
}

export interface BraveSearchHit {
  title: string;
  url: string;
  description: string;
}

export interface EvidenceSource {
  index: number;
  title: string;
  url: string;
  readLevel: AisReadLevel;
  /**
   * For extracted pages: share of the page the model was given, 0..100. Below 100 the page was
   * cut (at 80,000 characters or by the transport) and is shown as partly read. null: cut, share
   * unknown. Absent in traces saved before 0.2.0.
   */
  coveragePct?: number | null;
  snippet?: string;
  content?: string;
  error?: string;
}

export interface EvidencePacket {
  status: "NOT_NEEDED" | "EXECUTED" | "PARTIAL" | "NOT_EXECUTED";
  executor: string;
  observedExecutor?: string;
  reason: string;
  contract?: AisSearchContract;
  requestedSpans: string[];
  semanticScope: string;
  queries: string[];
  cacheHits: number;
  bypassCache: boolean;
  supportedFindings: string[];
  sources: EvidenceSource[];
  actualReads?: EvidenceSource[];
  applicability?: string;
  materialInferences?: string[];
  conflicts: string[];
  decisiveGaps: string[];
  qualityTarget?: string;
  achievedCoverage?: string;
  toolAccessLimits?: string[];
  actionsPerformed?: AisActionRecord[];
  usage?: TokenUsage;
}

export interface AisTransport {
  hasBraveKey(secretRef: string): Promise<boolean>;
  braveSearch(
    query: string,
    count: number,
    secretRef: string,
    signal?: AbortSignal
  ): Promise<BraveSearchHit[]>;
  fetchPage(url: string, timeoutSecs?: number, signal?: AbortSignal): Promise<SafeFetchResult>;
}
