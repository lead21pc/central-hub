import type { TokenUsage } from "../adapters/types";
import type { ExecutionState, ProviderKind, TraceCommon } from "./types";

/** Historical source-routing trace data, preserved without conversion to tasks. */
export interface ReadEvidence {
  relPath: string;
  moduleId: string;
  packageId?: string;
  runtimeRole: string;
  status: string;
  version: string;
  byteLength: number;
}

export interface HubEvidenceRequirement {
  id: string;
  scope: string;
}

export interface HubEvidenceDecision {
  needed: boolean;
  requirements: HubEvidenceRequirement[];
}

export interface DependencyEdge {
  from: string;
  to: string;
}

export interface PortionResolution {
  id: string;
  scope: string;
  reason: string;
  requestedPackages: string[];
  resolvedPackages: string[];
  directDependencyEdges: DependencyEdge[];
  selectedLeaves: Record<string, string[]>;
  evidenceRequirementIds?: string[];
  needsAis: boolean;
  aisScope: string;
  status: "ready" | "partial_blocked" | "blocked";
  blockers: string[];
}

export interface ExecutionStepRecord {
  seq: number;
  phase: "source_load" | "router" | "package_leaf_select" | "ais" | "main";
  portionId?: string;
  executorId: string;
  executorKind: ProviderKind | "deterministic" | "ais_service";
  state: ExecutionState;
  detail?: string;
}

export interface LegacyTurnTrace extends TraceCommon {
  routerProfileName: string;
  routerModel: string;
  selectedPackages: string[];
  selectedLeaves: string[];
  loadedFiles: string[];
  portions?: PortionResolution[];
  readEvidence?: ReadEvidence[];
  executionSteps?: ExecutionStepRecord[];
  hubEvidence?: HubEvidenceDecision;
  routeReason: string;
  routerUsage?: TokenUsage;
  aisUsage?: TokenUsage;
}
