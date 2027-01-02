import { estimateModelStep, modelCostUsd, SERVICE_PRICES } from "../core/pricing";
import type { Transform } from "../core/registry";
import type { Case, CostEstimate, EntityRef } from "../core/types";

const free = (basis: string): CostEstimate => ({ usd: 0, basis });
const unknownPrice = (basis: string, thirdParty?: string): CostEstimate => ({ usd: 0, basis, unknown: true, ...(thirdParty ? { thirdParty } : {}) });
const brave = (queries: number): CostEstimate => ({
  usd: SERVICE_PRICES.brave.usdPerCall * queries,
  basis: `${queries} Brave queries at $5 per 1,000`,
  thirdParty: "Brave Search API",
});
const plus = (a: CostEstimate, b: CostEstimate): CostEstimate => ({
  usd: a.usd + b.usd,
  basis: `${a.basis}; ${b.basis}`,
  ...(a.thirdParty || b.thirdParty ? { thirdParty: a.thirdParty ?? b.thirdParty } : {}),
});

/** Text the legacy pipeline is asked: the entity the step starts from, or the case objective. */
export function legacyQuestion(c: Case, inputs: EntityRef[]): string {
  const ref = inputs[0];
  if (ref?.kind === "claim") {
    const claim = c.claims.find((x) => x.id === ref.id);
    if (claim) return `Kiểm khẳng định sau và nêu nguồn đã đọc: ${claim.text}`;
  }
  if (ref?.kind === "candidate") {
    const k = c.candidates.find((x) => x.id === ref.id);
    if (k) return `${c.taskSpec.objective}\nỨng viên cần kiểm: ${k.name}`;
  }
  return c.taskSpec.objective;
}

/** Measured on the current pipeline: 6 reads of 15k characters, 67,416 input tokens, on gpt-6.1-terra. */
export const LEGACY_ASK_ESTIMATE: CostEstimate = {
  usd: 0.093,
  basis: "Measured: 6 page reads on gpt-6.1-terra, no cache. The real cost depends on the chosen profile.",
};

export const legacyAsk: Transform = {
  id: "legacy-ask",
  label: "Hỏi nhanh (pipeline cũ)",
  description: "Chạy pipeline Central Hub hiện tại. Câu trả lời được lưu thành ghi chú, không tính là bằng chứng đã kiểm.",
  appliesTo: ["case", "claim", "candidate"],
  niches: "all",
  milestone: "M1",
  estimate: () => LEGACY_ASK_ESTIMATE,
  async run(ctx) {
    if (!ctx.services.legacyAsk) throw new Error("The legacy pipeline is not available here: open the app with a model profile set up.");
    const question = legacyQuestion(ctx.case, ctx.inputs);
    const result = await ctx.services.legacyAsk(question, ctx.signal);
    const usage = result.usage;
    const usd = usage ? modelCostUsd(result.model, usage.inputTokens, usage.outputTokens, usage.cachedTokens ?? 0) : null;
    const now = ctx.services.now?.() ?? new Date().toISOString();
    return {
      add: { notes: [{ id: `note_${Date.parse(now).toString(36)}`, label: `Pipeline cũ · ${result.model} · chưa kiểm`, text: result.answer, createdAt: now }] },
      actualUsd: usd ?? 0,
      log: [
        `Model ${result.model}.`,
        usage ? `${usage.inputTokens} input, ${usage.outputTokens} output tokens.` : "The provider reported no token usage.",
        usd === null ? "No price on file for this model: cost recorded as $0, check the provider bill." : `Cost $${usd.toFixed(4)}.`,
      ],
    };
  },
};

const notYet = (t: Omit<Transform, "run">): Transform => t;

export const TRANSFORMS: Transform[] = [
  legacyAsk,
  notYet({ id: "read-page", label: "Đọc trọn trang, ghi % đã đọc", description: "Đọc trang một lần, lưu hash và mức đọc.", appliesTo: ["source", "claim", "candidate", "offer"], niches: "all", milestone: "M2", estimate: () => estimateModelStep("gpt-6.1-terra", 10_000, 600) }),
  notYet({ id: "verify-quote", label: "Kiểm đoạn trích có thật trong trang", description: "So đoạn trích với văn bản trang đã lưu. Chạy bằng mã.", appliesTo: ["claim", "candidate", "offer"], niches: "all", milestone: "M2", estimate: () => free("Runs in code, 0 tokens") }),
  notYet({ id: "brave-search", label: "Tìm qua Brave", description: "Bốn truy vấn, chỉ trả về ứng viên nguồn, chưa tính là đã đọc.", appliesTo: ["case", "claim", "candidate", "clue"], niches: "all", milestone: "M3", estimate: () => brave(4) }),
  notYet({ id: "find-counterevidence", label: "Tìm phản chứng", description: "Tìm nguồn nói ngược lại.", appliesTo: ["claim", "candidate"], niches: "all", milestone: "M3", estimate: () => plus(brave(2), estimateModelStep("gpt-6.1-terra", 12_000, 600)) }),
  notYet({ id: "find-independent-source", label: "Tìm nguồn độc lập", description: "Tìm nguồn khác gốc với nguồn đã có.", appliesTo: ["claim", "candidate", "offer"], niches: "all", milestone: "M3", estimate: () => plus(brave(2), estimateModelStep("gpt-6.1-terra", 12_000, 600)) }),
  notYet({ id: "clarify-request", label: "Làm rõ yêu cầu (AT)", description: "Lập TaskSpec từ yêu cầu của bạn để bạn duyệt.", appliesTo: ["case"], niches: "all", milestone: "M4", estimate: () => estimateModelStep("gpt-6-luna", 3_000, 800) }),
  notYet({ id: "check-hard-conditions", label: "Kiểm điều kiện HARD", description: "Loại mục vi phạm điều kiện HARD, ghi lý do.", appliesTo: ["offer", "case"], niches: ["shopping", "food"], milestone: "M4", estimate: () => free("Runs in code, 0 tokens") }),
  notYet({ id: "cover-channels", label: "Phủ thêm kênh bán", description: "Tìm cùng sản phẩm ở các kênh chưa phủ.", appliesTo: ["offer", "case"], niches: ["shopping"], milestone: "M4", estimate: () => plus(brave(4), estimateModelStep("gpt-6.1-terra", 20_000, 800)) }),
  notYet({ id: "tmdb-lookup", label: "Tra TMDB", description: "Sinh ứng viên phim và kiểm thuộc tính. Miễn phí phi thương mại, phải ghi nguồn.", appliesTo: ["case", "clue", "candidate"], niches: ["movie"], milestone: "M5", estimate: () => free("TMDB API, no charge for non-commercial use, 0 tokens") }),
  notYet({ id: "wikidata-query", label: "Truy vấn Wikidata", description: "Tìm theo thể loại, đài phát, năm.", appliesTo: ["case", "clue", "candidate"], niches: ["movie", "music"], milestone: "M5", estimate: () => free("Wikidata SPARQL, 0 tokens") }),
  notYet({ id: "wayback-schedule", label: "Tìm lịch phát cũ (Wayback)", description: "Đọc lịch phát đã lưu trữ để kiểm bối cảnh xem.", appliesTo: ["clue", "candidate"], niches: ["movie"], milestone: "M5", estimate: () => estimateModelStep("gpt-6.1-terra", 15_000, 600) }),
  notYet({ id: "musicbrainz-lookup", label: "Tra MusicBrainz", description: "Tra bài hát, bản thu, phiên bản.", appliesTo: ["case", "clue", "candidate"], niches: ["music"], milestone: "M5", estimate: () => free("MusicBrainz API, 0 tokens") }),
  notYet({ id: "narrowing-question", label: "Đặt câu hỏi thu hẹp", description: "Câu hỏi chia được ít nhất 2 ứng viên và không nêu tên ứng viên nào.", appliesTo: ["case"], niches: ["movie", "music"], milestone: "M5", estimate: () => estimateModelStep("gpt-6-luna", 4_000, 400) }),
  notYet({ id: "reverse-image", label: "Tìm ngược bằng ảnh", description: "Tìm kết quả khớp hình. Dịch vụ trả phí, có bước xác nhận riêng.", appliesTo: ["case", "clue", "candidate"], niches: ["shopping", "food", "movie"], milestone: "M6", estimate: () => unknownPrice("SerpApi Google Lens, price not measured", "SerpApi") }),
  notYet({ id: "generate-image", label: "Tạo ảnh từ mô tả", description: "Dựng lại hình bạn nhớ để so, rồi phân tích ngược.", appliesTo: ["case", "clue"], niches: ["shopping", "food", "movie"], milestone: "M6", estimate: () => unknownPrice("gpt-image-2.6-flare, tokens per image not measured") }),
  notYet({ id: "acoustid-fingerprint", label: "Dấu vân tay âm thanh (AcoustID)", description: "Tính Chromaprint trên máy, tra AcoustID ra bản thu MusicBrainz.", appliesTo: ["clue", "case"], niches: ["music"], milestone: "M7", estimate: () => free("AcoustID, no charge for non-commercial use, 0 tokens") }),
  notYet({ id: "humming-search", label: "Tìm theo ngân nga", description: "Dịch vụ trả phí, có bước xác nhận riêng.", appliesTo: ["clue", "case"], niches: ["music"], milestone: "M7", estimate: () => unknownPrice("ACRCloud humming, price on request", "ACRCloud") }),
  notYet({ id: "beat-tempo", label: "Đo beat và tempo", description: "Module Rust chạy trên máy.", appliesTo: ["clue"], niches: ["music"], milestone: "M7", estimate: () => free("Runs locally, 0 tokens") }),
  notYet({ id: "transcribe-lyrics", label: "Chép lời từ đoạn thu", description: "gpt-live-transcribe, $0.017 mỗi phút.", appliesTo: ["clue"], niches: ["music"], milestone: "M7", estimate: () => ({ usd: 0.017, basis: "gpt-live-transcribe, 1 minute at $0.017" }) }),
];
