import { describe, expect, it } from "vitest";
import { parseUserDirectives } from "../directiveParser";

describe("parseUserDirectives — /AT admission", () => {
  it("admits exact /AT, /AT P1, /AT P2 after leading blank or whitespace-only lines (LF & CRLF)", () => {
    const r1 = parseUserDirectives("\n  \t \n/AT\nDraft a prompt for X.");
    expect(r1.authoring).toEqual({ form: "/AT", body: "Draft a prompt for X." });
    expect(r1.authoringRejectedReason).toBeNull();

    const r2 = parseUserDirectives("\r\n/AT P1\r\nUse current context.");
    expect(r2.authoring).toEqual({ form: "/AT P1", body: "Use current context." });

    const r3 = parseUserDirectives("/AT P2\nRevise this prompt.");
    expect(r3.authoring).toEqual({ form: "/AT P2", body: "Revise this prompt." });
  });

  it("rejects untrimmed leading/trailing spaces, wrong case, extra tokens, and legacy /AUTHOR", () => {
    for (const bad of [
      " /AT\nhello",
      "/AT \nhello",
      "/at\nhello",
      "/AT  P1\nhello",
      "/AT P3\nhello",
      "/AT P1 extra\nhello",
      "/AUTHOR CODEX\nhello",
    ]) {
      const res = parseUserDirectives(bad);
      expect(res.authoring).toBeNull();
      expect(res.authoringRejectedReason).toBeTruthy();
    }
  });

  it("does not activate /AT on later lines or inside quotes/code fences", () => {
    expect(parseUserDirectives("Hello\n/AT\nBody").authoring).toBeNull();
    expect(parseUserDirectives('"/AT"\nBody').authoring).toBeNull();
    expect(parseUserDirectives("```text\n/AT\n```").authoring).toBeNull();
  });
});

describe("parseUserDirectives — /SEARCH spans", () => {
  it("extracts valid closed /SEARCH ... # spans", () => {
    const res = parseUserDirectives("Check this: /SEARCH Python 3.14 release date # and also /SEARCH Tauri v2 docs #.");
    // Note: '#.' is NOT standalone '#' (must be separated by whitespace/boundary)
    expect(res.searchSpans).toEqual([{ instruction: "Python 3.14 release date" }]);
    expect(res.searchWarnings.length).toBe(1);

    const cleanTwo = parseUserDirectives("/SEARCH query one # then /SEARCH query two #");
    expect(cleanTwo.searchSpans).toEqual([
      { instruction: "query one" },
      { instruction: "query two" },
    ]);
    expect(cleanTwo.searchWarnings).toEqual([]);
  });

  it("ignores /SEARCH inside fenced code, inline code, blockquotes, and quotes", () => {
    const input = [
      "```",
      "/SEARCH inside fence #",
      "```",
      "> /SEARCH inside quote #",
      'Example: "/SEARCH inside double quotes #" and `/SEARCH inside inline code #`',
    ].join("\n");
    const res = parseUserDirectives(input);
    expect(res.searchSpans).toEqual([]);
    expect(res.searchWarnings).toEqual([]);
  });

  it("rejects nested directive openers while preserving independently valid spans", () => {
    const res = parseUserDirectives("/SEARCH outer /SEARCH inner # and /SEARCH valid span #");
    expect(res.searchSpans).toEqual([{ instruction: "valid span" }]);
    expect(res.searchWarnings.some((w) => w.includes("nested"))).toBe(true);
  });

  it("rejects empty, unclosed, and lowercase /search spans", () => {
    expect(parseUserDirectives("/SEARCH #").searchSpans).toEqual([]);
    expect(parseUserDirectives("/SEARCH missing close").searchSpans).toEqual([]);
    const lower = parseUserDirectives("/search lowercase #");
    expect(lower.searchSpans).toEqual([]);
    expect(lower.searchWarnings.length).toBe(1);
  });
});
