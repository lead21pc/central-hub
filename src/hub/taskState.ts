import type { EvidenceSource } from "../ais/types";
import type { SpecialistId } from "./applicationContext";

export interface Finding {
  text: string;
  sourceIds: string[];
  conditions: string[];
  conflicts: string[];
  gaps: string[];
  support: "supported" | "partial" | "unsupported";
}
export interface EvidenceNeed {
  id: string;
  question: string;
  constraints: string[];
  status: "open" | "sufficient" | "blocked";
  findings: Finding[];
}
export interface TaskResult {
  text: string;
  sourceIds: string[];
  currentCheckSourceIds: string[];
}
export interface Task {
  id: string;
  objective: string;
  constraints: string[];
  dependencies: string[];
  specialistContributions: SpecialistId[];
  evidenceNeeds: EvidenceNeed[];
  status: "open" | "complete" | "partial" | "blocked" | "cancelled";
  result: TaskResult | null;
  unresolved: string[];
}
export interface InformationSource extends EvidenceSource {
  id: string;
  evidenceNeedId: string;
  readAttemptId?: string;
  searchAttemptId?: string;
}
export interface InformationAttempt {
  id: string;
  turnId: string;
  taskId?: string;
  evidenceNeedId?: string;
  action: "EVALUATE" | "SEARCH" | "READ" | "SYNTHESIZE";
  target: string;
  executor: string;
  state: "requested" | "dispatched" | "running" | "succeeded" | "failed" | "cancelled" | "late_result_rejected";
  observation?: unknown;
  error?: string;
}
