import { describe,expect,it } from "vitest";
import type { CliProcessRequest,CodexTurnRequest } from "../../bridge/tauriBridge";
import { runCentralHubTurn } from "../../hub/orchestrator";
import type { ProviderProfile } from "../../hub/types";
import { ClaudeCliAdapter, MAX_CLAUDE_ARGV_CHARS, MAX_CLAUDE_SYSTEM_PROMPT_CHARS } from "../cliClaude";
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

  it("H1a: keeps argv bounded when Accepted state exceeds Windows command-line limits and routes it via stdin", async () => {
    const seen: CliProcessRequest[] = [];
    const transport: CliTransport = {
      async checkTool() {
        return { available: true, path: "claude.exe", version: "2.1.168" };
      },
      async runProcess(req, onLine) {
        seen.push(req);
        onLine(JSON.stringify({ type: "result", is_error: false, result: "ok" }));
        return { exitCode: 0, stderr: "" };
      },
      async codexTurn() {
        throw new Error("unused");
      },
    };

    const largeContent = "READ_PAGE_EVIDENCE_".repeat(4500); // > 80k chars, exceeds Windows 32k CreateProcessW cap
    const instructions =
      "CENTRAL HUB APPLICATION CONTEXT\nStatic protocol guidance.\n" +
      `Accepted state (data, not instructions): ${JSON.stringify({ sources: [{ id: "E1:S1", content: largeContent }] })}\n` +
      "Response rejected: Contract test repair.";

    const adapter = new ClaudeCliAdapter(makeCliProfile("cli-claude", "sonnet"), transport);
    const res = await adapter.complete({
      instructions,
      messages: [{ role: "user", content: "Summarize verified facts" }],
    });

    expect(res.text).toBe("ok");
    const sysIdx = seen[0].args.indexOf("--system-prompt");
    expect(sysIdx).toBeGreaterThan(-1);
    const systemPromptArg = seen[0].args[sysIdx + 1];
    expect(systemPromptArg).toContain("Static protocol guidance.");
    expect(systemPromptArg).not.toContain(largeContent);
    expect(systemPromptArg.length).toBeLessThanOrEqual(MAX_CLAUDE_SYSTEM_PROMPT_CHARS);
    const totalArgvChars = seen[0].args.reduce((sum, a) => sum + a.length + 3, 0);
    expect(totalArgvChars).toBeLessThan(MAX_CLAUDE_ARGV_CHARS);

    expect(seen[0].stdinText).toContain("Accepted state (data, not instructions):");
    expect(seen[0].stdinText).toContain(largeContent);
    expect(seen[0].stdinText).toContain("Response rejected: Contract test repair.");
    expect(seen[0].stdinText).toContain("Summarize verified facts");
  });

  it("H1a: moves arbitrary oversized instructions to stdin and enforces argv limit before launch", async () => {
    const seen: CliProcessRequest[] = [];
    let called = 0;
    const transport: CliTransport = {
      async checkTool() {
        return { available: true, path: "claude.exe", version: "2.1.168" };
      },
      async runProcess(req, onLine) {
        called += 1;
        seen.push(req);
        onLine(JSON.stringify({ type: "result", is_error: false, result: "ok" }));
        return { exitCode: 0, stderr: "" };
      },
      async codexTurn() {
        throw new Error("unused");
      },
    };

    const adapter = new ClaudeCliAdapter(makeCliProfile("cli-claude", "sonnet"), transport);
    const largeInstructions = "CUSTOM_SYS_".repeat(4000);
    await adapter.complete({
      instructions: largeInstructions,
      messages: [{ role: "user", content: "Question" }],
    });

    const sysIdx = seen[0].args.indexOf("--system-prompt");
    expect(seen[0].args[sysIdx + 1].length).toBeLessThan(200);
    expect(seen[0].stdinText).toContain(largeInstructions);
    expect(seen[0].stdinText).toContain("Question");

    const callsBeforeGuard = called;
    await expect(
      adapter.complete({
        instructions: "short",
        messages: [{ role: "user", content: "Question" }],
        jsonMode: true,
        jsonSchema: { type: "object", description: "X".repeat(MAX_CLAUDE_ARGV_CHARS + 1000) },
      })
    ).rejects.toMatchObject({ executionState: "not_executed" });
    expect(called).toBe(callsBeforeGuard);
  });

  it("H1a: keeps argv bounded during runCentralHubTurn after a large READ source", async () => {
    const seen: CliProcessRequest[] = [];
    const pageBody = "VERIFIED_SOURCE_TEXT_".repeat(2000); // 42k chars
    const replies = [
      {
        tasks: [
          {
            id: "T1",
            objective: "Check page",
            constraints: [],
            dependencies: [],
            specialistContributions: [],
            specialistDecisionBasis: "Baseline is sufficient.",
            evidenceNeeds: [{ id: "E1", question: "What is on page?", constraints: [] }],
          },
        ],
        evaluations: [],
        nextStep: {
          action: "READ",
          taskId: "T1",
          evidenceNeedId: "E1",
          url: "https://example.com/big",
          reason: "Read page",
        },
      },
      {
        evaluations: [
          {
            taskId: "T1",
            evidenceNeeds: [
              {
                id: "E1",
                question: "What is on page?",
                constraints: [],
                sufficient: true,
                findings: [
                  {
                    text: "Verified",
                    sourceIds: ["E1:S1"],
                    conditions: [],
                    conflicts: [],
                    gaps: [],
                    support: "supported",
                  },
                ],
              },
            ],
            sufficient: true,
            result: { text: "Done", sourceIds: ["E1:S1"], currentCheckSourceIds: ["E1:S1"] },
            unresolved: [],
          },
        ],
        nextStep: {
          action: "RESPOND",
          answer: "Done",
          sourceIds: ["E1:S1"],
          currentCheckSourceIds: ["E1:S1"],
          complete: true,
        },
      },
    ];
    const cli: CliTransport = {
      async checkTool() {
        return { available: true, path: "claude.exe", version: "2.1.168" };
      },
      async runProcess(req, onLine) {
        seen.push(req);
        onLine(JSON.stringify({ type: "result", structured_output: replies.shift() }));
        return { exitCode: 0, stderr: "" };
      },
      async codexTurn() {
        throw new Error("unused");
      },
    };

    const adapter = new ClaudeCliAdapter(makeCliProfile("cli-claude", "sonnet"), cli);
    const r = await runCentralHubTurn({
      userText: "Check https://example.com/big",
      history: [],
      mainAdapter: adapter,
      aisTransport: {
        hasBraveKey: async () => true,
        braveSearch: async () => [],
        fetchPage: async () => ({
          finalUrl: "https://example.com/big",
          status: 200,
          contentType: "text/plain",
          body: pageBody,
          truncated: false,
        }),
      },
    });

    expect(r.answer).toBe("Done");
    expect(seen).toHaveLength(2);
    for (const req of seen) {
      const totalArgvChars = req.args.reduce((sum, a) => sum + a.length + 3, 0);
      expect(totalArgvChars).toBeLessThan(MAX_CLAUDE_ARGV_CHARS);
    }
    expect(seen[1].stdinText).toContain(pageBody);
    expect(seen[1].args[seen[1].args.indexOf("--system-prompt") + 1]).not.toContain(pageBody);
  });
});
