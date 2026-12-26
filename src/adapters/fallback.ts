import type { FallbackRecord } from "../ais/types";
import type { ExecutionState } from "../hub/types";
import { isCliProfileKind } from "./factory";
import {
  classifyExecutionError,
  isUserCancelledError,
  UserCancelledError,
  type ModelAdapter,
} from "./types";

/**
 * Failure classes that must NEVER silently trigger CLI -> API fallback:
 * malformed output, contract/schema violations, security boundary blocks,
 * wrong/missing executable, or corrupted/truncated stream trace.
 */
const NON_FALLBACK_FAILURE_PATTERNS: RegExp[] = [
  /JSON không hợp lệ/i,
  /không phải.*JSON/i,
  /thiếu trường|không được phép trả 'selected_leaves'|không tồn tại trong Catalog|leaf không hợp lệ/i,
  /chặn chuyển hướng|từ chối gửi credential|HTTP không mã hóa|ghi đè header Authorization/i,
  /không nằm trong danh sách được phép|không tìm thấy .* trong PATH/i,
  /thiếu terminal event|thiếu sự kiện 'result'|không trả về nội dung/i,
  /invalid_json_schema|invalid schema/i,
  /invalid JSON|not.*JSON|missing (?:required )?fields|must not return 'selected_leaves'|missing from Catalog|invalid leaf/i,
  /blocked HTTP redirect|refused to send credentials|unencrypted HTTP|Authorization header overrides/i,
  /is not allowed|not found in the system PATH/i,
  /without a valid terminal event|without a 'result' event|returned no (?:text|assistant) content/i,
];

const QUOTA_OR_RATE_LIMIT_PATTERNS: RegExp[] = [
  /\b429\b/i,
  /rate[\s_-]?limit/i,
  /usage[\s_-]?limit/i,
  /quota[\s_-]?exceeded/i,
  /limit[\s_-]?reached/i,
  /5[\s-]?hour/i,
  /too many requests/i,
  /try again in \d+/i,
  // Claude CLI: "hit your limit", "hit your session limit", "hit your monthly spend limit", ...
  /hit your (?:[\w'-]+ ){0,4}limit/i,
  /out of (?:extra )?usage\b/i,
  /resets?\s+(?:at|in)\s+\d+/i,
];

export function isQuotaOrRateLimitError(err: unknown): boolean {
  if (isUserCancelledError(err)) {
    return false;
  }
  const msg = err instanceof Error ? err.message : String(err ?? "");
  if (NON_FALLBACK_FAILURE_PATTERNS.some((re) => re.test(msg))) {
    return false;
  }
  return QUOTA_OR_RATE_LIMIT_PATTERNS.some((re) => re.test(msg));
}

export async function runWithCliFallback<T>(params: {
  phase: FallbackRecord["phase"];
  primaryAdapter: ModelAdapter;
  fallbackApiAdapter: ModelAdapter | null;
  fallbackEnabled: boolean;
  signal?: AbortSignal;
  onFallback?: (rec: FallbackRecord, primaryExecutionState: ExecutionState) => void;
  execute: (adapter: ModelAdapter) => Promise<T>;
}): Promise<{
  value: T;
  usedAdapter: ModelAdapter;
  fallback?: FallbackRecord;
  primaryExecutionState?: ExecutionState;
}> {
  if (params.signal?.aborted) {
    throw new UserCancelledError("not_executed");
  }
  try {
    const value = await params.execute(params.primaryAdapter);
    if (params.signal?.aborted) {
      throw new UserCancelledError("execution_unknown");
    }
    return { value, usedAdapter: params.primaryAdapter };
  } catch (err) {
    // User cancellation MUST NEVER trigger CLI -> API fallback.
    if (isUserCancelledError(err)) {
      throw err;
    }
    if (params.signal?.aborted) {
      throw new UserCancelledError("execution_unknown");
    }
    const primaryState = classifyExecutionError(err);
    const canFallback =
      params.fallbackEnabled &&
      params.fallbackApiAdapter !== null &&
      isCliProfileKind(params.primaryAdapter.profile.kind) &&
      params.fallbackApiAdapter.profile.id !== params.primaryAdapter.profile.id &&
      primaryState !== "not_executed" &&
      isQuotaOrRateLimitError(err);

    if (!canFallback || !params.fallbackApiAdapter) {
      throw err;
    }

    const reason = err instanceof Error ? err.message : String(err);
    const record: FallbackRecord = {
      phase: params.phase,
      fromProfile: params.primaryAdapter.profile.name,
      toProfile: params.fallbackApiAdapter.profile.name,
      reason: `CLI quota limit reached (${reason.slice(0, 140)})`,
      primaryExecutionState:
        primaryState === "executed_success" ? "executed_failed" : primaryState,
    };
    params.onFallback?.(record, primaryState);

    const value = await params.execute(params.fallbackApiAdapter);
    return {
      value,
      usedAdapter: params.fallbackApiAdapter,
      fallback: record,
      primaryExecutionState: primaryState,
    };
  }
}
