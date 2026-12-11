import type { ProviderKind, ProviderProfile } from "../hub/types";
import { ClaudeCliAdapter } from "./cliClaude";
import { CodexCliAdapter } from "./cliCodex";
import type { CliTransport } from "./cliShared";
import { OpenAICompatibleAdapter, type HttpTransport } from "./openaiCompat";
import type { ModelAdapter } from "./types";

export interface AdapterTransports {
  http: HttpTransport;
  cli: CliTransport;
}

export function isCliProfileKind(kind: ProviderKind): boolean {
  return kind === "cli-codex" || kind === "cli-claude";
}

export function providerKindBadge(kind: ProviderKind): string {
  switch (kind) {
    case "openai-compatible":
      return "API";
    case "cli-codex":
      return "CLI·Codex";
    case "cli-claude":
      return "CLI·Claude";
  }
}

export function createModelAdapter(
  profile: ProviderProfile,
  transports: AdapterTransports
): ModelAdapter {
  switch (profile.kind) {
    case "openai-compatible":
      return new OpenAICompatibleAdapter(profile, transports.http);
    case "cli-codex":
      return new CodexCliAdapter(profile, transports.cli);
    case "cli-claude":
      return new ClaudeCliAdapter(profile, transports.cli);
  }
}
