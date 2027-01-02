import type { HttpBridgeRequest, HttpBridgeResponse } from "../bridge/tauriBridge";
import type { ExecutorCapabilities, ProviderProfile } from "../hub/types";
import {
  ExecutionError,
  getExecutorCapabilities,
  isUserCancelledError,
  normalizeCancellationOrExecutionError,
  UserCancelledError,
  type ModelAdapter,
  type ModelRequest,
  type ModelResponse,
  type TokenUsage,
  type UsageCompleteness,
} from "./types";

export interface HttpTransport {
  json(payload: HttpBridgeRequest, signal?: AbortSignal): Promise<HttpBridgeResponse>;
  stream(
    payload: HttpBridgeRequest,
    onLine: (line: string) => void,
    signal?: AbortSignal
  ): Promise<HttpBridgeResponse>;
}

function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, "");
}

function redactSecretLikeTokens(text: string): string {
  return text
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, "Bearer [REDACTED]")
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, "[REDACTED]")
    .replace(/X-Subscription-Token\s*[:=]\s*\S+/gi, "X-Subscription-Token: [REDACTED]");
}

function parseTokenUsage(raw: unknown): TokenUsage | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const u = raw as Record<string, unknown>;
  const input =
    typeof u.prompt_tokens === "number"
      ? u.prompt_tokens
      : typeof u.input_tokens === "number"
        ? u.input_tokens
        : null;
  const output =
    typeof u.completion_tokens === "number"
      ? u.completion_tokens
      : typeof u.output_tokens === "number"
        ? u.output_tokens
        : null;
  const total =
    typeof u.total_tokens === "number"
      ? u.total_tokens
      : input !== null && output !== null
        ? input + output
        : null;
  if (input === null && output === null && total === null) return undefined;

  const details = (u.prompt_tokens_details ?? u.input_tokens_details) as
    | Record<string, unknown>
    | undefined;
  const cached = typeof details?.cached_tokens === "number" ? details.cached_tokens : undefined;
  const written = typeof details?.cache_write_tokens === "number" ? details.cache_write_tokens : undefined;

  return {
    inputTokens: input ?? 0,
    outputTokens: output ?? 0,
    totalTokens: total ?? (input ?? 0) + (output ?? 0),
    ...(cached !== undefined && cached > 0 ? { cachedTokens: cached } : {}),
    ...(written !== undefined && written > 0 ? { cacheWriteTokens: written } : {}),
  };
}

function usageCompleteness(raw: unknown): UsageCompleteness {
  if (!parseTokenUsage(raw)) return "unknown";
  const u = raw as Record<string, unknown>;
  const input = u.prompt_tokens ?? u.input_tokens;
  const output = u.completion_tokens ?? u.output_tokens;
  return typeof input === "number" && Number.isFinite(input) && input >= 0
    && typeof output === "number" && Number.isFinite(output) && output >= 0
    ? "complete" : "partial";
}

function extractResponsesText(data: Record<string, unknown>): string {
  if (typeof data.output_text === "string" && data.output_text.length > 0) {
    return data.output_text;
  }
  const output = data.output;
  if (Array.isArray(output)) {
    const parts: string[] = [];
    for (const item of output) {
      if (item && typeof item === "object" && Array.isArray((item as Record<string, unknown>).content)) {
        for (const c of (item as Record<string, unknown>).content as Array<Record<string, unknown>>) {
          if (typeof c.text === "string") {
            parts.push(c.text);
          }
        }
      }
    }
    if (parts.length > 0) return parts.join("");
  }
  return "";
}

function extractChatCompletionText(data: Record<string, unknown>): string {
  const choices = data.choices;
  if (!Array.isArray(choices) || choices.length === 0) return "";
  const first = choices[0] as Record<string, unknown>;
  const msg = first.message as Record<string, unknown> | undefined;
  return typeof msg?.content === "string" ? msg.content : "";
}

function summarizeHttpError(status: number, body: string): string {
  try {
    const parsed = JSON.parse(body) as { error?: { message?: string } };
    if (parsed?.error?.message) {
      return redactSecretLikeTokens(`HTTP ${status}: ${parsed.error.message}`);
    }
  } catch {
    // ignore JSON parse failure
  }
  const snippet = redactSecretLikeTokens(body.trim().slice(0, 240));
  return snippet ? `HTTP ${status}: ${snippet}` : `HTTP ${status}`;
}

export class OpenAICompatibleAdapter implements ModelAdapter {
  readonly profile: ProviderProfile;
  readonly capabilities: ExecutorCapabilities;
  private readonly transport: HttpTransport;

  constructor(profile: ProviderProfile, transport: HttpTransport) {
    this.profile = profile;
    this.capabilities = getExecutorCapabilities(profile);
    this.transport = transport;
  }

  private endpointUrl(): string {
    const base = normalizeBaseUrl(this.profile.baseUrl);
    if (this.profile.apiMode === "responses") {
      return base.endsWith("/responses") ? base : `${base}/responses`;
    }
    return base.endsWith("/chat/completions") ? base : `${base}/chat/completions`;
  }

  /**
   * Explicit cache breakpoints exist on the OpenAI Responses API for GPT-5.6 and later. Other
   * endpoints and models get the plain request, since unknown fields may be refused there.
   */
  private explicitCacheSupported(): boolean {
    if (this.profile.apiMode !== "responses") return false;
    let host = "";
    try { host = new URL(normalizeBaseUrl(this.profile.baseUrl)).hostname; } catch { return false; }
    return host === "api.openai.com" && /^gpt-(?:[6-9]|5\.(?:[6-9]|\d{2,}))/i.test(this.profile.model.trim());
  }

  private buildBody(req: ModelRequest, stream: boolean): Record<string, unknown> {
    if (this.profile.apiMode === "responses") {
      const input: unknown[] = req.messages.map((m) => ({ role: m.role, content: m.content }));
      const body: Record<string, unknown> = {
        model: this.profile.model,
        instructions: req.instructions,
        input,
        store: false,
        stream,
      };
      const split = req.cacheablePrefixChars ?? 0;
      if (this.explicitCacheSupported() && split > 0 && split <= req.instructions.length) {
        // The static part goes first with the only cache breakpoint; the rest follows uncached.
        // Top-level instructions would be placed after the input and never cached.
        const rest = req.instructions.slice(split);
        delete body.instructions;
        body.input = [
          { role: "developer", content: [{ type: "input_text", text: req.instructions.slice(0, split), prompt_cache_breakpoint: { mode: "explicit" } }] },
          ...(rest.trim() ? [{ role: "developer", content: [{ type: "input_text", text: rest }] }] : []),
          ...input,
        ];
        body.prompt_cache_options = { mode: "explicit" };
      }
      if (req.reasoningEffort) body.reasoning = { effort: req.reasoningEffort };
      if (this.capabilities.supportsTemperature && typeof req.temperature === "number") {
        body.temperature = req.temperature;
      }
      if (this.capabilities.supportsJsonMode && req.jsonMode) {
        body.text =
          this.capabilities.supportsJsonSchema && req.jsonSchema
            ? {
                format: {
                  type: "json_schema",
                  name: "central_hub_route",
                  strict: true,
                  schema: req.jsonSchema,
                },
              }
            : { format: { type: "json_object" } };
      }
      return body;
    }

    const messages = [
      { role: "system", content: req.instructions },
      ...req.messages.map((m) => ({ role: m.role, content: m.content })),
    ];
    const body: Record<string, unknown> = {
      model: this.profile.model,
      messages,
      stream,
    };
    if (stream) {
      body.stream_options = { include_usage: true };
    }
    if (this.capabilities.supportsTemperature && typeof req.temperature === "number") {
      body.temperature = req.temperature;
    }
    if (this.capabilities.supportsJsonMode && req.jsonMode) {
      body.response_format = { type: "json_object" };
    }
    return body;
  }

  async complete(req: ModelRequest): Promise<ModelResponse> {
    if (req.signal?.aborted) {
      throw new UserCancelledError("not_executed");
    }
    const body = this.buildBody(req, false);
    let resp: HttpBridgeResponse;
    try {
      resp = await this.transport.json(
        {
          turnId: req.turnId,
          profileId: this.profile.id,
          url: this.endpointUrl(),
          method: "POST",
          secretRef: this.profile.secretRef || undefined,
          body: JSON.stringify(body),
          timeoutSecs: 120,
        },
        req.signal
      );
    } catch (err) {
      if (isUserCancelledError(err)) {
        throw normalizeCancellationOrExecutionError(err, undefined, {
          signal: req.signal,
          dispatched: true,
        });
      }
      const msg = redactSecretLikeTokens(err instanceof Error ? err.message : String(err));
      throw normalizeCancellationOrExecutionError(err, msg, {
        signal: req.signal,
        dispatched: true,
      });
    }

    if (resp.status >= 300 && resp.status < 400) {
      throw new ExecutionError(
        "executed_failed",
        `Blocked HTTP redirect ${resp.status} from ${this.profile.name} to protect credentials.`
      );
    }
    if (resp.status >= 400) {
      throw new ExecutionError(
        "executed_failed",
        `Request failed for ${this.profile.name}: ${summarizeHttpError(resp.status, resp.body)}`
      );
    }

    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(resp.body) as Record<string, unknown>;
    } catch {
      throw new ExecutionError("executed_failed", `${this.profile.name} returned invalid JSON.`);
    }

    const text =
      this.profile.apiMode === "responses"
        ? extractResponsesText(parsed)
        : extractChatCompletionText(parsed);

    if (!text.trim()) {
      throw new ExecutionError("executed_failed", `${this.profile.name} returned an empty response.`);
    }
    return {
      text,
      model: this.profile.model,
      usage: parseTokenUsage(parsed.usage),
      usageCompleteness: usageCompleteness(parsed.usage),
    };
  }

  async stream(req: ModelRequest, onDelta: (delta: string) => void): Promise<ModelResponse> {
    if (req.signal?.aborted) {
      throw new UserCancelledError("not_executed");
    }
    if (!this.capabilities.supportsStreaming) {
      const res = await this.complete(req);
      if (!req.signal?.aborted) {
        onDelta(res.text);
      }
      return res;
    }

    const runStream = async (includeUsageOption: boolean) => {
      if (req.signal?.aborted) {
        throw new UserCancelledError("not_executed");
      }
      const body = this.buildBody(req, true);
      if (!includeUsageOption) {
        delete body.stream_options;
      }
      let accumulated = "";
      let capturedUsage: TokenUsage | undefined;
      let capturedCompleteness: UsageCompleteness = "unknown";
      let sawTerminalEvent = false;
      let streamErrorMessage: string | null = null;

      let resp: HttpBridgeResponse;
      try {
        resp = await this.transport.stream(
          {
            turnId: req.turnId,
            profileId: this.profile.id,
            url: this.endpointUrl(),
            method: "POST",
            secretRef: this.profile.secretRef || undefined,
            body: JSON.stringify(body),
            timeoutSecs: 180,
          },
          (rawLine) => {
            if (req.signal?.aborted) return;
            const line = rawLine.trim();
            if (!line.startsWith("data:")) return;
            const payload = line.slice(5).trim();
            if (!payload) return;
            if (payload === "[DONE]") {
              if (this.profile.apiMode === "chat_completions") {
                sawTerminalEvent = true;
              }
              return;
            }

            try {
              const evt = JSON.parse(payload) as Record<string, unknown>;
              if (evt.error && typeof evt.error === "object") {
                const eObj = evt.error as Record<string, unknown>;
                streamErrorMessage =
                  typeof eObj.message === "string" ? eObj.message : JSON.stringify(eObj);
                return;
              }

              if (this.profile.apiMode === "responses") {
                if (evt.type === "response.output_text.delta" && typeof evt.delta === "string") {
                  accumulated += evt.delta;
                  if (!req.signal?.aborted) onDelta(evt.delta);
                } else if (evt.type === "response.completed") {
                  sawTerminalEvent = true;
                  if (evt.response && typeof evt.response === "object") {
                    const u = parseTokenUsage((evt.response as Record<string, unknown>).usage);
                    if (u) {
                      capturedUsage = u;
                      capturedCompleteness = usageCompleteness((evt.response as Record<string, unknown>).usage);
                    }
                  }
                } else if (
                  evt.type === "response.failed" ||
                  evt.type === "response.incomplete" ||
                  evt.type === "error"
                ) {
                  streamErrorMessage = `Responses stream ended with status '${String(evt.type)}'.`;
                }
              } else {
                const u = parseTokenUsage(evt.usage);
                if (u) {
                  capturedUsage = u;
                  capturedCompleteness = usageCompleteness(evt.usage);
                }
                const choices = evt.choices;
                if (Array.isArray(choices) && choices.length > 0) {
                  const first = choices[0] as Record<string, unknown>;
                  const delta = first.delta as Record<string, unknown> | undefined;
                  if (typeof delta?.content === "string" && delta.content.length > 0) {
                    accumulated += delta.content;
                    if (!req.signal?.aborted) onDelta(delta.content);
                  }
                  if (typeof first.finish_reason === "string" && first.finish_reason.trim().length > 0) {
                    sawTerminalEvent = true;
                  }
                }
              }
            } catch {
              // ignore non-JSON keepalive lines
            }
          },
          req.signal
        );
      } catch (err) {
        if (isUserCancelledError(err)) {
          throw normalizeCancellationOrExecutionError(err, undefined, {
            signal: req.signal,
            dispatched: true,
          });
        }
        const msg = redactSecretLikeTokens(err instanceof Error ? err.message : String(err));
        throw normalizeCancellationOrExecutionError(err, msg, {
          signal: req.signal,
          dispatched: true,
        });
      }

      return { resp, accumulated, capturedUsage, capturedCompleteness, sawTerminalEvent, streamErrorMessage };
    };

    let attempt = await runStream(true);
    let retried = false;
    if (
      attempt.resp.status === 400 &&
      this.profile.apiMode === "chat_completions" &&
      /stream_options/i.test(attempt.resp.body)
    ) {
      retried = true;
      attempt = await runStream(false);
    }

    if (attempt.resp.status >= 300 && attempt.resp.status < 400) {
      throw new ExecutionError(
        "executed_failed",
        `Blocked HTTP redirect ${attempt.resp.status} from ${this.profile.name} to protect credentials.`
      );
    }
    if (attempt.resp.status >= 400) {
      throw new ExecutionError(
        "executed_failed",
        `Stream request failed for ${this.profile.name}: ${summarizeHttpError(attempt.resp.status, attempt.resp.body)}`
      );
    }
    if (attempt.streamErrorMessage) {
      throw new ExecutionError(
        "executed_failed",
        `Stream error from ${this.profile.name}: ${redactSecretLikeTokens(attempt.streamErrorMessage)}`
      );
    }
    if (!attempt.sawTerminalEvent) {
      throw new ExecutionError(
        "execution_unknown",
        `${this.profile.name} ended the stream without a valid terminal event (execution state UNKNOWN).`
      );
    }
    if (!attempt.accumulated.trim()) {
      throw new ExecutionError(
        "executed_failed",
        `${this.profile.name} ended the stream without response content.`
      );
    }
    return {
      text: attempt.accumulated,
      model: this.profile.model,
      usage: attempt.capturedUsage,
      usageCompleteness: retried && attempt.capturedUsage ? "partial" : attempt.capturedCompleteness,
    };
  }

  async testConnection(): Promise<{ ok: boolean; detail: string }> {
    const base = normalizeBaseUrl(this.profile.baseUrl);
    const modelsUrl = `${base}/models`;
    try {
      const resp = await this.transport.json({
        profileId: this.profile.id,
        url: modelsUrl,
        method: "GET",
        secretRef: this.profile.secretRef || undefined,
        timeoutSecs: 15,
      });
      if (resp.status >= 200 && resp.status < 300) {
        return { ok: true, detail: `Connected to ${modelsUrl} (HTTP ${resp.status}).` };
      }
      return { ok: false, detail: summarizeHttpError(resp.status, resp.body) };
    } catch (err) {
      return {
        ok: false,
        detail: redactSecretLikeTokens(err instanceof Error ? err.message : String(err)),
      };
    }
  }
}
