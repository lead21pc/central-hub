import type { ExecutorCapabilities, ProviderProfile } from "../hub/types";
import { formatMessagesForCli, type CliTransport } from "./cliShared";
import {
  ExecutionError,
  getExecutorCapabilities,
  normalizeCancellationOrExecutionError,
  UserCancelledError,
  type ModelAdapter,
  type ModelRequest,
  type ModelResponse,
  type TokenUsage,
  type UsageCompleteness,
} from "./types";

function parseClaudeUsage(raw: unknown): TokenUsage | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const u = raw as Record<string, unknown>;
  const input = typeof u.input_tokens === "number" ? u.input_tokens : 0;
  const cacheCreate =
    typeof u.cache_creation_input_tokens === "number" ? u.cache_creation_input_tokens : 0;
  const cacheRead =
    typeof u.cache_read_input_tokens === "number" ? u.cache_read_input_tokens : 0;
  const output = typeof u.output_tokens === "number" ? u.output_tokens : 0;
  const totalInput = input + cacheCreate + cacheRead;
  if (totalInput === 0 && output === 0) return undefined;
  return {
    inputTokens: totalInput,
    outputTokens: output,
    totalTokens: totalInput + output,
    ...(cacheRead > 0 ? { cachedTokens: cacheRead } : {}),
  };
}

export class ClaudeCliAdapter implements ModelAdapter {
  readonly profile: ProviderProfile;
  readonly capabilities: ExecutorCapabilities;
  private readonly transport: CliTransport;

  constructor(profile: ProviderProfile, transport: CliTransport) {
    this.profile = profile;
    this.capabilities = getExecutorCapabilities(profile);
    this.transport = transport;
  }

  private buildArgs(req: ModelRequest, stream: boolean): string[] {
    const args: string[] = [
      "-p",
      "--output-format",
      "stream-json",
      "--verbose",
      "--tools",
      "",
      "--disable-slash-commands",
      "--strict-mcp-config",
      "--no-session-persistence",
      "--system-prompt",
      req.instructions,
    ];
    if (stream && this.capabilities.supportsStreaming) {
      args.push("--include-partial-messages");
    }
    const model = this.profile.model.trim();
    if (model) {
      args.push("--model", model);
    }
    if (this.capabilities.supportsJsonSchema && req.jsonMode && req.jsonSchema) {
      args.push("--json-schema", JSON.stringify(req.jsonSchema));
    }
    return args;
  }

  private async runTurn(req: ModelRequest, onDelta?: (delta: string) => void): Promise<ModelResponse> {
    if (req.signal?.aborted) {
      throw new UserCancelledError("not_executed");
    }
    let streamedText = "";
    let resultText = "";
    let structuredText = "";
    let assistantText = "";
    let usage: TokenUsage | undefined;
    let usageCompleteness: UsageCompleteness = "unknown";
    let errorFromResult = "";
    let sawResultEvent = false;

    let proc: { exitCode: number; stderr: string };
    try {
      proc = await this.transport.runProcess(
        {
          turnId: req.turnId,
          tool: "claude",
          args: this.buildArgs(req, Boolean(onDelta)),
          stdinText: formatMessagesForCli(req.messages),
          stripApiKeys: true,
          timeoutSecs: 240,
        },
        (rawLine) => {
          if (req.signal?.aborted) return;
          const line = rawLine.trim();
          if (!line) return;
          let evt: Record<string, unknown>;
          try {
            evt = JSON.parse(line) as Record<string, unknown>;
          } catch {
            return;
          }

          if (evt.type === "stream_event" && evt.event && typeof evt.event === "object") {
            const inner = evt.event as Record<string, unknown>;
            if (inner.type === "content_block_delta" && inner.delta && typeof inner.delta === "object") {
              const d = inner.delta as Record<string, unknown>;
              if (d.type === "text_delta" && typeof d.text === "string" && d.text.length > 0) {
                streamedText += d.text;
                if (!req.signal?.aborted) {
                  onDelta?.(d.text);
                }
              }
            }
            return;
          }

          if (evt.type === "assistant" && evt.message && typeof evt.message === "object") {
            const msg = evt.message as Record<string, unknown>;
            if (Array.isArray(msg.content)) {
              const parts: string[] = [];
              for (const block of msg.content) {
                if (block && typeof block === "object") {
                  const b = block as Record<string, unknown>;
                  if (b.type === "text" && typeof b.text === "string") {
                    parts.push(b.text);
                  }
                }
              }
              if (parts.length > 0) {
                assistantText = parts.join("");
              }
            }
            return;
          }

          if (evt.type === "result") {
            sawResultEvent = true;
            if (evt.is_error === true && typeof evt.result === "string") {
              errorFromResult = evt.result;
            }
            if (typeof evt.result === "string" && evt.result.trim()) {
              resultText = evt.result;
            }
            if (evt.structured_output && typeof evt.structured_output === "object") {
              structuredText = JSON.stringify(evt.structured_output);
            }
            const u = parseClaudeUsage(evt.usage);
            if (u) {
              usage = u;
              const raw = evt.usage as Record<string, unknown>;
              usageCompleteness = typeof raw.input_tokens === "number" && typeof raw.output_tokens === "number"
                ? "complete" : "partial";
            }
          }
        },
        req.signal
      );
    } catch (err) {
      throw normalizeCancellationOrExecutionError(err, undefined, {
        signal: req.signal,
        dispatched: true,
      });
    }

    if (errorFromResult) {
      throw new ExecutionError("executed_failed", `Claude CLI reported an error: ${errorFromResult}`);
    }
    if (proc.exitCode !== 0) {
      const detail = proc.stderr.trim().slice(0, 300);
      throw new ExecutionError(
        "executed_failed",
        `Claude CLI exited with code ${proc.exitCode}${detail ? `: ${detail}` : ""}`
      );
    }
    if (!sawResultEvent) {
      throw new ExecutionError(
        "execution_unknown",
        "Claude CLI exited without a 'result' event (execution state UNKNOWN)."
      );
    }

    const finalText = (structuredText || resultText || streamedText || assistantText).trim();
    if (!finalText) {
      throw new ExecutionError("executed_failed", "Claude CLI returned no text content.");
    }
    if (onDelta && !streamedText) {
      onDelta(finalText);
    }

    return {
      text: finalText,
      model: this.profile.model.trim() || "claude-default",
      usage,
      usageCompleteness,
    };
  }

  async complete(req: ModelRequest): Promise<ModelResponse> {
    return this.runTurn(req);
  }

  async stream(req: ModelRequest, onDelta: (delta: string) => void): Promise<ModelResponse> {
    return this.runTurn(req, onDelta);
  }

  async testConnection(): Promise<{ ok: boolean; detail: string }> {
    const res = await this.transport.checkTool("claude");
    if (res.available) {
      return {
        ok: true,
        detail: `Claude CLI ready (${res.version}) at ${res.path}. Uses local subscription.`,
      };
    }
    return { ok: false, detail: res.error || "Claude CLI not found." };
  }
}
