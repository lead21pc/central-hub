import type { Case, ReadRecord, Source, Step, TaskSpec } from "../core/types";
import { TRANSFORMS } from "../transforms/catalog";

/**
 * Sample cases for the workbench. Quotes in VERIFY and MOVIE come from pages read by hand on
 * 2027-01-02; the Shopping and Food rows are placeholders that show the structure only.
 */

const T0 = "2027-01-02T00:00:00.000Z";

function base(id: string, title: string, spec: TaskSpec): Case {
  return {
    id, title, niche: spec.niche, taskSpec: spec, createdAt: T0, updatedAt: T0, sample: true, turn: 1,
    clues: [], candidates: [], sources: [], reads: [], quotes: [], claims: [], offers: [], matches: [], questions: [], steps: [], notes: [],
  };
}

function src(id: string, url: string, title: string, publisher: string, originGroup: string, authority: Source["authority"]): Source {
  return { id, url, title, publisher, originGroup, authority };
}

function manualRead(id: string, sourceId: string, note?: string): ReadRecord {
  return { id, sourceId, level: "unmeasured", coveragePct: 0, pageHash: "", readAt: T0, how: "manual", ...(note ? { note } : {}) };
}

/** A step from the catalog, in the state it would have in a fresh case. */
function planned(caseId: string, n: number, transformId: string, inputIds: string[]): Step {
  const t = TRANSFORMS.find((x) => x.id === transformId);
  if (!t) throw new Error(`Unknown transform ${transformId}`);
  const plugged = typeof t.run === "function";
  return {
    id: `${caseId}_s${n}`, transformId, label: t.label, inputIds, estimate: t.estimate({} as Case, []),
    status: plugged ? "proposed" : "not_plugged", log: plugged ? [] : [`Not plugged in yet: arrives in ${t.milestone}.`],
    createdAt: T0, turn: 1, ...(plugged ? {} : { pluggedIn: t.milestone }),
  };
}

function manualDone(caseId: string, n: number, label: string): Step {
  return {
    id: `${caseId}_s${n}`, transformId: "manual-run", label, inputIds: [], estimate: { usd: 0, basis: "Done by hand outside the app" },
    actualUsd: 0, status: "done", log: ["Done by hand outside the app on 2027-01-02. Not counted in the meter."], createdAt: T0, turn: 1,
  };
}

const BRAVE = "https://api-dashboard.search.brave.com/documentation/pricing";
const OAI = "https://developers.openai.com/api/docs/models";

function verifyCase(): Case {
  const c = base("sample-verify", "Kiểm giá và thông số API trong kế hoạch", {
    mode: "VERIFY", niche: "verify", depth: "THOROUGH", origin: "fixture", approved: true,
    objective: "Kiểm 4 khẳng định về giá và mức thinking của các API mà kế hoạch dùng.", conditions: [], priorityOrder: [],
  });
  c.sources = [
    src("v_src_brave", BRAVE, "Brave Search API pricing", "Brave", "brave.com", "primary"),
    src("v_src_oai", OAI, "OpenAI models", "OpenAI", "openai.com", "primary"),
    src("v_src_acr", "https://acrcloud.com/humming-recognition/", "ACRCloud humming recognition", "ACRCloud", "acrcloud.com", "primary"),
  ];
  c.reads = [manualRead("v_r1", "v_src_brave"), manualRead("v_r2", "v_src_oai"), manualRead("v_r3", "v_src_acr")];
  c.quotes = [
    { id: "v_q1", readRecordId: "v_r1", text: "$5.00 per 1,000 requests", verified: "unchecked" },
    { id: "v_q2", readRecordId: "v_r2", text: "none, low, medium, high, xhigh, max", verified: "unchecked" },
    { id: "v_q3", readRecordId: "v_r2", text: "low, medium, high, xhigh, max", verified: "unchecked" },
  ];
  c.claims = [
    { id: "v_c1", text: "Brave Search API tính $5 cho 1.000 request", verdict: "TRUE", quoteIds: ["v_q1"], note: "Giá của chính nhà cung cấp. Kèm $5 tín dụng miễn phí mỗi tháng." },
    { id: "v_c2", text: "gpt-6.1-terra có mức thinking none", verdict: "TRUE", quoteIds: ["v_q2"], note: "Mặc định là medium." },
    { id: "v_c3", text: "gpt-6.2-sol có mức thinking none", verdict: "FALSE", quoteIds: ["v_q3"], note: "Sol bắt đầu từ low." },
    { id: "v_c4", text: "ACRCloud nhận dạng ngân nga cho nhạc Việt", verdict: "INSUFFICIENT", quoteIds: [], readIds: ["v_r3"], note: "Trang chỉ liệt kê 6 ngôn ngữ, không có tiếng Việt. Không thấy không có nghĩa là không hỗ trợ." },
  ];
  c.steps = [manualDone(c.id, 1, "Đọc 3 trang giá và model, trích đoạn nguyên văn"), planned(c.id, 2, "verify-quote", ["claim:v_c1"]), planned(c.id, 3, "find-independent-source", ["claim:v_c4"])];
  return c;
}

function researchCase(): Case {
  const c = base("sample-research", "OSINT có giảm tải cho engine không", {
    mode: "RESEARCH", niche: "research", depth: "THOROUGH", origin: "fixture", approved: true,
    objective: "Các nguồn mở có cấu trúc có thay được việc model đọc trang ở từng ngách không?", conditions: [], priorityOrder: [],
  });
  c.sources = [
    src("r_src_tmdb", "https://developer.themoviedb.org/docs/faq", "TMDB developer FAQ", "TMDB", "themoviedb.org", "primary"),
    src("r_src_acoustid", "https://en.wikipedia.org/wiki/AcoustID", "AcoustID", "Wikipedia", "wikipedia.org", "community"),
  ];
  c.reads = [manualRead("r_r1", "r_src_tmdb"), manualRead("r_r2", "r_src_acoustid")];
  c.claims = [
    { id: "r_c1", text: "Phim: có API có cấu trúc miễn phí không?", verdict: "UNCHECKED", quoteIds: [], readIds: ["r_r1"], note: "TMDB miễn phí cho mục đích phi thương mại, phải ghi nguồn. Wikidata chưa đọc." },
    { id: "r_c2", text: "Nhạc: có nhận dạng bản thu miễn phí không?", verdict: "UNCHECKED", quoteIds: [], readIds: ["r_r2"], note: "AcoustID miễn phí phi thương mại, trả về ID bản thu MusicBrainz." },
    { id: "r_c3", text: "Food: có dữ liệu thành phần, dị ứng mở không?", verdict: "UNCHECKED", quoteIds: [], note: "Ứng viên để kiểm: Open Food Facts. Chưa đọc trang nào." },
    { id: "r_c4", text: "Shopping: có nguồn giá có cấu trúc không?", verdict: "UNCHECKED", quoteIds: [], note: "Có thể không có. Giá vẫn phải đọc từ trang người bán." },
  ];
  c.steps = [planned(c.id, 1, "brave-search", ["claim:r_c3"]), planned(c.id, 2, "legacy-ask", ["case:sample-research"])];
  return c;
}

function shoppingCase(): Case {
  const c = base("sample-shopping", "Nồi chiên không dầu 5 lít dưới 2 triệu", {
    mode: "RESEARCH", niche: "shopping", depth: "NORMAL", origin: "fixture", approved: true,
    objective: "Tìm nồi chiên không dầu từ 5 lít, giá dưới 2.000.000 đ, còn hàng.",
    conditions: [
      { id: "cap", text: "Từ 5 lít", strength: "HARD" },
      { id: "price", text: "Dưới 2 triệu", strength: "HARD" },
      { id: "stock", text: "Còn hàng", strength: "HARD" },
    ],
    priorityOrder: ["price", "cap", "stock"],
  });
  c.offers = [
    { id: "s_o1", title: "[Sản phẩm A]", seller: "[người bán]", conditions: { cap: { state: "met" }, price: { state: "met" }, stock: { state: "met", note: "Ví dụ cấu trúc: cả ba điều kiện có trích dẫn từ cùng một trang Offer." } } },
    { id: "s_o2", title: "[Sản phẩm B]", seller: "[người bán]", conditions: { cap: { state: "met" }, price: { state: "unknown", note: "Ví dụ: giá chỉ hiện khi đăng nhập, nên chưa tính là đạt." }, stock: { state: "met" } } },
    { id: "s_o3", title: "[Sản phẩm C]", seller: "[người bán]", conditions: { cap: { state: "not_met", note: "Ví dụ: trang ghi dung tích nhỏ hơn 5 lít, nên bị loại." }, price: { state: "met" }, stock: { state: "met" } } },
  ];
  c.steps = [planned(c.id, 1, "cover-channels", ["case:sample-shopping"]), planned(c.id, 2, "reverse-image", ["case:sample-shopping"])];
  return c;
}

function foodCase(): Case {
  const c = base("sample-food", "Chọn quán ăn tối cho người dị ứng tôm", {
    mode: "EXPLORE", niche: "food", depth: "NORMAL", origin: "fixture", approved: true,
    objective: "Tìm quán ăn tối gần nhà, có món an toàn cho người dị ứng tôm.",
    conditions: [{ id: "shrimp", text: "Không có tôm", strength: "HARD" }, { id: "open", text: "Mở tối nay", strength: "SOFT" }],
    priorityOrder: ["shrimp", "open"],
  });
  c.offers = [
    { id: "f_o1", title: "[Quán A] · [món]", seller: "[địa chỉ]", conditions: { shrimp: { state: "unknown", note: "Ví dụ: thực đơn không ghi thành phần, nên món chưa vào tập an toàn." }, open: { state: "met" } } },
    { id: "f_o2", title: "[Quán B] · [món]", seller: "[địa chỉ]", conditions: { shrimp: { state: "met" }, open: { state: "unknown", note: "Ví dụ: giờ mở cửa lấy từ trang cũ." } } },
  ];
  c.steps = [planned(c.id, 1, "check-hard-conditions", ["case:sample-food"])];
  return c;
}

const WIKI = "https://en.wikipedia.org/wiki/Ace_Lightning";
const WIKI_CHARS = "https://en.wikipedia.org/wiki/List_of_Ace_Lightning_characters";

function movieCase(): Case {
  const c = base("sample-movie", "Phim Disney Channel, nhân vật game dùng sấm sét", {
    mode: "IDENTIFY", niche: "movie", depth: "THOROUGH", origin: "fixture", approved: true,
    objective: "Nhận dạng phim từng xem trên Disney Channel khoảng 15–20 năm trước: nhân vật game ra đời thật giúp cậu bé, dùng sấm sét, có ông thầy giáo chuyên rình bắt.",
    conditions: [], priorityOrder: [],
  });
  c.clues = [
    { id: "C1", text: "Có nhân vật game đi ra giúp cậu bé", role: "content", certainty: "firm", modality: "text" },
    { id: "C2", text: "Nhân vật đó dùng sấm sét", role: "content", certainty: "firm", modality: "text" },
    { id: "C3", text: "Có ông thầy giáo chuyên rình bắt", role: "content", certainty: "fuzzy", modality: "text" },
    { id: "C4", text: "Từng chiếu trên Disney Channel", role: "context", certainty: "fuzzy", modality: "text" },
    { id: "C5", text: "Xem khoảng 15–20 năm trước", role: "context", certainty: "fuzzy", modality: "text" },
  ];
  c.candidates = [
    { id: "K1", name: "Ace Lightning", identityLevel: "series", summary: "Phim bộ CBBC, 2002–2005, 39 tập", origin: "SOURCE", status: "open" },
    { id: "K2", name: "Spy Kids 3-D: Game Over", identityLevel: "film", summary: "Theo trí nhớ model, chưa đọc nguồn", origin: "MODEL_RECALL", status: "open" },
  ];
  c.sources = [
    src("m_src_cinema", "https://cinema.com/film/8012/ace-lightning/", "Ace Lightning", "cinema.com", "cinema.com", "secondary"),
    src("m_src_chars", WIKI_CHARS, "List of Ace Lightning characters", "Wikipedia", "wikipedia.org", "community"),
    src("m_src_wiki", WIKI, "Ace Lightning", "Wikipedia", "wikipedia.org", "community"),
    src("m_src_dsea", "https://en.wikipedia.org/wiki/List_of_programmes_broadcast_by_Disney_Channel_(Southeast_Asia)", "Programmes broadcast by Disney Channel (Southeast Asia)", "Wikipedia", "wikipedia.org", "community"),
  ];
  c.reads = [
    manualRead("m_r1", "m_src_cinema"),
    manualRead("m_r2", "m_src_chars"),
    manualRead("m_r3", "m_src_wiki"),
    manualRead("m_r4", "m_src_dsea", "Đã đọc, không tìm thấy tên phim."),
  ];
  c.quotes = [
    { id: "m_q1", readRecordId: "m_r1", text: "this groundbreaking action/comedy follows the adventures of thirteen-year-old Mark Hollander", verified: "unchecked" },
    { id: "m_q2", readRecordId: "m_r2", text: "He is able to fly, has superhuman strength, and can project blasts of lightning from the wrist cannons he wears.", verified: "unchecked" },
    { id: "m_q3", readRecordId: "m_r3", text: "No. of episodes: 39", verified: "unchecked" },
  ];
  c.matches = [
    { candidateId: "K1", clueId: "C1", state: "match", quoteIds: ["m_q1"], note: "Phần sau của trang: Mark tìm ra màn ẩn trong game, sét đánh làm các nhân vật game ra đời thật." },
    { candidateId: "K1", clueId: "C2", state: "match", quoteIds: ["m_q2"], note: "Mô tả nhân vật Ace Lightning." },
    { candidateId: "K1", clueId: "C3", state: "unknown", quoteIds: [], note: "Có thầy Horace Cheseborough, “a grouchy man who has little faith in his students”. Không nguồn nào đã đọc nói ông rình bắt ai." },
    { candidateId: "K1", clueId: "C4", state: "context", quoteIds: [], note: "Nhà đài gốc là CBBC. Danh sách chương trình Disney Channel Đông Nam Á không có phim này." },
    { candidateId: "K1", clueId: "C5", state: "context", quoteIds: [], note: "Phim chiếu 2002–2005, tức 22–25 năm trước. Có thể bạn xem bản chiếu lại." },
    ...["C1", "C2", "C3"].map((clueId) => ({ candidateId: "K2", clueId, state: "unverified" as const, quoteIds: [], note: "Ứng viên MODEL_RECALL: chưa đọc trang nào về phim này." })),
  ];
  c.questions = [
    { id: "Q1", text: "Đó là phim dài một tập hay phim bộ nhiều tập?", why: "Chia 2 ứng viên thành 2 nhóm. Câu hỏi không nêu tên ứng viên nào.", options: [{ key: "film", label: "Phim dài", clueText: "Là phim dài một tập" }, { key: "series", label: "Phim bộ nhiều tập", clueText: "Là phim bộ nhiều tập" }, { key: "none", label: "Không nhớ" }] },
    { id: "Q2", text: "Nhân vật từ game trông như người thật đóng, hay là hình vẽ, hình 3D?", why: "Tách tiếp theo cách làm hình. Có lựa chọn không nhớ.", options: [{ key: "live", label: "Người thật đóng", clueText: "Nhân vật game do người thật đóng" }, { key: "cgi", label: "Hình vẽ, hình 3D", clueText: "Nhân vật game là hình vẽ hoặc 3D" }, { key: "none", label: "Không nhớ" }] },
  ];
  c.steps = [
    manualDone(c.id, 1, "Tìm 4 truy vấn, đọc 5 trang, trích đoạn nguyên văn"),
    planned(c.id, 2, "wayback-schedule", ["clue:C4"]),
    planned(c.id, 3, "tmdb-lookup", ["case:sample-movie"]),
    planned(c.id, 4, "generate-image", ["clue:C2"]),
  ];
  return c;
}

function musicCase(): Case {
  const c = base("sample-music", "Bài nhạc chỉ nhớ nhịp", {
    mode: "IDENTIFY", niche: "music", depth: "NORMAL", origin: "fixture", approved: true,
    objective: "Nhận dạng bài nhạc từ một đoạn nhịp và giai điệu nhớ mang máng.", conditions: [], priorityOrder: [],
  });
  c.clues = [
    { id: "C1", text: "[Mảnh nhớ mẫu: nhịp nhanh ở điệp khúc]", role: "content", certainty: "fuzzy", modality: "rhythm" },
    { id: "C2", text: "[Mảnh nhớ mẫu: nghe trên radio]", role: "context", certainty: "fuzzy", modality: "text" },
  ];
  c.steps = [planned(c.id, 1, "acoustid-fingerprint", ["clue:C1"]), planned(c.id, 2, "humming-search", ["clue:C1"])];
  return c;
}

export function sampleCases(): Case[] {
  return [verifyCase(), researchCase(), shoppingCase(), foodCase(), movieCase(), musicCase()];
}
