import { beforeEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { CurrentTraceView } from "../../ui/TracePanel";
import { invoke } from "@tauri-apps/api/core";
import { createTauriAisTransport } from "../tauriAisTransport";
import { clearAisCache } from "../../bridge/tauriBridge";
import { classifyExecutionError, UserCancelledError, type ModelAdapter } from "../../adapters/types";
import { runCentralHubTurn } from "../../hub/orchestrator";
import { DEFAULT_APP_SETTINGS } from "../../hub/persistence";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
const native = vi.mocked(invoke);
const transport = () => createTauriAisTransport("c3-turn");
const respond = { action: "RESPOND", answer: "Fixture result with unresolved evidence", sourceIds: [], currentCheckSourceIds: [], complete: false };
function model(action: "SEARCH" | "READ"): ModelAdapter {
  let calls = 0;
  const complete = async () => ({ text: JSON.stringify(calls++ ? { evaluations: [], nextStep: respond } : {
    tasks: [{ id: "T1", objective: "Fixture objective", constraints: [], dependencies: [], specialistContributions: [], specialistDecisionBasis: "Baseline is sufficient.", evidenceNeeds: [{ id: "E1", question: "Fixture question", constraints: [] }] }], evaluations: [],
    nextStep: { action, taskId: "T1", evidenceNeedId: "E1", reason: "Resolve fixture gap", ...(action === "SEARCH" ? { query: "fixture query" } : { url: "https://example.com/" }) },
  }), model: "fixture" });
  return { profile: DEFAULT_APP_SETTINGS.profiles[0], complete, stream: complete, testConnection: async () => ({ ok: true, detail: "fixture" }) };
}
const page = { finalUrl: "https://example.com/", status: 200, contentType: "text/html", body: "<main><p>CURRENT_HTTP_CONTENT</p></main>", truncated: false };
beforeEach(() => { native.mockReset(); });

describe("C3a current AIS transport and native bridge", () => {
  it("exposes only the current SEARCH/READ surface and preserves credential binding", async () => {
    native.mockResolvedValue(true);
    expect(Object.keys(transport()).sort()).toEqual(["braveSearch", "fetchPage", "hasBraveKey"]);
    expect(await transport().hasBraveKey("custom:brave")).toBe(true);
    expect(native).toHaveBeenCalledWith("has_secret", { secretRef: "custom:brave" });
  });
  it("SEARCH uses Brave and preserves query/count/ref/turn binding and result parsing", async () => {
    native.mockResolvedValue({ status: 200, body: JSON.stringify({ web: { results: [
      { title: " Result ", url: "https://example.com/", description: " Snippet " }, { url: "file:///blocked" }, { title: "missing URL" },
    ] } }) });
    expect(await transport().braveSearch("fixture query", 5, "custom:brave")).toEqual([{ title: "Result", url: "https://example.com/", description: "Snippet" }]);
    expect(native).toHaveBeenCalledWith("brave_web_search", expect.objectContaining({ query: "fixture query", count: 5, secretRef: "custom:brave", requestId: expect.stringMatching(/^c3-turn:brave:/) }));
  });
  it("READ uses native HTTP fetch with its timeout and unmodified result", async () => {
    native.mockResolvedValue(page);
    expect(await transport().fetchPage("https://example.com/", 12)).toEqual(page);
    expect(native).toHaveBeenCalledWith("safe_fetch_web_page", expect.objectContaining({ url: "https://example.com/", timeoutSecs: 12, requestId: expect.stringMatching(/^c3-turn:fetch:/) }));
  });
  it("missing Brave key blocks SEARCH without dispatching it", async () => {
    native.mockResolvedValue(false);
    const result = await runCentralHubTurn({ userText: "Fixture", history: [], mainAdapter: model("SEARCH"), aisTransport: transport(), aisSettings: { braveSecretRef: "custom:brave" } });
    expect(native.mock.calls.map(([command]) => command)).toEqual(["has_secret"]);
    expect(result.trace.tasks[0].evidenceNeeds[0].status).toBe("blocked");
    expect(result.trace.informationAttempts!.find((a) => a.action === "SEARCH")).toMatchObject({ state: "failed", error: expect.stringContaining("Brave Search is not configured") });
    const html = renderToStaticMarkup(createElement(CurrentTraceView, { trace: result.trace }));
    expect(html).toContain("Brave Search is not configured; controlled SEARCH cannot be executed.");
    expect(html).not.toMatch(/[À-ỹ]/);
  });
  it("retries transient Brave HTTP failures twice and retains successful discovery", async () => {
    let searches = 0;
    native.mockImplementation(async (command) => {
      if (command === "has_secret") return true;
      if (command === "brave_web_search") return ++searches < 3 ? { status: 503, body: "temporary" } : { status: 200, body: JSON.stringify({ web: { results: [{ url: "https://example.com/", title: "Candidate" }] } }) };
      throw new Error(`Unexpected command: ${command}`);
    });
    const result = await runCentralHubTurn({ userText: "Fixture", history: [], mainAdapter: model("SEARCH"), aisTransport: transport() });
    expect(searches).toBe(3);
    expect(result.trace.informationAttempts!.filter((a) => a.action === "SEARCH").map((a) => a.state)).toEqual(["failed", "failed", "succeeded"]);
    expect(result.trace.ais.sources[0]).toMatchObject({ url: "https://example.com/", readLevel: "search_snippet_only" });
  });
  it("feeds successful HTTP READ content into the current evidence packet", async () => {
    native.mockResolvedValue(page);
    const result = await runCentralHubTurn({ userText: "Fixture", history: [], mainAdapter: model("READ"), aisTransport: transport() });
    expect(result.trace.ais.actualReads).toEqual([expect.objectContaining({ content: "CURRENT_HTTP_CONTENT", readLevel: "extracted_page" })]);
    expect(result.trace.tasks[0].evidenceNeeds[0].status).not.toBe("sufficient");
  });
  it.each([403, 404])("retains READ HTTP %s failure without inventing a source read", async (status) => {
    native.mockResolvedValue({ ...page, status });
    const result = await runCentralHubTurn({ userText: "Fixture", history: [], mainAdapter: model("READ"), aisTransport: transport() });
    // One credential check for tool availability, one fetch, no fetch retry.
    expect(native.mock.calls.filter(([command]) => command !== "has_secret")).toHaveLength(1);
    expect(result.trace.ais.actualReads).toEqual([]);
    expect(result.trace.informationAttempts!.find((a) => a.action === "READ")).toMatchObject({ state: "failed", error: expect.stringContaining(`HTTP ${status}`) });
    const html = renderToStaticMarkup(createElement(CurrentTraceView, { trace: result.trace }));
    expect(html).toContain(`HTTP ${status}`);
    expect(html).not.toMatch(/[À-ỹ]/);
  });
  it("keeps native READ timeout classified as execution_unknown", async () => {
    native.mockRejectedValue(new Error("timeout while reading"));
    const error = await transport().fetchPage("https://example.com/", 12).catch((error: unknown) => error);
    expect(classifyExecutionError(error)).toBe("execution_unknown");
  });
  it.each(["SEARCH", "READ"])("cancels %s before native dispatch", async (action) => {
    const controller = new AbortController(); controller.abort();
    const request = action === "SEARCH" ? transport().braveSearch("fixture", 5, "ais:brave", controller.signal) : transport().fetchPage("https://example.com/", 12, controller.signal);
    await expect(request).rejects.toMatchObject({ executionState: "not_executed" });
    expect(native).not.toHaveBeenCalled();
  });
  it.each(["SEARCH", "READ"])("cancels dispatched %s and rejects its late native result", async (action) => {
    let release!: (value: unknown) => void;
    native.mockImplementation((command) => command === "cancel_request" ? Promise.resolve(true) : new Promise((resolve) => { release = resolve; }));
    const controller = new AbortController();
    const request = action === "SEARCH" ? transport().braveSearch("fixture", 5, "ais:brave", controller.signal) : transport().fetchPage("https://example.com/", 12, controller.signal);
    const rejected = expect(request).rejects.toBeInstanceOf(UserCancelledError);
    controller.abort(); release(action === "SEARCH" ? { status: 200, body: "{}" } : page);
    await rejected;
    expect(native).toHaveBeenCalledWith("cancel_request", { requestId: expect.stringMatching(/^c3-turn:/) });
  });
  it.each(["Brave secretRef is not bound", "SSRF blocked"])("preserves native security errors (%s)", async (message) => {
    native.mockRejectedValue(new Error(message));
    await expect(transport().braveSearch("fixture", 5, "custom:brave")).rejects.toThrow(message);
    await expect(transport().fetchPage("https://example.com/", 12)).rejects.toThrow(message);
  });
  it("keeps explicit clear-cache native command and propagates deletion failures", async () => {
    native.mockResolvedValue(undefined);
    await clearAisCache(); expect(native).toHaveBeenCalledWith("clear_ais_cache");
    native.mockRejectedValue(new Error("cache deletion denied"));
    await expect(clearAisCache()).rejects.toThrow("cache deletion denied");
  });

  it.each([
    { ct: "text/html", accept: true, isHtml: true },
    { ct: "application/xhtml+xml", accept: true, isHtml: true },
    { ct: "text/plain", accept: true, isHtml: false },
    { ct: "text/markdown", accept: true, isHtml: false },
    { ct: "text/csv", accept: true, isHtml: false },
    { ct: "application/json", accept: true, isHtml: false },
    { ct: "application/xml", accept: true, isHtml: false },
    { ct: "text/xml", accept: true, isHtml: false },
    { ct: "text/html; charset=utf-8", accept: true, isHtml: true },
    { ct: "application/json; charset=UTF-8", accept: true, isHtml: false },
    { ct: "TEXT/HTML; CHARSET=UTF-8", accept: true, isHtml: true },
    { ct: "Text/Markdown", accept: true, isHtml: false },
    { ct: "image/png", accept: false, isHtml: false },
    { ct: "application/pdf", accept: false, isHtml: false },
    { ct: "text/javascript", accept: false, isHtml: false },
    { ct: "text/css", accept: false, isHtml: false },
    { ct: "image/png; note=text/html", accept: false, isHtml: false },
    { ct: "", accept: false, isHtml: false },
    { ct: "   ", accept: false, isHtml: false },
  ])("M1: enforces aligned READ Content-Type contract for '$ct'", async ({ ct, accept, isHtml }) => {
    native.mockResolvedValue({
      finalUrl: "https://example.com/",
      status: 200,
      contentType: ct,
      body: isHtml ? "<main><p>PARSED_M1_BODY</p></main>" : "PARSED_M1_BODY",
      truncated: false,
    });
    const result = await runCentralHubTurn({
      userText: "Fixture",
      history: [],
      mainAdapter: model("READ"),
      aisTransport: transport(),
    });
    const readAttempt = result.trace.informationAttempts!.find((a) => a.action === "READ")!;
    if (accept) {
      expect(readAttempt.state).toBe("succeeded");
      expect(result.trace.ais.actualReads).toEqual([
        expect.objectContaining({ content: "PARSED_M1_BODY", readLevel: "extracted_page" }),
      ]);
    } else {
      expect(readAttempt.state).toBe("failed");
      expect(readAttempt.error).toContain("READ unavailable");
      expect(result.trace.ais.actualReads).toEqual([]);
    }
  });
});
