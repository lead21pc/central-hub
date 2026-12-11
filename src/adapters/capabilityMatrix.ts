import type { ProviderKind } from "../hub/types";

export type CapabilityVerificationStatus =
  | "DECLARED"
  | "FIXTURE_VERIFIED"
  | "LIVE_VERIFIED"
  | "UNKNOWN"
  | "UNSUPPORTED"
  | "UNAVAILABLE";

export interface CapabilityCell {
  declared: boolean | string;
  verification: CapabilityVerificationStatus;
  note: string;
}

export interface ExecutorCapabilityRow {
  executor: ProviderKind;
  label: string;
  capabilities: {
    textGeneration: CapabilityCell;
    streaming: CapabilityCell;
    structuredJson: CapabilityCell;
    strictJsonSchema: CapabilityCell;
    nativeSearch: CapabilityCell;
    sourceReadTrace: CapabilityCell;
    usageTrace: CapabilityCell;
    timeoutObservability: CapabilityCell;
    terminalEventObservability: CapabilityCell;
    networkBoundary: CapabilityCell;
    fallbackEligibility: CapabilityCell;
  };
}

/**
 * Minimal static M3 Executor Capability Matrix separating DECLARED capability
 * from FIXTURE_VERIFIED vs LIVE_VERIFIED vs UNAVAILABLE/UNKNOWN status.
 * Fixture-only verification is NEVER promoted to LIVE_VERIFIED.
 */
export const EXECUTOR_CAPABILITY_MATRIX: readonly ExecutorCapabilityRow[] = [
  {
    executor: "openai-compatible",
    label: "OpenAI-compatible API (chat_completions / responses)",
    capabilities: {
      textGeneration: {
        declared: true,
        verification: "FIXTURE_VERIFIED",
        note: "Verified via loopback HTTP fixture for chat_completions & responses; provider-live not claimed in M3.",
      },
      streaming: {
        declared: true,
        verification: "FIXTURE_VERIFIED",
        note: "SSE delta streaming + terminal validation verified on loopback HTTP.",
      },
      structuredJson: {
        declared: true,
        verification: "FIXTURE_VERIFIED",
        note: "chat_completions uses response_format=json_object + post-response validation.",
      },
      strictJsonSchema: {
        declared: "responses_only",
        verification: "FIXTURE_VERIFIED",
        note: "Supported only when apiMode=responses && supportsJsonMode; chat_completions does NOT claim strict schema.",
      },
      nativeSearch: {
        declared: false,
        verification: "UNSUPPORTED",
        note: "API adapters do not execute cli_native search; local AIS uses Brave + Rust safe_fetch.",
      },
      sourceReadTrace: {
        declared: false,
        verification: "UNSUPPORTED",
        note: "N/A on API model adapter; host safe_fetch owns read trace in Local AIS.",
      },
      usageTrace: {
        declared: true,
        verification: "FIXTURE_VERIFIED",
        note: "Parses usage from JSON responses, SSE chunks, and response.completed.",
      },
      timeoutObservability: {
        declared: true,
        verification: "FIXTURE_VERIFIED",
        note: "Post-submit timeout maps to execution_unknown.",
      },
      terminalEventObservability: {
        declared: true,
        verification: "FIXTURE_VERIFIED",
        note: "Requires [DONE]/finish_reason (chat_completions) or response.completed (responses); truncated stream -> execution_unknown.",
      },
      networkBoundary: {
        declared: "native_bound_http",
        verification: "FIXTURE_VERIFIED",
        note: "Enforced in Rust (storage.rs endpoint↔secretRef binding, HTTPS except loopback, Policy::none 3xx block, secret redaction).",
      },
      fallbackEligibility: {
        declared: "fallback_target_only",
        verification: "FIXTURE_VERIFIED",
        note: "Serves as fallback target for CLI quota/rate-limit failures; does not silently fallback to another provider.",
      },
    },
  },
  {
    executor: "cli-codex",
    label: "Codex CLI (codex-cli 0.160.1 app-server --stdio)",
    capabilities: {
      textGeneration: {
        declared: true,
        verification: "LIVE_VERIFIED",
        note: "Verified live via codex app-server thread/start + turn/start + turn/completed.",
      },
      streaming: {
        declared: true,
        verification: "LIVE_VERIFIED",
        note: "Verified live delta streaming (agentMessage/delta / item/agentMessage/delta).",
      },
      structuredJson: {
        declared: true,
        verification: "LIVE_VERIFIED",
        note: "Verified live JSON output via turn/start outputSchema.",
      },
      strictJsonSchema: {
        declared: true,
        verification: "LIVE_VERIFIED",
        note: "Verified live strict outputSchema on codex-cli 0.160.1.",
      },
      nativeSearch: {
        declared: true,
        verification: "LIVE_VERIFIED",
        note: "Verified live with web_search=live + code_mode_host; emits item/completed type=webSearch action.type=search.",
      },
      sourceReadTrace: {
        declared: true,
        verification: "LIVE_VERIFIED",
        note: "Verified live on codex-cli 0.160.1: emits webSearch item with camelCase action.type=openPage + url (parser updated & tested in cli_bridge.rs).",
      },
      usageTrace: {
        declared: true,
        verification: "LIVE_VERIFIED",
        note: "Verified live thread/tokenUsage/updated (inputTokens, cachedInputTokens, outputTokens, totalTokens).",
      },
      timeoutObservability: {
        declared: true,
        verification: "FIXTURE_VERIFIED",
        note: "Rust timeout ('timed out') and premature EOF map to execution_unknown.",
      },
      terminalEventObservability: {
        declared: true,
        verification: "LIVE_VERIFIED",
        note: "Verified live turn/completed with turn.status=completed; premature close -> execution_unknown.",
      },
      networkBoundary: {
        declared: "external_cli_subprocess",
        verification: "LIVE_VERIFIED",
        note: "External binary owns its HTTP client (observed following 307 to target while stripping Authorization cross-port); Rust native HTTP redirect guard does NOT govern CLI subprocess.",
      },
      fallbackEligibility: {
        declared: "quota_or_rate_limit_only",
        verification: "FIXTURE_VERIFIED",
        note: "Falls back to API/Local AIS ONLY on quota/rate-limit errors; malformed/contract/security/missing-binary failures do NOT fallback.",
      },
    },
  },
  {
    executor: "cli-claude",
    label: "Claude CLI (claude 2.1.168 -p --output-format stream-json)",
    capabilities: {
      textGeneration: {
        declared: true,
        verification: "UNAVAILABLE",
        note: "Live binary started cleanly but returned 'Not logged in · Please run /login'; text generation verified via FIXTURE ONLY.",
      },
      streaming: {
        declared: true,
        verification: "FIXTURE_VERIFIED",
        note: "Verified via fixture (stream_event content_block_delta); live blocked by missing Claude login.",
      },
      structuredJson: {
        declared: true,
        verification: "FIXTURE_VERIFIED",
        note: "Verified via fixture (result.structured_output / result); live unavailable (not logged in).",
      },
      strictJsonSchema: {
        declared: true,
        verification: "FIXTURE_VERIFIED",
        note: "Passes --json-schema flag in fixture; live schema enforcement unverified due to missing Claude login.",
      },
      nativeSearch: {
        declared: true,
        verification: "UNAVAILABLE",
        note: "Live probe returned 'Not logged in'; WebSearch tool trace verified via FIXTURE ONLY.",
      },
      sourceReadTrace: {
        declared: true,
        verification: "FIXTURE_VERIFIED",
        note: "collectClaudeStreamTraceEvent separates WebSearch vs WebFetch in fixture; live trace UNAVAILABLE (not logged in).",
      },
      usageTrace: {
        declared: true,
        verification: "LIVE_VERIFIED",
        note: "Live result event emitted structured usage object (input_tokens, cache_read_input_tokens, output_tokens); non-zero counts fixture-verified.",
      },
      timeoutObservability: {
        declared: true,
        verification: "FIXTURE_VERIFIED",
        note: "Rust timeout ('timed out') maps to execution_unknown.",
      },
      terminalEventObservability: {
        declared: true,
        verification: "LIVE_VERIFIED",
        note: "Live probe confirmed system/assistant/result stream-json framing and is_error handling; exit 0 without result -> execution_unknown (fixture).",
      },
      networkBoundary: {
        declared: "external_cli_subprocess",
        verification: "DECLARED",
        note: "External binary owns its HTTP client; Rust native HTTP redirect guard does NOT govern CLI subprocess; live network behavior UNKNOWN (not logged in).",
      },
      fallbackEligibility: {
        declared: "quota_or_rate_limit_only",
        verification: "FIXTURE_VERIFIED",
        note: "Falls back to API/Local AIS ONLY on quota/rate-limit errors; non-quota failures surface directly.",
      },
    },
  },
];
