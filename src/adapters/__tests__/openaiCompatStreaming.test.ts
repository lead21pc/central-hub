import { describe,expect,it } from "vitest";
import { OpenAICompatibleAdapter,type HttpTransport } from "../openaiCompat";
import {
ExecutionError
} from "../types";
import type { ProviderProfile } from "../../hub/types";

const MOCK_PROFILE: ProviderProfile = {
  id: "mock",
  name: "Mock Provider",
  kind: "openai-compatible",
  baseUrl: "https://example.invalid/v1",
  model: "mock-model",
  apiMode: "chat_completions",
  secretRef: "",
  supportsTemperature: true,
  supportsJsonMode: true,
  streaming: true,
};



describe("OpenAICompatibleAdapter stream terminal & capabilities", () => {
  it("respects capabilities flags, parses complete SSE stream, and captures token usage", async () => {
    const sentPayloads: Record<string, unknown>[] = [];
    const transport: HttpTransport = {
      async json(req) {
        expect(req.profileId).toBe("mock");
        sentPayloads.push(JSON.parse(req.body ?? "{}"));
        return {
          status: 200,
          body: JSON.stringify({
            choices: [{ message: { content: "ok" } }],
            usage: {
              prompt_tokens: 720,
              completion_tokens: 45,
              total_tokens: 765,
              prompt_tokens_details: { cached_tokens: 256 },
            },
          }),
        };
      },
      async stream(req, onLine) {
        expect(req.profileId).toBe("mock");
        sentPayloads.push(JSON.parse(req.body ?? "{}"));
        onLine('data: {"choices":[{"delta":{"content":"Xin "}}]}');
        onLine('data: {"choices":[{"delta":{"content":"chào"},"finish_reason":"stop"}]}');
        onLine(
          'data: {"choices":[],"usage":{"prompt_tokens":1500,"completion_tokens":20,"total_tokens":1520}}'
        );
        onLine("data: [DONE]");
        return { status: 200, body: "" };
      },
    };

    const adapter = new OpenAICompatibleAdapter(
      { ...MOCK_PROFILE, supportsTemperature: false, supportsJsonMode: false },
      transport
    );
    expect(adapter.capabilities.networkBoundary).toBe("native_bound_http");
    expect(adapter.capabilities.supportsNativeWebSearch).toBe(false);

    const completed = await adapter.complete({
      instructions: "sys",
      messages: [{ role: "user", content: "hi" }],
      temperature: 0,
      jsonMode: true,
    });
    expect(sentPayloads[0]).not.toHaveProperty("temperature");
    expect(sentPayloads[0]).not.toHaveProperty("response_format");
    expect(completed.usage?.totalTokens).toBe(765);

    const chunks: string[] = [];
    const streamed = await adapter.stream(
      { instructions: "sys", messages: [{ role: "user", content: "hi" }] },
      (d) => chunks.push(d)
    );
    expect(streamed.text).toBe("Xin chào");
    expect(chunks).toEqual(["Xin ", "chào"]);
  });

  it("rejects truncated chat_completions SSE missing [DONE] and finish_reason as execution_unknown", async () => {
    const transport: HttpTransport = {
      async json() {
        return { status: 200, body: "{}" };
      },
      async stream(_req, onLine) {
        onLine('data: {"choices":[{"delta":{"content":"Partial answer..."}}]}');
        // No finish_reason and no [DONE]
        return { status: 200, body: "" };
      },
    };
    const adapter = new OpenAICompatibleAdapter(MOCK_PROFILE, transport);
    try {
      await adapter.stream(
        { instructions: "sys", messages: [{ role: "user", content: "hi" }] },
        () => {}
      );
      expect.fail("Truncated SSE stream must not succeed");
    } catch (err) {
      expect(err).toBeInstanceOf(ExecutionError);
      expect((err as ExecutionError).executionState).toBe("execution_unknown");
    }
  });

  it("rejects truncated responses SSE missing response.completed as execution_unknown", async () => {
    const transport: HttpTransport = {
      async json() {
        return { status: 200, body: "{}" };
      },
      async stream(_req, onLine) {
        onLine('data: {"type":"response.output_text.delta","delta":"Halfway..."}');
        return { status: 200, body: "" };
      },
    };
    const adapter = new OpenAICompatibleAdapter(
      { ...MOCK_PROFILE, apiMode: "responses" },
      transport
    );
    expect(adapter.capabilities.supportsJsonSchema).toBe(true);
    try {
      await adapter.stream(
        { instructions: "sys", messages: [{ role: "user", content: "hi" }] },
        () => {}
      );
      expect.fail("Truncated Responses SSE stream must not succeed");
    } catch (err) {
      expect(err).toBeInstanceOf(ExecutionError);
      expect((err as ExecutionError).executionState).toBe("execution_unknown");
    }
  });

  it("redacts leaked bearer/sk tokens in HTTP error summaries", async () => {
    const transport: HttpTransport = {
      async json() {
        return {
          status: 401,
          body: JSON.stringify({
            error: { message: "Invalid key Bearer sk-secret-abcdef123456" },
          }),
        };
      },
      async stream() {
        return { status: 200, body: "" };
      },
    };
    const adapter = new OpenAICompatibleAdapter(MOCK_PROFILE, transport);
    try {
      await adapter.complete({ instructions: "sys", messages: [{ role: "user", content: "hi" }] });
      expect.fail("Expected HTTP 401 failure");
    } catch (err) {
      expect(err).toBeInstanceOf(ExecutionError);
      expect((err as ExecutionError).executionState).toBe("executed_failed");
      expect((err as Error).message).not.toContain("sk-secret-abcdef123456");
      expect((err as Error).message).toContain("[REDACTED]");
    }
  });
});
