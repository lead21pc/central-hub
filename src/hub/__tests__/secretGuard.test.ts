import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(__dirname, "../../..");

const SECRET_PATTERNS: Array<{ name: string; regex: RegExp }> = [
  { name: "OpenAI key", regex: /\bsk-(?:proj-|live-)?[A-Za-z0-9_-]{20,}\b/ },
  { name: "Anthropic key", regex: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/ },
  { name: "Google API key", regex: /\bAIza[0-9A-Za-z_-]{30,}\b/ },
  { name: "GitHub PAT", regex: /\bgh[pousr]_[A-Za-z0-9]{25,}\b/ },
  { name: "Brave Search key", regex: /\bBSA[A-Za-z0-9_-]{20,}\b/ },
  { name: "Hardcoded personal Windows path", regex: /C:\\Users\\[A-Za-z0-9._-]+/i },
];

function collectSourceFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (
      entry.name === "node_modules" ||
      entry.name === "target" ||
      entry.name === "dist" ||
      entry.name === ".git"
    ) {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectSourceFiles(full));
    } else if (/\.(ts|tsx|rs|json|toml|yaml|yml|md|html|css)$/.test(entry.name)) {
      results.push(full);
    }
  }
  return results;
}

describe("Monorepo secret & personal-path leak guard", () => {
  it("contains zero hardcoded API keys or personal Windows paths in tracked source", () => {
    const files = collectSourceFiles(REPO_ROOT).filter(
      (f) => !f.endsWith("secretGuard.test.ts") && !f.endsWith("pnpm-lock.yaml")
    );
    const violations: string[] = [];

    for (const file of files) {
      const content = readFileSync(file, "utf8");
      const rel = path.relative(REPO_ROOT, file);
      for (const { name, regex } of SECRET_PATTERNS) {
        if (regex.test(content)) {
          violations.push(`${rel}: matched ${name}`);
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it("config.example.json contains no plaintext apiKey fields", () => {
    const example = readFileSync(path.join(REPO_ROOT, "config.example.json"), "utf8");
    expect(example).not.toMatch(/"(apiKey|api_key|openai_api_key|brave_api_key)"/i);
  });
});
