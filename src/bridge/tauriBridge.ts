import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { open, save } from "@tauri-apps/plugin-dialog";
import {
  normalizeCancellationOrExecutionError,
  UserCancelledError,
} from "../adapters/types";
import {
  compactSessionForPersistence,
  normalizeAppSettings,
  normalizeChatSessions,
  stripUtf8Bom,
  type PersistedLoadEnvelope,
} from "../hub/persistence";
import type { AppSettings, ChatSession } from "../hub/types";

function makeRequestId(prefix: string, turnId?: string): string {
  return `${turnId ? `${turnId}:` : ""}${prefix}:${crypto.randomUUID()}`;
}

export async function cancelRequest(requestId: string): Promise<boolean> {
  if (!requestId.trim()) return false;
  return invoke<boolean>("cancel_request", { requestId });
}

export async function runWithNativeCancel<T>(
  requestId: string,
  signal: AbortSignal | undefined,
  run: () => Promise<T>,
  cancelFn: (id: string) => Promise<boolean> = cancelRequest
): Promise<T> {
  if (signal?.aborted) {
    throw new UserCancelledError("not_executed");
  }

  let cancelControlError: string | null = null;
  let cancelPromise: Promise<void> | null = null;

  const onAbort = () => {
    cancelPromise = Promise.resolve()
      .then(() => cancelFn(requestId))
      .then(() => {})
      .catch((cancelErr) => {
        cancelControlError =
          cancelErr instanceof Error ? cancelErr.message : String(cancelErr ?? "unknown IPC error");
      });
  };

  const awaitCancelControlSettled = async () => {
    if (!cancelPromise) return;
    await Promise.race([
      cancelPromise,
      new Promise<void>((resolve) => setTimeout(resolve, 250)),
    ]);
  };

  const buildPostDispatchCancelDetail = (baseDetail?: string): string => {
    const cleanBase =
      baseDetail && baseDetail.trim().length > 0
        ? baseDetail.trim()
        : "Stopped by user. The request was sent; the provider may continue processing it.";
    if (cancelControlError) {
      return `${cleanBase} (Stop was requested but native cancellation signalling failed: ${cancelControlError})`;
    }
    return cleanBase;
  };

  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const result = await run();
    if (signal?.aborted) {
      await awaitCancelControlSettled();
      throw new UserCancelledError("execution_unknown", buildPostDispatchCancelDetail());
    }
    return result;
  } catch (err) {
    if (err instanceof UserCancelledError) {
      if (signal?.aborted && cancelPromise) {
        await awaitCancelControlSettled();
        if (cancelControlError && !err.message.includes("native cancellation signalling failed")) {
          const state: "not_executed" | "execution_unknown" =
            err.executionState === "not_executed" ? "not_executed" : "execution_unknown";
          throw new UserCancelledError(state, buildPostDispatchCancelDetail(err.message));
        }
      }
      throw err;
    }

    const rawMsg =
      typeof err === "string" ? err : err instanceof Error ? err.message : "";
    if (
      rawMsg.startsWith("USER_CANCELLED_PRE_DISPATCH:") ||
      rawMsg.startsWith("USER_CANCELLED_POST_DISPATCH:")
    ) {
      await awaitCancelControlSettled();
      const normalized = normalizeCancellationOrExecutionError(err);
      const state: "not_executed" | "execution_unknown" =
        normalized.executionState === "not_executed" ? "not_executed" : "execution_unknown";
      throw new UserCancelledError(
        state,
        cancelControlError ? buildPostDispatchCancelDetail(normalized.message) : normalized.message
      );
    }

    if (signal?.aborted) {
      await awaitCancelControlSettled();
      throw new UserCancelledError("execution_unknown", buildPostDispatchCancelDetail());
    }
    throw err;
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}

export interface HttpBridgeRequest {
  turnId?: string;
  profileId?: string;
  url: string;
  method: string;
  secretRef?: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutSecs?: number;
}

export interface HttpBridgeResponse {
  status: number;
  body: string;
}

interface StreamLineEvent {
  streamId: string;
  line: string;
}

interface CliStreamDeltaEvent {
  streamId: string;
  delta: string;
}

export interface CliCheckResult {
  available: boolean;
  path: string;
  version: string;
  error?: string | null;
}

export interface CliProcessRequest {
  turnId?: string;
  tool: "claude";
  args: string[];
  stdinText: string;
  stripApiKeys?: boolean;
  timeoutSecs?: number;
}

export interface CliProcessResult {
  exitCode: number;
  stderr: string;
}

export interface CodexTurnRequest {
  turnId?: string;
  model?: string;
  instructions: string;
  userText: string;
  outputSchema?: Record<string, unknown>;
  enableWebSearch?: boolean;
  timeoutSecs?: number;
}

export interface CodexTurnResult {
  text: string;
  usage?: {
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    cachedTokens?: number | null;
  } | null;
  webSearchQueries?: string[];
  observedSearchQueries?: string[];
  observedSearchUrls?: string[];
  observedReadUrls?: string[];
  /** @deprecated Legacy alias */
  observedUrls?: string[];
}

export interface SafeFetchResult {
  finalUrl: string;
  status: number;
  contentType: string;
  body: string;
  truncated: boolean;
  /** Bytes received before decoding (native builds from 0.2.0). */
  receivedBytes?: number;
  /** Content-Length the server announced, if any. */
  totalBytes?: number | null;
}

export async function getAppDataDir(): Promise<string> {
  return invoke<string>("get_app_data_dir");
}

export async function pickImportJsonFile(): Promise<string | null> {
  const selected = await open({
    directory: false,
    multiple: false,
    title: "Select conversation history backup (.json)",
    filters: [{ name: "JSON Backup", extensions: ["json"] }],
  });
  return typeof selected === "string" ? selected : null;
}

export async function pickExportFile(
  defaultFileName: string,
  format: "json" | "md"
): Promise<string | null> {
  const selected = await save({
    defaultPath: defaultFileName,
    title:
      format === "json"
        ? "Save conversation history backup (.json)"
        : "Export conversation as Markdown (.md)",
    filters:
      format === "json"
        ? [{ name: "JSON Backup", extensions: ["json"] }]
        : [{ name: "Markdown", extensions: ["md"] }],
  });
  return typeof selected === "string" ? selected : null;
}

export async function readImportFile(path: string): Promise<string> {
  return invoke<string>("read_import_file", { path });
}

export async function writeExportFile(path: string, content: string): Promise<void> {
  await invoke<void>("write_export_file", { path, content });
}

let lastWriteSeq = 0;
/** Native saves run on worker threads; the sequence keeps an older save from replacing a newer one. */
function nextWriteSeq(): number {
  lastWriteSeq = Math.max(lastWriteSeq + 1, Date.now());
  return lastWriteSeq;
}

export async function loadSettingsEnvelope(): Promise<PersistedLoadEnvelope> {
  return invoke<PersistedLoadEnvelope>("load_settings");
}

export async function loadSessionsEnvelope(): Promise<PersistedLoadEnvelope> {
  return invoke<PersistedLoadEnvelope>("load_sessions");
}

export async function preserveSessionsCopy(): Promise<string> {
  return invoke<string>("preserve_sessions_copy");
}

export async function loadSettings(): Promise<AppSettings | null> {
  const env = await loadSettingsEnvelope();
  if (!env.raw) return null;
  return normalizeAppSettings(JSON.parse(stripUtf8Bom(env.raw)));
}

export async function saveSettings(settings: AppSettings): Promise<void> {
  await invoke<void>("save_settings", { settingsJson: JSON.stringify(settings, null, 2), seq: nextWriteSeq() });
}

export async function loadSessions(): Promise<ChatSession[]> {
  const env = await loadSessionsEnvelope();
  if (!env.raw) return [];
  const parsed = JSON.parse(stripUtf8Bom(env.raw)) as unknown;
  return normalizeChatSessions(parsed).sessions;
}

export async function saveSessions(sessions: ChatSession[]): Promise<void> {
  await invoke<void>("save_sessions", {
    sessionsJson: JSON.stringify(sessions.map(compactSessionForPersistence)),
    seq: nextWriteSeq(),
  });
}

export async function setSecret(secretRef: string, secretValue: string): Promise<void> {
  await invoke<void>("set_secret", { secretRef, secretValue });
}

export async function hasSecret(secretRef: string): Promise<boolean> {
  if (!secretRef.trim()) return false;
  return invoke<boolean>("has_secret", { secretRef });
}

export async function deleteSecret(secretRef: string): Promise<void> {
  if (!secretRef.trim()) return;
  await invoke<void>("delete_secret", { secretRef });
}

export async function httpJsonRequest(
  payload: HttpBridgeRequest,
  signal?: AbortSignal
): Promise<HttpBridgeResponse> {
  const requestId = makeRequestId("http", payload.turnId);
  return runWithNativeCancel(requestId, signal, () =>
    invoke<HttpBridgeResponse>("http_json_request", { requestId, payload })
  );
}

export async function httpStreamRequest(
  payload: HttpBridgeRequest,
  onLine: (line: string) => void,
  signal?: AbortSignal
): Promise<HttpBridgeResponse> {
  const streamId = makeRequestId("stream", payload.turnId);
  if (signal?.aborted) {
    throw new UserCancelledError("not_executed");
  }
  let unlisten: UnlistenFn | null = null;
  try {
    unlisten = await listen<StreamLineEvent>("http-stream-line", (event) => {
      if (event.payload.streamId === streamId && !signal?.aborted) {
        onLine(event.payload.line);
      }
    });
    return await runWithNativeCancel(streamId, signal, () =>
      invoke<HttpBridgeResponse>("http_stream_request", { streamId, payload })
    );
  } finally {
    if (unlisten) {
      unlisten();
    }
  }
}

export async function checkCliTool(tool: "codex" | "claude"): Promise<CliCheckResult> {
  return invoke<CliCheckResult>("check_cli_tool", { tool });
}

export async function cliRunProcess(
  req: CliProcessRequest,
  onLine: (line: string) => void,
  signal?: AbortSignal
): Promise<CliProcessResult> {
  const streamId = makeRequestId("cli", req.turnId);
  if (signal?.aborted) {
    throw new UserCancelledError("not_executed");
  }
  let unlisten: UnlistenFn | null = null;
  try {
    unlisten = await listen<StreamLineEvent>("cli-stream-line", (event) => {
      if (event.payload.streamId === streamId && !signal?.aborted) {
        onLine(event.payload.line);
      }
    });
    return await runWithNativeCancel(streamId, signal, () =>
      invoke<CliProcessResult>("cli_run_process", { streamId, req })
    );
  } finally {
    if (unlisten) {
      unlisten();
    }
  }
}

export async function cliCodexTurn(
  req: CodexTurnRequest,
  onDelta?: (delta: string) => void,
  signal?: AbortSignal
): Promise<CodexTurnResult> {
  const streamId = makeRequestId("codex", req.turnId);
  if (signal?.aborted) {
    throw new UserCancelledError("not_executed");
  }
  let unlisten: UnlistenFn | null = null;
  try {
    if (onDelta) {
      unlisten = await listen<CliStreamDeltaEvent>("cli-stream-delta", (event) => {
        if (event.payload.streamId === streamId && !signal?.aborted) {
          onDelta(event.payload.delta);
        }
      });
    }
    return await runWithNativeCancel(streamId, signal, () =>
      invoke<CodexTurnResult>("cli_codex_turn", { streamId, req })
    );
  } finally {
    if (unlisten) {
      unlisten();
    }
  }
}

export interface SafeFetchOptions {
  browserLike?: boolean;
  maxBytes?: number;
  allowPdf?: boolean;
}

export async function safeFetchWebPage(
  url: string,
  timeoutSecs?: number,
  signal?: AbortSignal,
  turnId?: string,
  opts: SafeFetchOptions = {}
): Promise<SafeFetchResult> {
  const requestId = makeRequestId("fetch", turnId);
  return runWithNativeCancel(requestId, signal, () =>
    invoke<SafeFetchResult>("safe_fetch_web_page", { requestId, url, timeoutSecs, ...opts })
  );
}

/* ---------- AIS store (SQLite) ---------- */

export interface StoredPageHit {
  hash: string;
  url: string;
  snippet: string;
}

export const aisStore = {
  putPage: (hash: string, url: string, text: string) => invoke<void>("ais_page_put", { hash, url, text }),
  getPage: (hash: string) => invoke<string | null>("ais_page_get", { hash }),
  searchPages: (query: string, limit?: number) => invoke<StoredPageHit[]>("ais_page_search", { query, limit }),
  listCases: () => invoke<string[]>("ais_case_list"),
  saveCase: (id: string, json: string) => invoke<void>("ais_case_save", { id, json }),
  removeCase: (id: string) => invoke<void>("ais_case_remove", { id }),
};

export async function braveWebSearch(
  query: string,
  count?: number,
  secretRef?: string,
  signal?: AbortSignal,
  turnId?: string
): Promise<HttpBridgeResponse> {
  const requestId = makeRequestId("brave", turnId);
  return runWithNativeCancel(requestId, signal, () =>
    invoke<HttpBridgeResponse>("brave_web_search", { requestId, query, count, secretRef })
  );
}

export async function clearAisCache(): Promise<void> {
  await invoke<void>("clear_ais_cache");
}

export async function openExternalUrl(url: string): Promise<void> {
  await invoke<void>("open_external_url", { url });
}

export async function loadUsageLedgerEnvelope(): Promise<PersistedLoadEnvelope> {
  return invoke<PersistedLoadEnvelope>("load_usage_ledger");
}
export async function saveUsageLedger(ledger: import("../hub/usageLedger").UsageLedger): Promise<void> {
  await invoke("save_usage_ledger", { ledgerJson: JSON.stringify(ledger), seq: nextWriteSeq() });
}
