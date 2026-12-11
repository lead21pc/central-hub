import type { TokenUsage, UsageCoverage } from "../adapters/types";
import type {
  AisSettings,
  EvidencePacket,
  FallbackRecord,
  FallbackSettings,
} from "../ais/types";

export type ExecutionState =
  | "not_executed"
  | "execution_started"
  | "executed_success"
  | "executed_failed"
  | "execution_unknown";

export type AuthoringForm = "/AT" | "/AT P1" | "/AT P2";

export interface AuthoringDirective {
  form: AuthoringForm;
  body: string;
}

export interface SearchDirectiveSpan {
  instruction: string;
}

export interface ParsedDirectives {
  authoring: AuthoringDirective | null;
  authoringRejectedReason: string | null;
  searchSpans: SearchDirectiveSpan[];
  searchWarnings: string[];
}

export interface ExecutorCapabilities {
  supportsStreaming: boolean;
  supportsTemperature: boolean;
  supportsJsonMode: boolean;
  supportsJsonSchema: boolean;
  supportsNativeWebSearch: boolean;
  networkBoundary: "native_bound_http" | "external_cli_subprocess";
}

export type TurnPhase =
  | "loading_hub"
  | "parsing_directives"
  | "routing"
  | "ais_running"
  | "generating"
  | "done"
  | "error";

export interface TraceCommon {
  turnId?: string;
  historyContextMode?: HistoryContextMode;
  historyMessageCount?: number;
  historyPayloadBytes?: number;
  usageCompleteness?: UsageCoverage;
  aisElapsedMs?: number;
  startedAt: string;
  elapsedMs: number;
  mainProfileName: string;
  mainModel: string;
  authoringForm: AuthoringForm | null;
  executionState?: ExecutionState;
  mainCapabilities?: ExecutorCapabilities;
  ais: EvidencePacket;
  mainUsage?: TokenUsage;
  totalUsage?: TokenUsage;
  fallbacks: FallbackRecord[];
  warnings: string[];
  blockers: string[];
}

export interface CurrentTurnTrace extends TraceCommon {
  tasks: import("./taskState").Task[];
  informationAttempts?: import("./taskState").InformationAttempt[];
  originalUserMessage?: string;
  historyMessageIds?: string[];
}

export type TurnTrace = CurrentTurnTrace | import("./legacyTrace").LegacyTurnTrace;

export function isCurrentTurnTrace(trace: TurnTrace): trace is CurrentTurnTrace {
  return "tasks" in trace && Array.isArray(trace.tasks);
}

export interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  createdAt: string;
  trace?: TurnTrace;
  error?: string;
  retryText?: string;
  executionState?: ExecutionState;
}

export type HistoryContextMode = "full" | "boundary";

export interface ChatSession {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  messages: ChatMessage[];
  historyContextMode?: HistoryContextMode;
  contextBoundaryAfterMessageId?: string;
}

export type ApiMode = "chat_completions" | "responses";

export type ProviderKind = "openai-compatible" | "cli-codex" | "cli-claude";

export interface ProviderProfile {
  id: string;
  name: string;
  kind: ProviderKind;
  baseUrl: string;
  model: string;
  apiMode: ApiMode;
  secretRef: string;
  supportsTemperature: boolean;
  supportsJsonMode: boolean;
  streaming: boolean;
  localBudget?: LocalTokenBudget;
}

export type UiLanguage = "en" | "vi";

export interface LocalTokenBudget {
  enabled: boolean;
  tokenBudget: number | null;
  cycle: "daily" | "monthly" | "manual";
  warnRemainingPercent: number;
  hardBlockEnabled: boolean;
  blockRemainingPercent: number;
  manualResetAt?: string;
}

export interface AppSettings {
  uiLanguage?: UiLanguage;
  activeMainProfileId: string;
  profiles: ProviderProfile[];
  ais?: AisSettings;
  fallback?: FallbackSettings;
}
