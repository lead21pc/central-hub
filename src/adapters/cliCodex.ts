import type { ExecutorCapabilities, ProviderProfile } from "../hub/types";
import { formatMessagesForCli, type CliTransport } from "./cliShared";
import {
  getExecutorCapabilities,
  normalizeCancellationOrExecutionError,
  UserCancelledError,
  type ModelAdapter,
  type ModelRequest,
  type ModelResponse,
  type TokenUsage,
} from "./types";

export class CodexCliAdapter implements ModelAdapter {
  readonly profile: ProviderProfile;
  readonly capabilities: ExecutorCapabilities;
  private readonly transport: CliTransport;

  constructor(profile: ProviderProfile, transport: CliTransport) {
    this.profile = profile;
    this.capabilities = getExecutorCapabilities(profile);
    this.transport = transport;
  }

  private mapUsage(raw?: {
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    cachedTokens?: number | null;
  } | null): TokenUsage | undefined {
    if (!raw) return undefined;
    return {
      inputTokens: raw.inputTokens,
      outputTokens: raw.outputTokens,
      totalTokens: raw.totalTokens,
      ...(raw.cachedTokens && raw.cachedTokens > 0 ? { cachedTokens: raw.cachedTokens } : {}),
    };
  }

  async complete(req: ModelRequest): Promise<ModelResponse> {
    if (req.signal?.aborted) {
      throw new UserCancelledError("not_executed");
    }
    try {
      const res = await this.transport.codexTurn(
        {
          turnId: req.turnId,
          model: this.profile.model.trim() || undefined,
          instructions: req.instructions,
          userText: formatMessagesForCli(req.messages),
          outputSchema: this.capabilities.supportsJsonSchema && req.jsonMode ? req.jsonSchema : undefined,
          timeoutSecs: 180,
        },
        undefined,
        req.signal
      );
      return {
        text: res.text,
        model: this.profile.model.trim() || "codex-default",
        usage: this.mapUsage(res.usage),
        usageCompleteness: res.usage ? "partial" : "unknown",
      };
    } catch (err) {
      throw normalizeCancellationOrExecutionError(err, undefined, {
        signal: req.signal,
        dispatched: true,
      });
    }
  }

  async stream(req: ModelRequest, onDelta: (delta: string) => void): Promise<ModelResponse> {
    if (req.signal?.aborted) {
      throw new UserCancelledError("not_executed");
    }
    let emitted = false;
    try {
      const res = await this.transport.codexTurn(
        {
          turnId: req.turnId,
          model: this.profile.model.trim() || undefined,
          instructions: req.instructions,
          userText: formatMessagesForCli(req.messages),
          outputSchema: this.capabilities.supportsJsonSchema && req.jsonMode ? req.jsonSchema : undefined,
          timeoutSecs: 240,
        },
        this.capabilities.supportsStreaming
          ? (delta) => {
              if (req.signal?.aborted) return;
              emitted = true;
              onDelta(delta);
            }
          : undefined,
        req.signal
      );
      if (!emitted && res.text && !req.signal?.aborted) {
        onDelta(res.text);
      }
      return {
        text: res.text,
        model: this.profile.model.trim() || "codex-default",
        usage: this.mapUsage(res.usage),
        usageCompleteness: res.usage ? "partial" : "unknown",
      };
    } catch (err) {
      throw normalizeCancellationOrExecutionError(err, undefined, {
        signal: req.signal,
        dispatched: true,
      });
    }
  }

  async testConnection(): Promise<{ ok: boolean; detail: string }> {
    const res = await this.transport.checkTool("codex");
    if (res.available) {
      return {
        ok: true,
        detail: `Codex CLI ready (${res.version}) at ${res.path}. Uses local subscription.`,
      };
    }
    return { ok: false, detail: res.error || "Codex CLI not found." };
  }
}
