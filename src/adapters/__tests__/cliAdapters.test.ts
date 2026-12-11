import { describe,expect,it } from "vitest";
import type { CliProcessRequest,CodexTurnRequest } from "../../bridge/tauriBridge";
import type { ProviderProfile } from "../../hub/types";
import { ClaudeCliAdapter } from "../cliClaude";
import { CodexCliAdapter } from "../cliCodex";
import { formatMessagesForCli,type CliTransport } from "../cliShared";
import { ExecutionError } from "../types";

function makeCliProfile(kind: "cli-codex" | "cli-claude", model: string): ProviderProfile {
  return {
    id: kind,
    name: kind,
    kind,
    baseUrl: "",
    model,
    apiMode: "chat_completions",
    secretRef: "",
    supportsTemperature: false,
    supportsJsonMode: true,
    streaming: true,
  };
}

describe("formatMessagesForCli", () => {
  it("passes single user message verbatim without wrapper", () => {
    expect(formatMessagesForCli([{ role: "user", content: "/AT\nHello" }])).toBe("/AT\nHello");
  });

  it("formats multi-turn history clearly with current request separated", () => {
    const out = formatMessagesForCli([
      { role: "user", content: "Turn 1" },
      { role: "assistant", content: "Reply 1" },
      { role: "user", content: "Turn 2" },
    ]);
    expect(out).toContain("[USER]\nTurn 1");
    expect(out).toContain("[ASSISTANT]\nReply 1");
    expect(out).toContain("Current user request:\nTurn 2");
  });
});

describe("CodexCliAdapter", () => {
  it("forwards instructions, outputSchema, streams deltas, and captures usage", async () => {
    const seen: CodexTurnRequest[] = [];
    const transport: CliTransport = {
      async checkTool() {
        return { available: true, path: "codex.cmd", version: "codex-cli 0.160.1" };
      },
      async runProcess() {
        throw new Error("unused");
      },
      async codexTurn(req, onDelta) {
        seen.push(req);
        onDelta?.("Xin ");
        onDelta?.("chào");
        return {
          text: "Xin chào",
          usage: { inputTokens: 900, outputTokens: 25, totalTokens: 925, cachedTokens: 128 },
        };
      },
    };

    const adapter = new CodexCliAdapter(makeCliProfile("cli-codex", "gpt-6.1-sol"), transport);
    const deltas: string[] = [];
    const res = await adapter.stream(
      {
        instructions: "HUB_CI",
        messages: [{ role: "user", content: "Chào" }],
        jsonMode: true,
        jsonSchema: { type: "object" },
      },
      (d) => deltas.push(d)
    );

    expect(seen[0].model).toBe("gpt-6.1-sol");
    expect(seen[0].outputSchema).toEqual({ type: "object" });
    expect(deltas).toEqual(["Xin ", "chào"]);
    expect(res.text).toBe("Xin chào");
    expect(res.usage).toEqual({
      inputTokens: 900,
      outputTokens: 25,
      totalTokens: 925,
      cachedTokens: 128,
    });
    expect((await adapter.testConnection()).ok).toBe(true);
  });
});

describe("ClaudeCliAdapter", () => {
  it("disables tools, strips API keys, streams text_delta, and parses result + usage", async () => {
    const seen: CliProcessRequest[] = [];
    const transport: CliTransport = {
      async checkTool() {
        return { available: true, path: "claude.exe", version: "2.1.168" };
      },
      async runProcess(req, onLine) {
        seen.push(req);
        onLine(
          JSON.stringify({
            type: "stream_event",
            event: { type: "content_block_delta", delta: { type: "text_delta", text: "Chào " } },
          })
        );
        onLine(
          JSON.stringify({
            type: "stream_event",
            event: { type: "content_block_delta", delta: { type: "text_delta", text: "bạn." } },
          })
        );
        onLine(
          JSON.stringify({
            type: "result",
            is_error: false,
            result: "Chào bạn.",
            usage: { input_tokens: 400, cache_read_input_tokens: 600, output_tokens: 30 },
          })
        );
        return { exitCode: 0, stderr: "" };
      },
      async codexTurn() {
        throw new Error("unused");
      },
    };

    const adapter = new ClaudeCliAdapter(makeCliProfile("cli-claude", "sonnet"), transport);
    const deltas: string[] = [];
    const res = await adapter.stream(
      { instructions: "HUB_CI", messages: [{ role: "user", content: "Hi" }] },
      (d) => deltas.push(d)
    );

    expect(seen[0].tool).toBe("claude");
    expect(seen[0].stripApiKeys).toBe(true);
    expect(seen[0].args).toContain("--tools");
    expect(seen[0].args).toContain("");
    expect(seen[0].args).toContain("--disable-slash-commands");
    expect(seen[0].args).toContain("--no-session-persistence");
    expect(deltas).toEqual(["Chào ", "bạn."]);
    expect(res.text).toBe("Chào bạn.");
    expect(res.usage).toEqual({
      inputTokens: 1000,
      outputTokens: 30,
      totalTokens: 1030,
      cachedTokens: 600,
    });
  });

  it("classifies exit 0 without terminal result event as execution_unknown", async () => {
    const transport: CliTransport = {
      async checkTool() {
        return { available: true, path: "claude.exe", version: "2.1.168" };
      },
      async runProcess(_req, onLine) {
        onLine(
          JSON.stringify({
            type: "stream_event",
            event: { type: "content_block_delta", delta: { type: "text_delta", text: "Cut off" } },
          })
        );
        return { exitCode: 0, stderr: "" };
      },
      async codexTurn() {
        throw new Error("unused");
      },
    };
    const adapter = new ClaudeCliAdapter(makeCliProfile("cli-claude", "sonnet"), transport);
    try {
      await adapter.stream({ instructions: "sys", messages: [{ role: "user", content: "hi" }] }, () => {});
      expect.fail("Missing result event must not succeed");
    } catch (err) {
      expect(err).toBeInstanceOf(ExecutionError);
      expect((err as ExecutionError).executionState).toBe("execution_unknown");
    }
  });
});
