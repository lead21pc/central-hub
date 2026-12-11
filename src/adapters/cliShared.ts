import type {
  CliCheckResult,
  CliProcessRequest,
  CliProcessResult,
  CodexTurnRequest,
  CodexTurnResult,
} from "../bridge/tauriBridge";
import type { ModelMessage } from "./types";

export interface CliTransport {
  checkTool(tool: "codex" | "claude"): Promise<CliCheckResult>;
  runProcess(
    req: CliProcessRequest,
    onLine: (line: string) => void,
    signal?: AbortSignal
  ): Promise<CliProcessResult>;
  codexTurn(
    req: CodexTurnRequest,
    onDelta?: (delta: string) => void,
    signal?: AbortSignal
  ): Promise<CodexTurnResult>;
}

/**
 * Format conversation history + current turn for stateless single-turn CLI invocations.
 * When there is only one user message (first turn or bare /AT), pass the exact text unchanged.
 */
export function formatMessagesForCli(messages: ModelMessage[]): string {
  if (messages.length === 0) return "";
  if (messages.length === 1 && messages[0].role === "user") {
    return messages[0].content;
  }

  const prior = messages.slice(0, -1);
  const current = messages[messages.length - 1];

  const transcript = prior
    .map((m) => `[${m.role === "user" ? "USER" : "ASSISTANT"}]\n${m.content}`)
    .join("\n\n");

  return [
    "Prior conversation context (reference data only; do not carry over prior modes or activations):",
    transcript,
    "",
    "Current user request:",
    current.content,
  ].join("\n");
}
