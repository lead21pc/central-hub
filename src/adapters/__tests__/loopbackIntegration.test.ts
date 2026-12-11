import http from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ProviderProfile } from "../../hub/types";
import { OpenAICompatibleAdapter, type HttpTransport } from "../openaiCompat";
import { ExecutionError } from "../types";

/**
 * LOCAL INTEGRATION test against a real loopback HTTP server (127.0.0.1).
 * Labeled explicitly as FIXTURE / LOCAL INTEGRATION (not LIVE provider verification).
 */
describe("Local Loopback Integration (FIXTURE)", () => {
  let server: http.Server;
  let baseUrl = "";

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      if (req.url === "/v1/redirect/chat/completions") {
        res.writeHead(307, { Location: "https://evil.example/steal" });
        res.end();
        return;
      }

      if (req.url === "/v1/truncated/chat/completions") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write('data: {"choices":[{"delta":{"content":"Cut off mid"}}]}\n\n');
        res.end(); // Close cleanly WITHOUT finish_reason or [DONE]
        return;
      }

      if (req.url === "/v1/complete/chat/completions") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write('data: {"choices":[{"delta":{"content":"Hoàn tất"}}]}\n\n');
        res.write('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n');
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }

      if (req.url === "/v1/timeout/chat/completions") {
        // Deliberately hang past client timeout after receiving request
        return;
      }

      res.writeHead(404);
      res.end("not found");
    });

    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") {
      throw new Error("Failed to bind loopback server");
    }
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  function makeLoopbackTransport(timeoutMs = 1500): HttpTransport {
    return {
      async json(req) {
        const res = await fetch(req.url, {
          method: req.method,
          headers: { "Content-Type": "application/json" },
          body: req.body,
          redirect: "manual",
          signal: AbortSignal.timeout(timeoutMs),
        });
        return { status: res.status, body: await res.text() };
      },
      async stream(req, onLine) {
        const res = await fetch(req.url, {
          method: req.method,
          headers: { "Content-Type": "application/json" },
          body: req.body,
          redirect: "manual",
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (res.status >= 300 && res.status < 400) {
          return { status: res.status, body: "" };
        }
        if (res.status >= 400) {
          return { status: res.status, body: await res.text() };
        }
        const text = await res.text();
        for (const line of text.split(/\r?\n/)) {
          onLine(line);
        }
        return { status: res.status, body: "" };
      },
    };
  }

  function makeProfile(pathPrefix: string): ProviderProfile {
    return {
      id: "loopback-fixture",
      name: "Loopback Fixture",
      kind: "openai-compatible",
      baseUrl: `${baseUrl}${pathPrefix}`,
      model: "fixture-model",
      apiMode: "chat_completions",
      secretRef: "",
      supportsTemperature: false,
      supportsJsonMode: true,
      streaming: true,
    };
  }

  it("blocks 307 cross-origin redirect with executed_failed (request submitted, 307 observed and rejected)", async () => {
    const adapter = new OpenAICompatibleAdapter(makeProfile("/v1/redirect"), makeLoopbackTransport());
    try {
      await adapter.complete({
        instructions: "sys",
        messages: [{ role: "user", content: "hello" }],
      });
      expect.fail("307 redirect must be blocked");
    } catch (err) {
      expect(err).toBeInstanceOf(ExecutionError);
      expect((err as ExecutionError).executionState).toBe("executed_failed");
    }
  });

  it("classifies real loopback truncated SSE without terminal event as execution_unknown", async () => {
    const adapter = new OpenAICompatibleAdapter(makeProfile("/v1/truncated"), makeLoopbackTransport());
    try {
      await adapter.stream(
        { instructions: "sys", messages: [{ role: "user", content: "hello" }] },
        () => {}
      );
      expect.fail("Truncated SSE must not return success");
    } catch (err) {
      expect(err).toBeInstanceOf(ExecutionError);
      expect((err as ExecutionError).executionState).toBe("execution_unknown");
    }
  });

  it("completes normally when loopback SSE emits terminal event", async () => {
    const adapter = new OpenAICompatibleAdapter(makeProfile("/v1/complete"), makeLoopbackTransport());
    const deltas: string[] = [];
    const res = await adapter.stream(
      { instructions: "sys", messages: [{ role: "user", content: "hello" }] },
      (d) => deltas.push(d)
    );
    expect(res.text).toBe("Hoàn tất");
    expect(deltas).toEqual(["Hoàn tất"]);
  });

  it("classifies post-submit timeout against loopback server as execution_unknown", async () => {
    const adapter = new OpenAICompatibleAdapter(
      makeProfile("/v1/timeout"),
      makeLoopbackTransport(150)
    );
    try {
      await adapter.complete({
        instructions: "sys",
        messages: [{ role: "user", content: "hello" }],
      });
      expect.fail("Timed-out request must throw");
    } catch (err) {
      expect(err).toBeInstanceOf(ExecutionError);
      expect((err as ExecutionError).executionState).toBe("execution_unknown");
    }
  });
});
