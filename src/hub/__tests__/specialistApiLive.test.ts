import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { OpenAICompatibleAdapter, type HttpTransport } from "../../adapters/openaiCompat";
import { getExecutorCapabilities, type ModelAdapter, type ModelRequest, type ModelResponse } from "../../adapters/types";
import { APPLICATION_CONTEXT, SPECIALISTS } from "../applicationContext";
import { INITIAL_PROPOSAL_SCHEMA, PROTOCOL, parseProposal } from "../informationProtocol";
import { runCentralHubTurn } from "../orchestrator";
import { DEFAULT_APP_SETTINGS } from "../persistence";
import type { HistoryMessage } from "../historyContext";
import type { ProviderProfile } from "../types";

async function captureInitial(adapter: ModelAdapter, text: string, history: HistoryMessage[]) {
  const controller = new AbortController();
  let request: ModelRequest | undefined, response: ModelResponse | undefined, failure: string | undefined, calls = 0;
  const complete: ModelAdapter["complete"] = async (req) => {
    if (calls++) throw new Error("Second completion prohibited");
    request = req;
    try { response = await adapter.complete(req); return response; }
    catch (error) { failure = String(error); throw error; }
    finally { controller.abort(); } // Also prevents production retries/repair on failure.
  };
  const wrapped: ModelAdapter = { profile: adapter.profile, complete, stream: async (r) => complete(r), testConnection: adapter.testConnection.bind(adapter) };
  try { await runCentralHubTurn({ userText: text, history, mainAdapter: wrapped, signal: controller.signal, fallbackSettings: { enabled: false, apiProfileId: null } }); }
  catch (error) { if (!controller.signal.aborted) throw error; }
  expect(calls).toBe(1);
  expect(request!.messages).toEqual([...history.map(({ role, content }) => ({ role, content })), { role: "user", content: text }]);
  expect(request!.instructions.startsWith(`${APPLICATION_CONTEXT}\n\n${PROTOCOL}`)).toBe(true);
  expect(request!.instructions).toContain(JSON.stringify(Object.fromEntries(Object.entries(SPECIALISTS).map(([id, s]) => [id, s.applicability]))));
  for (const specialist of Object.values(SPECIALISTS)) expect(request!.instructions).not.toContain(specialist.instruction);
  expect(request!.jsonSchema).toEqual(getExecutorCapabilities(adapter.profile).supportsJsonSchema ? INITIAL_PROPOSAL_SCHEMA : undefined);
  return { request: request!, response, failure, calls };
}

it("captures exactly the production initial request and stops before specialist reevaluation", async () => {
  let calls = 0;
  const profile = DEFAULT_APP_SETTINGS.profiles[0];
  const response = { text: JSON.stringify({ tasks: [{ id: "T1", objective: "Diagnose", constraints: [], dependencies: [], specialistContributions: ["Technical"], specialistDecisionBasis: "Requires diagnosis.", evidenceNeeds: [] }], evaluations: [], nextStep: { action: "RESPOND", answer: "unused", sourceIds: [], currentCheckSourceIds: [], complete: true } }), model: profile.model };
  const complete = async () => { calls++; return response; };
  const adapter: ModelAdapter = { profile, complete, stream: async () => complete(), testConnection: async () => ({ ok: true, detail: "fixture" }) };
  const captured = await captureInitial(adapter, "Diagnose a failure", [{ role: "user", content: "Earlier context" }]);
  expect(calls).toBe(1);
  expect(captured.response).toBe(response);
  expect(parseProposal(captured.response!.text, true).tasks![0].specialistContributions).toEqual(["Technical"]);
});

it.runIf(!!process.env.CENTRAL_HUB_API_BINARY)("three unprompted initial API resolutions", async () => {
  const settings = JSON.parse(await readFile(path.join(process.env.APPDATA!, "com.centralhub.app", "settings.json"), "utf8"));
  const profile: ProviderProfile = settings.profiles.find((p: ProviderProfile) => p.id === process.env.CENTRAL_HUB_API_PROFILE);
  expect(profile.kind).toBe("openai-compatible");
  const scenarios: { id: string; text: string; history: HistoryMessage[] }[] = [
    { id: "A", text: "Tôi đang chuẩn bị một buổi tối xem phim ở nhà và muốn giải quyết mấy việc cùng lúc. Tôi có khoảng 25 triệu để cân nhắc đổi laptop vì máy hiện tại thường tụt xung sau một lúc chạy nặng; tôi muốn biết nên kiểm tra nguyên nhân nào trước và khi so hai máy thay thế thì yếu tố nhiệt, hiệu năng thực tế và mức giá có làm lựa chọn thay đổi không. Đồng thời tôi muốn chọn giữa hai bộ phim cho nhóm bạn mà không tiết lộ tình tiết quan trọng, chủ yếu dựa trên nhịp phim, cách xây dựng nhân vật và mức dễ xem với người không quen thể loại. Tôi cũng đang làm sốt kem cho đồ ăn tối nhưng nó hay bị tách và có một người không dung nạp lactose, nên cần biết nguyên nhân có thể nằm ở nguyên liệu hay cách làm và nên điều chỉnh ra sao.", history: [] },
    { id: "B", text: "Trả lời ngắn bốn thông tin sau: CPU là viết tắt của gì; RTX 5070 có bao nhiêu VRAM; bộ phim Dune: Part Two phát hành năm nào; và cà chua về mặt thực vật học có phải là trái cây không.", history: [] },
    { id: "C", text: "Một năm nhuận có bao nhiêu ngày?", history: [{ role: "user", content: "Laptop của tôi bị tụt xung sau khoảng 15 phút render. Tôi muốn phân biệt giới hạn nhiệt, giới hạn điện và lỗi cấu hình trước khi thay linh kiện." }, { role: "assistant", content: "Đã hiểu yêu cầu chẩn đoán và các giả thuyết cần phân biệt." }] },
  ];
  const reports: Record<string, unknown>[] = [];
  let apiCalls = 0;
  const transport: HttpTransport = {
    stream: async () => { throw new Error("Streaming not used"); },
    json: async (payload) => {
      if (apiCalls >= 3) throw new Error("API call budget exhausted");
      apiCalls++;
      const temp = await mkdtemp(path.join(os.tmpdir(), "central-hub-api-initial-"));
      try {
        const input = path.join(temp, "request.json");
        await writeFile(input, JSON.stringify(payload));
        await promisify(execFile)(process.env.CENTRAL_HUB_API_BINARY!, ["--ignored", "--exact", "http_net::tests::live_initial_resolution_api_request"], { env: { ...process.env, CENTRAL_HUB_API_REQUEST: input }, timeout: 130_000, windowsHide: true });
        const output = JSON.parse(await readFile(path.join(temp, "request.result.json"), "utf8"));
        if (!output.ok) throw new Error(output.error);
        return output.value;
      } finally { await rm(temp, { recursive: true, force: true }); }
    },
  };
  for (const scenario of scenarios) {
    const before = apiCalls;
    let report: Record<string, unknown> = { id: scenario.id };
    try {
      // Only production context contains routing metadata; these messages are verbatim.
      expect(JSON.stringify([scenario.text, scenario.history])).not.toMatch(/Shopping|Technical|Media|Food|specialist|module|package|leaf|router|positive|negative|mixed/i);
      const captured = await captureInitial(new OpenAICompatibleAdapter(profile, transport), scenario.text, scenario.history);
      report = { ...report, request: { instructions: captured.request.instructions, messages: captured.request.messages, jsonSchema: captured.request.jsonSchema }, raw: captured.response?.text, usage: captured.response?.usage };
      if (!captured.response) throw new Error(`Technical/API failure: ${captured.failure ?? "no completion returned"}`);
      const proposal = parseProposal(captured.response.text, true);
      const raw = JSON.parse(captured.response.text);
      report.tasks = raw.tasks;
      // Expected selection is constructed only after the response is received and parsed.
      const expected = scenario.id === "A" ? ["Shopping", "Technical", "Media", "Food"] : [];
      expect([...new Set(proposal.tasks!.flatMap((t) => t.specialistContributions))].sort()).toEqual(expected.sort());
      report.status = "PASS";
    } catch (error) { report.status = "FAIL"; report.error = String(error); }
    report.apiCalls = apiCalls - before;
    reports.push(report);
    await writeFile(process.env.CENTRAL_HUB_API_REPORT!, JSON.stringify({ profile: { id: profile.id, kind: profile.kind, model: profile.model, apiMode: profile.apiMode }, contextSha256: createHash("sha256").update(APPLICATION_CONTEXT).digest("hex"), protocolSha256: createHash("sha256").update(PROTOCOL).digest("hex"), apiCalls, reports }, null, 2));
  }
  expect(apiCalls).toBe(3);
  expect(reports.filter((r) => r.status === "FAIL")).toEqual([]);
}, 420_000);
