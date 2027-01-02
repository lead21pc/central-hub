import type {
  ExecutionState,
  ExecutorCapabilities,
  ProviderProfile,
  TurnTrace,
} from "../hub/types";

export const NATIVE_CANCEL_PRE_DISPATCH_PREFIX = "USER_CANCELLED_PRE_DISPATCH:";
export const NATIVE_CANCEL_POST_DISPATCH_PREFIX = "USER_CANCELLED_POST_DISPATCH:";

export interface ModelMessage {
  role: "user" | "assistant";
  content: string;
}

export interface ModelRequest {
  turnId?: string;
  instructions: string;
  messages: ModelMessage[];
  temperature?: number;
  jsonMode?: boolean;
  jsonSchema?: Record<string, unknown>;
  /**
   * Leading characters of `instructions` that are the same on every call of this kind. The OpenAI
   * Responses adapter caches only this part, so dynamic state is never written to the cache.
   */
  cacheablePrefixChars?: number;
  /** Reasoning effort for models that take one; left out, the provider default applies. */
  reasoningEffort?: "none" | "low";
  signal?: AbortSignal;
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cachedTokens?: number;
  /** Input tokens written to the prompt cache, billed above the normal input rate. */
  cacheWriteTokens?: number;
}

export interface ModelResponse {
  text: string;
  model: string;
  usage?: TokenUsage;
  usageCompleteness?: UsageCompleteness;
}

export type UsageCompleteness = "complete" | "partial" | "unknown";

export interface UsageCoverage {
  router?: UsageCompleteness;
  ais?: UsageCompleteness;
  main?: UsageCompleteness;
  total?: UsageCompleteness;
}

export class ExecutionError extends Error {
  readonly executionState: ExecutionState;
  readonly partialTrace?: TurnTrace;

  constructor(executionState: ExecutionState, message: string, partialTrace?: TurnTrace) {
    super(message);
    this.name = "ExecutionError";
    this.executionState = executionState;
    this.partialTrace = partialTrace;
  }
}

export interface CancellationMetadata {
  partialTrace?: TurnTrace;
}

export class UserCancelledError extends ExecutionError {
  readonly cancelledByUser = true as const;
  readonly reason = "user_cancelled" as const;

  constructor(
    executionState: "not_executed" | "execution_unknown",
    message?: string,
    meta?: CancellationMetadata
  ) {
    const defaultMsg =
      executionState === "not_executed"
        ? "Stopped by user before dispatching an external request."
        : "Stopped by user. The request was sent; the provider may continue processing it.";
    super(executionState, message && message.trim() ? message : defaultMsg, meta?.partialTrace);
    this.name = "UserCancelledError";
  }
}

export function isUserCancelledError(err: unknown): err is UserCancelledError {
  if (err instanceof UserCancelledError) {
    return true;
  }
  if (
    err &&
    typeof err === "object" &&
    ((err as { reason?: unknown }).reason === "user_cancelled" ||
      (err as { cancelledByUser?: unknown }).cancelledByUser === true)
  ) {
    return true;
  }
  const msg = err instanceof Error ? err.message : typeof err === "string" ? err : "";
  return (
    msg.startsWith(NATIVE_CANCEL_PRE_DISPATCH_PREFIX) ||
    msg.startsWith(NATIVE_CANCEL_POST_DISPATCH_PREFIX)
  );
}

/**
 * Normalize native cancellation sentinel strings or AbortError into a typed UserCancelledError
 * while preserving exact pre-dispatch (`not_executed`) vs post-dispatch (`execution_unknown`) truth.
 */
export function normalizeCancellationOrExecutionError(
  err: unknown,
  fallbackMessage?: string,
  opts?: { signal?: AbortSignal; dispatched?: boolean }
): ExecutionError {
  if (err instanceof UserCancelledError) {
    return err;
  }
  if (
    err &&
    typeof err === "object" &&
    ((err as { reason?: unknown }).reason === "user_cancelled" ||
      (err as { cancelledByUser?: unknown }).cancelledByUser === true)
  ) {
    const rawState = (err as { executionState?: unknown }).executionState;
    const state: "not_executed" | "execution_unknown" =
      rawState === "not_executed" ? "not_executed" : "execution_unknown";
    const msg = err instanceof Error ? err.message : fallbackMessage;
    return new UserCancelledError(state, msg);
  }

  const rawMsg = err instanceof Error ? err.message : String(err ?? "");
  if (rawMsg.startsWith(NATIVE_CANCEL_PRE_DISPATCH_PREFIX)) {
    const detail = rawMsg.slice(NATIVE_CANCEL_PRE_DISPATCH_PREFIX.length).trim();
    return new UserCancelledError("not_executed", detail || undefined);
  }
  if (rawMsg.startsWith(NATIVE_CANCEL_POST_DISPATCH_PREFIX)) {
    const detail = rawMsg.slice(NATIVE_CANCEL_POST_DISPATCH_PREFIX.length).trim();
    return new UserCancelledError("execution_unknown", detail || undefined);
  }

  if (
    (err instanceof Error && err.name === "AbortError") ||
    opts?.signal?.aborted
  ) {
    const state: "not_executed" | "execution_unknown" =
      opts?.dispatched === false ? "not_executed" : "execution_unknown";
    return new UserCancelledError(state);
  }

  const msg = fallbackMessage ?? rawMsg;
  return new ExecutionError(classifyExecutionError(err), msg);
}

export function classifyExecutionError(err: unknown): ExecutionState {
  if (err instanceof ExecutionError) {
    return err.executionState;
  }
  const msg = err instanceof Error ? err.message : String(err ?? "");
  if (msg.startsWith(NATIVE_CANCEL_PRE_DISPATCH_PREFIX)) {
    return "not_executed";
  }
  if (msg.startsWith(NATIVE_CANCEL_POST_DISPATCH_PREFIX)) {
    return "execution_unknown";
  }
  if (
    /timed?\s*out|timeout|quá thời gian phản hồi|đóng kết nối trước khi hoàn tất|kết thúc stream.*thiếu|thiếu sự kiện 'result'|đứt kết nối|broken pipe|connection reset|unexpected eof|eof|closed the connection before completing|ended the stream without a valid terminal event|without a 'result' event/i.test(
      msg
    )
  ) {
    return "execution_unknown";
  }
  if (/chặn chuyển hướng HTTP\s*3\d\d|blocked HTTP redirect\s*3\d\d/i.test(msg)) {
    return "executed_failed";
  }
  if (
    /từ chối gửi credential|chưa cấu hình|không hợp lệ cho HTTP|chỉ cho phép HTTP|không cho phép ghi đè header|không tìm thấy .* trong PATH|executable.*unavailable|tool disabled|unavailable before submission|refused to send credentials|not configured|invalid HTTP header|invalid characters for HTTP|unencrypted HTTP is allowed only|manual Authorization header overrides|not found in the system PATH/i.test(
      msg
    )
  ) {
    return "not_executed";
  }
  return "executed_failed";
}

export function getExecutorCapabilities(profile: ProviderProfile): ExecutorCapabilities {
  if (profile.kind === "openai-compatible") {
    return {
      supportsStreaming: profile.streaming,
      supportsTemperature: profile.supportsTemperature,
      supportsJsonMode: profile.supportsJsonMode,
      supportsJsonSchema: profile.supportsJsonMode && profile.apiMode === "responses",
      supportsNativeWebSearch: false,
      networkBoundary: "native_bound_http",
    };
  }
  return {
    supportsStreaming: profile.streaming,
    supportsTemperature: false,
    supportsJsonMode: profile.supportsJsonMode,
    supportsJsonSchema: profile.supportsJsonMode,
    supportsNativeWebSearch: true,
    networkBoundary: "external_cli_subprocess",
  };
}

export interface ModelAdapter {
  readonly profile: ProviderProfile;
  readonly capabilities?: ExecutorCapabilities;
  complete(req: ModelRequest): Promise<ModelResponse>;
  stream(req: ModelRequest, onDelta: (delta: string) => void): Promise<ModelResponse>;
  testConnection(): Promise<{ ok: boolean; detail: string }>;
}
