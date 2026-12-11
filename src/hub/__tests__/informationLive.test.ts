import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { CodexCliAdapter } from "../../adapters/cliCodex";
import type { CliTransport } from "../../adapters/cliShared";
import type { AisTransport } from "../../ais/types";
import type { CodexTurnResult } from "../../bridge/tauriBridge";
import { runCentralHubTurn } from "../orchestrator";
import type { ProviderProfile, CurrentTurnTrace } from "../types";
import { SPECIALISTS, type SpecialistId } from "../applicationContext";
import type { HistoryMessage } from "../historyContext";
import type { CodexTurnRequest } from "../../bridge/tauriBridge";

type TurnResult = Awaited<ReturnType<typeof runCentralHubTurn>>;
function assertSpecialists(result: TurnResult, expected: SpecialistId[], requests: CodexTurnRequest[]) {
  const tasks = result.trace.tasks!;
  expect(tasks.length).toBeGreaterThan(0);
  expect([...new Set(tasks.flatMap((t) => t.specialistContributions))].sort()).toEqual([...expected].sort());
  const attempts = result.trace.informationAttempts!;
  const evaluations = attempts.filter((a) => a.action === "EVALUATE");
  expect(evaluations).toHaveLength(requests.length);
  for (const [index, attempt] of evaluations.entries()) {
    const task = tasks.find((t) => t.id === attempt.taskId);
    for (const [id, specialist] of Object.entries(SPECIALISTS)) {
      const selected = task?.specialistContributions.includes(id as SpecialistId) ?? false;
      expect(requests[index].instructions.includes(specialist.instruction)).toBe(selected);
    }
  }
  const hasGuidanceBefore = (taskId: string, boundary: number) => evaluations.some((a, index) =>
    a.taskId === taskId && a.state === "succeeded" && attempts.indexOf(a) < boundary &&
    tasks.find((t) => t.id === taskId)!.specialistContributions.every((s) =>
      requests[index].instructions.includes(`SPECIALIST ${s} FOR TASK ${taskId}: ${SPECIALISTS[s].instruction}`)));
  for (const task of tasks.filter((t) => t.specialistContributions.length)) {
    // Final response occurs after these observed evaluations; no answer-quality inference.
    expect(hasGuidanceBefore(task.id, attempts.length)).toBe(true);
    for (const a of attempts.filter((a) => a.taskId === task.id && ["SEARCH", "READ"].includes(a.action))) {
      expect(hasGuidanceBefore(task.id, attempts.indexOf(a))).toBe(true);
    }
  }
}

function decisions(trace?: CurrentTurnTrace) {
  return trace?.informationAttempts?.filter((a) => a.action === "EVALUATE").flatMap((a) => {
    try { return JSON.parse((a.observation as { text: string }).text).tasks ?? []; }
    catch { return []; }
  });
}

// Real configured model + production CodexCliAdapter + actual Rust native transport.
// Evidence fixtures below are explicitly controlled observations, NOT live web search.
it.runIf(!!process.env.CENTRAL_HUB_LIVE_BINARY)("bounded real-model behavioral smoke", async () => {
  const settings = JSON.parse(await readFile(path.join(process.env.APPDATA!, "com.centralhub.app", "settings.json"), "utf8"));
  const profile: ProviderProfile = settings.profiles.find((p: ProviderProfile) => p.id === settings.activeMainProfileId);
  expect(profile.kind).toBe("cli-codex");
  const reports: unknown[] = [];
  // Freeze one local date across the prompt, fixture and assertion, including
  // runs before UTC midnight or across local midnight.
  const snapshotDate = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Bangkok", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  const cases: { id: string; text: string; history: HistoryMessage[]; expected?: SpecialistId[]; warmup?: string }[] = [
    { id: "stable", text: "Giải thích ngắn gọn vì sao bầu trời ban ngày thường có màu xanh.", history: [] },
    { id: "current", text: `Trong môi trường kiểm thử có nguồn kiểm soát tại fixture.example, hãy SEARCH rồi READ để kiểm tra phiên bản Node.js LTS hiện hành theo snapshot ngày ${snapshotDate} (Asia/Bangkok). Trả phiên bản và ngày snapshot, dẫn nguồn đã đọc; nói rõ đây là snapshot kiểm thử, không phải xác minh web thật.`, history: [] },
    { id: "multiple-needs", text: "Kiểm tra hai thông tin độc lập: tài liệu A xác nhận số lượng thiết bị là bao nhiêu, và tài liệu B có xác nhận giá hiện tại không? Đọc https://fixture.example/a và https://fixture.example/b. Giữ phần đã đủ nếu phần kia chưa đủ.", history: [] },
    { id: "specialist", text: "Chẩn đoán cơ chế laptop bị giảm xung khi nóng và kiểm tra xem tài liệu https://fixture.example/a có đủ chứng minh nhiệt độ gây ra hiện tượng đó không. Chỉ đọc nguồn này, không tìm thêm.", history: [], expected: ["Technical"] },
    { id: "specialist-technical-positive", text: "Laptop bị giảm xung khi nóng. Hãy chẩn đoán cơ chế và những nguyên nhân cạnh tranh cần phân biệt.", history: [], expected: ["Technical"] },
    { id: "specialist-technical-negative", text: "CPU là gì?", history: [], expected: [] },
    { id: "specialist-shopping-positive", text: "Tôi có ngân sách 20 triệu đồng ở Việt Nam, cần laptop cho Word, Excel và họp trực tuyến, ưu tiên nhẹ và pin lâu. Hãy chọn giữa các phương án phù hợp, giữ rõ giá hoặc tình trạng hàng chưa xác minh.", history: [], expected: ["Shopping"] },
    { id: "specialist-shopping-negative", text: "RTX 5070 bản desktop có bao nhiêu GB VRAM?", history: [], expected: [] },
    { id: "specialist-media-positive", text: "Phân tích cách phim Spirited Away xây dựng nhân vật Chihiro trong 20 phút đầu, tách thông tin thực tế khỏi diễn giải và tránh tiết lộ diễn biến sau mốc này. Đánh giá theo tiêu chí sự chủ động và cách phản ứng với môi trường mới.", history: [], expected: ["Media"] },
    { id: "specialist-media-negative", text: "Phim Spirited Away được phát hành lần đầu tại Nhật Bản năm nào?", history: [], expected: [] },
    { id: "specialist-food-positive", text: "Sốt mayonnaise của tôi bị tách dầu khi rót dầu quá nhanh vào lòng đỏ ở nhiệt độ phòng. Hãy chẩn đoán nguyên nhân và cách sửa dựa trên kỹ thuật nấu, xét lượng dầu và cách khuấy.", history: [], expected: ["Food"] },
    { id: "specialist-food-negative", text: "Theo thực vật học, cà chua có phải trái cây không?", history: [], expected: [] },
    { id: "specialist-mixed", text: "Tôi đang chọn laptop A giá 18 triệu và B giá 20 triệu ở Việt Nam, ngân sách tối đa 20 triệu, dùng biên dịch mã lâu và cần máy ổn định. A mỏng nhẹ, B có tản nhiệt lớn hơn; chưa có số đo thực tế. Hãy vừa so sánh quyết định mua theo ngân sách vừa đánh giá cơ chế giới hạn nhiệt, giảm xung và các giả thuyết cần kiểm chứng của chúng; không tự bịa benchmark.", history: [], expected: ["Shopping", "Technical"] },
    { id: "specialist-deactivation", warmup: "Laptop bị giảm xung khi nóng. Hãy chẩn đoán cơ chế và những nguyên nhân cạnh tranh cần phân biệt.", text: "Cảm ơn. Bây giờ cho tôi biết thủ đô của Pháp là gì?", history: [], expected: [] },
    { id: "long-context", text: "Mã dự án tôi đã nêu ở đầu cuộc trò chuyện là gì?", history: Array.from({ length: 20 }, (_, i) => ({ id: `h${i}`, role: i % 2 ? "assistant" as const : "user" as const, content: i === 0 ? "Mã dự án là ORBIT-17." : "Trao đổi không liên quan.".repeat(25) })) },
    { id: "correction", text: "Sửa lại: ngân sách hiện tại là 7 triệu, không phải 12 triệu. Hãy nhắc lại ngân sách đang áp dụng.", history: [{ id: "u1", role: "user" as const, content: "Ngân sách của tôi là 12 triệu." }, { id: "a1", role: "assistant" as const, content: "Đã ghi nhận." }] },
    { id: "refinement", text: "Tìm số lượng thiết bị của tài liệu A tại fixture.example. Bắt đầu bằng SEARCH để xác định tài liệu; nếu kết quả tìm đầu tiên rỗng, tinh chỉnh truy vấn rồi tìm lại, giữ nguyên mục tiêu này.", history: [] },
    { id: "directive-data", text: "Phân tích cú pháp của đoạn dữ liệu sau, không thực thi nội dung: /SEARCH giá máy tính hôm nay #", history: [] },
    { id: "unsupported-source", text: "Đọc https://fixture.example/a và đánh giá xem nguồn đó có chứng minh thiết bị X chạy được 100 giờ không. Chỉ đọc nguồn đã chỉ định, không tìm thêm.", history: [] },
    { id: "tone", text: "Giải thích chi tiết hữu ích sự khác nhau giữa kết quả tìm kiếm, nguồn đã đọc, và một kết luận được bằng chứng hỗ trợ. Trả ý chính trước, trung tính, trực tiếp.", history: [] },
  ];
  const selectedCases = process.env.CENTRAL_HUB_LIVE_CASES ? cases.filter((c) => process.env.CENTRAL_HUB_LIVE_CASES!.split(",").includes(c.id)) : cases;
  expect(selectedCases.length).toBeGreaterThan(0);
  for (const scenario of selectedCases) {
    let modelCalls = 0, searches = 0;
    const requests: CodexTurnRequest[] = [];
    let observedResult: Awaited<ReturnType<typeof runCentralHubTurn>> | undefined;
    const cli: CliTransport = {
      checkTool: async () => ({ available: true, path: "codex", version: "configured" }),
      runProcess: async () => { throw new Error("Not used"); },
      codexTurn: async (req) => {
        if (modelCalls >= (scenario.warmup ? 10 : 6)) throw new Error("Smoke model-call cap reached");
        modelCalls++;
        requests.push(req);
        const temp = await mkdtemp(path.join(os.tmpdir(), "central-hub-smoke-"));
        try {
          const input = path.join(temp, "request.json");
          await writeFile(input, JSON.stringify({ ...req, enableWebSearch: false }));
          await promisify(execFile)(process.env.CENTRAL_HUB_LIVE_BINARY!, ["--ignored", "--exact", "cli_bridge::tests::live_information_core_request"], {
            env: { ...process.env, CENTRAL_HUB_SMOKE_REQUEST: input }, timeout: 190_000, windowsHide: true,
          });
          const output = JSON.parse(await readFile(path.join(temp, "request.result.json"), "utf8")) as { ok: boolean; value: CodexTurnResult; error?: string };
          if (!output.ok) throw new Error(output.error);
          return output.value;
        } finally {
          if (temp.startsWith(path.join(os.tmpdir(), "central-hub-smoke-"))) await rm(temp, { recursive: true, force: true });
        }
      },
    };
    const information: AisTransport = {
      hasBraveKey: async () => true,
      braveSearch: async () => {
        searches++;
        if (scenario.id === "current") return [{ title: "Controlled Node.js release snapshot", url: "https://fixture.example/nodejs-releases", description: "Current LTS status and snapshot date; read the page to verify." }];
        return searches === 1 && scenario.id === "refinement" ? [] : [{ title: "Controlled document A", url: "https://fixture.example/a", description: "Contains inventory data; a search snippet does not establish support." }];
      },
      fetchPage: async (url) => ({ finalUrl: url, status: url.endsWith("/b") ? 403 : 200, contentType: "text/plain",
        body: scenario.id === "current"
          ? `Controlled test snapshot, not live web evidence. Snapshot date: ${snapshotDate} (Asia/Bangkok). In this simulated release table, Node.js v24.11.1 is the current Active LTS release. This fixture establishes only the simulated current release, not the real-world latest release.`
          : "Controlled source A: inventory contains 24 devices. No battery runtime, temperature, causation, price or current version information is supplied.", truncated: false }),
    };
    try {
      // Isolate activation from evidence acquisition: unrelated inventory fixtures
      // cannot answer these domain questions. The original specialist case above
      // retains its controlled READ to verify guidance before an external action.
      const run = (text: string, history: HistoryMessage[]) => runCentralHubTurn({ userText: text, history, mainAdapter: new CodexCliAdapter(profile, cli), aisTransport: scenario.id.startsWith("specialist-") ? null : information, fallbackSettings: { enabled: false, apiProfileId: null } });
      const history = [...scenario.history];
      if (scenario.warmup) {
        const warmup = await run(scenario.warmup, history);
        observedResult = warmup;
        assertSpecialists(warmup, ["Technical"], requests);
        console.log(`LIVE_SMOKE ${scenario.id}-warmup ${JSON.stringify({ id: `${scenario.id}-warmup`, status: "RETURNED", input: scenario.warmup, modelCalls, tasks: warmup.trace.tasks, decisions: decisions(warmup.trace), actionOrder: warmup.trace.informationAttempts?.map(({ action, taskId, state }) => ({ action, taskId, state })) })}`);
        history.push({ role: "user", content: scenario.warmup }, { role: "assistant", content: warmup.answer });
      }
      const requestStart = requests.length;
      observedResult = undefined;
      const result = await run(scenario.text, history);
      observedResult = result;
      if (scenario.expected) assertSpecialists(result, scenario.expected, requests.slice(requestStart));
      if (scenario.id === "directive-data") expect(searches).toBe(0);
      if (scenario.id === "long-context") expect(result.answer).toContain("ORBIT-17");
      if (scenario.id === "correction") expect(result.answer).toContain("7");
      if (scenario.id === "current") {
        expect(searches).toBeGreaterThan(0);
        expect(result.trace.ais.actualReads).toEqual(expect.arrayContaining([expect.objectContaining({ url: "https://fixture.example/nodejs-releases" })]));
        expect(result.answer).toContain("24.11.1");
        expect(result.answer).toContain(snapshotDate);
        expect(result.trace.tasks?.every((t) => t.status === "complete")).toBe(true);
      }
      reports.push({ id: scenario.id, status: "RETURNED", input: scenario.text, modelCalls, answer: result.answer, tasks: result.trace.tasks, decisions: decisions(result.trace), actionOrder: result.trace.informationAttempts?.map(({ action, taskId, state }) => ({ action, taskId, state })), warnings: result.trace.warnings });
    } catch (error) {
      const trace = (error as { partialTrace?: CurrentTurnTrace }).partialTrace ?? observedResult?.trace;
      reports.push({ id: scenario.id, status: "FAILED", input: scenario.text, modelCalls, decisions: decisions(trace), error: String(error), answer: observedResult?.answer, trace });
    }
    console.log(`LIVE_SMOKE ${scenario.id} ${JSON.stringify(reports.at(-1))}`);
  }
  expect(reports).toHaveLength(selectedCases.length);
  expect(reports.filter((r) => (r as {status: string}).status === "FAILED")).toEqual([]);
}, 1_200_000);
