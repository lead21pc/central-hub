import { createContext, useContext } from "react";
import type { UiLanguage } from "../../hub/types";

/**
 * Workbench text in Vietnamese and English. Keys are the text as written in code, in either
 * language; anything not listed (case content, source text, your own words) is shown as stored.
 */
const PAIRS: Array<[vi: string, en: string]> = [
  // Shell
  ["Bàn làm việc", "Workbench"], ["Hỏi đáp (pipeline cũ)", "Chat (old pipeline)"],
  ["Hồ sơ mẫu · dữ liệu minh hoạ, không được lưu", "Sample case · illustrative data, not saved"],
  ["Độ sâu", "Depth"], ["Lượt mới", "New turn"], ["Lượt {0} · đã duyệt {1} / trần {2}", "Turn {0} · approved {1} / cap {2}"], ["Hồ sơ", "Cases"], ["Hồ sơ mới", "New case"], ["Ngách", "Niche"],
  ["Chưa có hồ sơ nào.", "No cases yet."], ["Chi tiết", "Details"], ["Bước có thể chạy từ đây", "Steps you can run from here"],
  ["giá chưa biết", "price unknown"], ["trả phí", "paid"], ["Chi phí lượt này", "Cost of this turn"],
  ["Hàng đợi bước", "Step queue"], ["Chưa có bước nào. Chọn một dòng rồi thêm bước từ ô Chi tiết.", "No steps yet. Pick a row, then add a step from Details."],
  ["Duyệt và chạy", "Approve and run"], ["Bỏ", "Skip"], ["lượt", "turn"], ["thật", "actual"], ["ước", "est."],
  ["Đã cắm", "Plugged in"], ["đã cắm", "plugged in"], ["Chỗ cắm", "Slots"],
  ["Tính năng này chưa có. Bấm vào sẽ không chạy gì.", "Not built yet. Clicking it runs nothing."],
  ["Gói", "Package"], ["TaskSpec mẫu", "Sample TaskSpec"], ["TaskSpec do AT lập", "TaskSpec drafted by AT"], ["TaskSpec bạn nhập", "TaskSpec you entered"],
  [", đã duyệt", ", approved"], [", chưa duyệt", ", not approved"],
  ["Chưa có mục tiêu. Gõ vào ô bên dưới.", "No objective yet. Type it in the box below."],
  ["Mảnh nhớ", "Remembered clues"], ["nội dung", "content"], ["bối cảnh gặp", "where you met it"], ["chắc", "sure"], ["mang máng", "vague"],
  ["Câu hỏi thu hẹp", "Narrowing questions"], ["Đã ghi thành mảnh nhớ mới. Đối chiếu tự động với ứng viên cắm ở", "Saved as a new clue. Automatic matching against candidates arrives in"],
  ["Ghi chú chưa kiểm", "Unchecked notes"],
  ["Câu trả lời của pipeline cũ nằm riêng ở đây. Nó không được tính là bằng chứng và không đổi phán quyết nào.", "Answers from the old pipeline are kept here. They do not count as evidence and change no verdict."],
  ["Thêm một mảnh nhớ, đúng lời bạn nhớ…", "Add a clue, in your own words…"], ["Thêm một điều kiện (mặc định SOFT)…", "Add a condition (SOFT by default)…"],
  ["Thêm một khẳng định hoặc câu hỏi con…", "Add a claim or a sub-question…"], ["Bạn cần kiểm hay tìm gì?", "What do you need to check or find?"],
  ["Nhập", "Input"], ["Thêm", "Add"], ["Ảnh", "Image"], ["Âm thanh", "Audio"], ["Gõ nhịp", "Tap rhythm"], ["Làm rõ yêu cầu", "Clarify request"],
  ["Thả ảnh: chưa có", "Drop an image: not yet"], ["Thu âm: chưa có", "Record audio: not yet"], ["Gõ nhịp: chưa có", "Tap a rhythm: not yet"], ["AT: chưa có", "AT: not yet"],
  ["Loại ứng viên này", "Reject this candidate"], ["Ứng viên bị loại vẫn giữ lại trong hồ sơ, kèm lý do.", "A rejected candidate stays in the case with its reason."],
  ["VERIFY · kiểm khẳng định", "VERIFY · check claims"], ["RESEARCH · nghiên cứu", "RESEARCH · research"], ["EXPLORE · khám phá", "EXPLORE · explore"], ["IDENTIFY · nhận dạng", "IDENTIFY · identify"],
  ["Vi phạm luật", "Breaks rule"],
  // Evidence
  ["ĐÚNG", "TRUE"], ["SAI", "FALSE"], ["MÂU THUẪN", "CONFLICTED"], ["CHƯA ĐỦ", "INSUFFICIENT"], ["CHƯA KIỂM", "UNCHECKED"],
  ["Khớp", "Match"], ["Mâu thuẫn", "Contradicts"], ["Chưa rõ", "Unclear"], ["Bối cảnh", "Context"], ["Chưa kiểm", "Unchecked"],
  ["Đạt", "Met"], ["Không đạt", "Not met"], ["Từ nguồn", "From a source"], ["Ứng viên sinh từ nguồn đã đọc", "Candidate found in a source that was read"],
  ["Model tự nhớ ra, chưa có nguồn", "Recalled by the model, no source yet"],
  ["Đọc trọn 100%", "Read in full, 100%"], ["Đọc một phần {0}%", "Partly read, {0}%"], ["Chỉ snippet", "Snippet only"], ["Đọc tay, chưa đo %", "Read by hand, % not measured"], ["Đọc lỗi", "Read failed"], ["Chưa đọc", "Not read"],
  ["Chờ duyệt", "Awaiting approval"], ["Đã duyệt", "Approved"], ["Đang chạy", "Running"], ["Xong", "Done"], ["Bỏ qua", "Skipped"], ["Lỗi", "Failed"], ["Bị chặn", "Blocked"], ["Chưa cắm", "Not plugged in"],
  ["nguồn gốc", "primary source"], ["nguồn thứ cấp", "secondary source"], ["cộng đồng", "community"], ["chưa rõ thẩm quyền", "authority unknown"],
  ["Nguồn không còn trong hồ sơ.", "The source is no longer in the case."],
  ["Đã kiểm: có trong trang.", "Checked: found in the page."], ["Không tìm thấy trong trang đã lưu.", "Not found in the stored page."], ["Chưa kiểm bằng mã (M2).", "Not yet checked in code (M2)."],
  ["Chưa có đoạn trích nguyên văn, nên chưa có phán quyết ĐÚNG hay SAI.", "No verbatim quote yet, so no TRUE or FALSE verdict."],
  ["Model tự nhớ ra ứng viên này. Chưa đọc trang nào về nó, nên không ô nào được tính là khớp hay mâu thuẫn.", "The model recalled this candidate. No page about it has been read, so no cell counts as a match or a contradiction."],
  ["Chưa có giá: giá chỉ hiện khi có đoạn trích từ trang người bán.", "No price: a price shows only with a quote from the seller page."],
  // Niche views
  ["Phán quyết theo từng khẳng định", "Verdict per claim"], ["Khẳng định", "Claim"], ["Phán quyết", "Verdict"], ["Nguồn độc lập", "Independent sources"], ["Đã đọc", "Read"], ["Ghi chú", "Notes"],
  ["Chưa có khẳng định nào.", "No claims yet."],
  ["ĐÚNG và SAI luôn có đoạn trích từ trang đã đọc. Không tìm thấy thì là CHƯA ĐỦ, không phải SAI.", "TRUE and FALSE always carry a quote from a page that was read. Not found means INSUFFICIENT, not FALSE."],
  ["Câu hỏi con và độ phủ", "Sub-questions and coverage"], ["Câu hỏi con", "Sub-question"], ["Độ phủ", "Coverage"], ["Kết luận", "Conclusion"], ["Đã biết", "Known so far"],
  ["Chưa tìm", "Not searched"], ["Chưa chia câu hỏi con.", "No sub-questions yet."], ["nguồn độc lập", "independent sources"], ["trang đã đọc", "pages read"],
  ["Trang đã đọc mà chưa có đoạn trích nguyên văn thì kết luận vẫn là CHƯA KIỂM.", "A page read without a verbatim quote still leaves the conclusion UNCHECKED."],
  ["Offer theo điều kiện", "Offers against conditions"], ["Sản phẩm · người bán", "Product · seller"], ["Giá", "Price"], ["Chưa có trích dẫn", "No quote yet"], ["Chưa có Offer nào.", "No offers yet."],
  ["Mục vi phạm một điều kiện HARD bị làm mờ và giữ lại kèm lý do. Giá chỉ hiện khi có đoạn trích từ trang người bán.", "An item that breaks a HARD condition is dimmed and kept with its reason. A price shows only with a quote from the seller page."],
  ["Quán và món theo điều kiện", "Places and dishes against conditions"], ["Quán · món", "Place · dish"], ["Chưa có quán nào.", "No places yet."],
  ["Dị ứng là điều kiện HARD: món chưa rõ thành phần không vào tập an toàn.", "An allergy is a HARD condition: a dish with unknown ingredients is not counted as safe."],
  ["Ứng viên × mảnh nhớ", "Candidates × clues"], ["Ứng viên", "Candidate"], ["Nguồn sinh", "Found by"], ["Chưa có ứng viên.", "No candidates yet."],
  ["Chưa có ứng viên. Tìm theo âm thanh cắm ở M7.", "No candidates yet. Search by sound arrives in M7."],
  ["Mảnh bối cảnh (nơi, lúc bạn xem) không dùng để loại ứng viên. Ứng viên MODEL_RECALL chưa có ô nào được tính.", "Context clues (where and when you saw it) never rule a candidate out. A MODEL_RECALL candidate has no counted cells."],
  ["Nhiều gói", "Several packages"],
  // Slots
  ["Chi phí thật từng bước", "Real cost per step"], ["Đọc trang, ghi % đã đọc", "Read pages, record % read"], ["Kiểm đoạn trích", "Quote check"],
  ["Vòng AIS mới", "New AIS loop"], ["Phản chứng, nguồn độc lập", "Counterevidence, independent sources"], ["Lưu bằng SQLite", "SQLite storage"],
  ["Luật gói Technical, Shopping, Food", "Technical, Shopping, Food rules"], ["Sổ mảnh nhớ và câu hỏi thu hẹp", "Clue ledger and narrowing questions"],
  ["Thả ảnh, tìm ngược bằng ảnh", "Drop an image, reverse image search"], ["Thu âm, AcoustID", "Record audio, AcoustID"], ["Ngân nga, gõ nhịp, beat", "Humming, tapping, beat"], ["Đồ thị nguồn gốc", "Provenance graph"],
  // Transforms
  ["Hỏi nhanh (pipeline cũ)", "Quick ask (old pipeline)"],
  ["Chạy pipeline Central Hub hiện tại. Câu trả lời được lưu thành ghi chú, không tính là bằng chứng đã kiểm.", "Runs the current Central Hub pipeline. The answer is saved as a note and does not count as checked evidence."],
  ["Đọc trọn trang, ghi % đã đọc", "Read the whole page, record % read"], ["Đọc trang một lần, lưu hash và mức đọc.", "Reads the page once and stores its hash and read level."],
  ["Kiểm đoạn trích có thật trong trang", "Check the quote is in the page"], ["So đoạn trích với văn bản trang đã lưu. Chạy bằng mã.", "Compares the quote with the stored page text. Runs in code."],
  ["Tìm qua Brave", "Search with Brave"], ["Bốn truy vấn, chỉ trả về ứng viên nguồn, chưa tính là đã đọc.", "Four queries. Returns candidate sources only; nothing counts as read."],
  ["Tìm phản chứng", "Find counterevidence"], ["Tìm nguồn nói ngược lại.", "Looks for sources that say the opposite."],
  ["Tìm nguồn độc lập", "Find an independent source"], ["Tìm nguồn khác gốc với nguồn đã có.", "Looks for a source of a different origin."],
  ["Làm rõ yêu cầu (AT)", "Clarify request (AT)"], ["Lập TaskSpec từ yêu cầu của bạn để bạn duyệt.", "Drafts a TaskSpec from your request for you to approve."],
  ["Kiểm điều kiện HARD", "Check HARD conditions"], ["Loại mục vi phạm điều kiện HARD, ghi lý do.", "Excludes items that break a HARD condition, with the reason."],
  ["Phủ thêm kênh bán", "Cover more sellers"], ["Tìm cùng sản phẩm ở các kênh chưa phủ.", "Finds the same product at sellers not yet covered."],
  ["Tra TMDB", "Look up TMDB"], ["Sinh ứng viên phim và kiểm thuộc tính. Miễn phí phi thương mại, phải ghi nguồn.", "Finds film candidates and checks attributes. Free for non-commercial use, with attribution."],
  ["Truy vấn Wikidata", "Query Wikidata"], ["Tìm theo thể loại, đài phát, năm.", "Searches by genre, broadcaster, year."],
  ["Tìm lịch phát cũ (Wayback)", "Find old schedules (Wayback)"], ["Đọc lịch phát đã lưu trữ để kiểm bối cảnh xem.", "Reads archived schedules to check where you saw it."],
  ["Tra MusicBrainz", "Look up MusicBrainz"], ["Tra bài hát, bản thu, phiên bản.", "Looks up songs, recordings, versions."],
  ["Đặt câu hỏi thu hẹp", "Ask a narrowing question"], ["Câu hỏi chia được ít nhất 2 ứng viên và không nêu tên ứng viên nào.", "A question that splits at least 2 candidates and names none of them."],
  ["Tìm ngược bằng ảnh", "Reverse image search"], ["Tìm kết quả khớp hình. Dịch vụ trả phí, có bước xác nhận riêng.", "Finds visual matches. Paid service, with its own approval."],
  ["Tạo ảnh từ mô tả", "Generate an image from a description"], ["Dựng lại hình bạn nhớ để so, rồi phân tích ngược.", "Recreates what you remember to compare, then analyses it back."],
  ["Dấu vân tay âm thanh (AcoustID)", "Audio fingerprint (AcoustID)"], ["Tính Chromaprint trên máy, tra AcoustID ra bản thu MusicBrainz.", "Computes Chromaprint locally and looks up AcoustID for a MusicBrainz recording."],
  ["Tìm theo ngân nga", "Search by humming"], ["Dịch vụ trả phí, có bước xác nhận riêng.", "Paid service, with its own approval."],
  ["Đo beat và tempo", "Measure beat and tempo"], ["Module Rust chạy trên máy.", "Rust module that runs locally."],
  ["Chép lời từ đoạn thu", "Transcribe lyrics from a recording"], ["gpt-live-transcribe, $0.017 mỗi phút.", "gpt-live-transcribe, $0.017 per minute."],
  // Cost bases and logs written in English by the engine
  ["Chạy bằng mã, 0 token", "Runs in code, 0 tokens"], ["Chạy trên máy, 0 token", "Runs locally, 0 tokens"], ["Làm tay ngoài app", "Done by hand outside the app"],
  ["Làm tay ngoài app ngày 2027-01-02. Không tính vào đồng hồ chi phí.", "Done by hand outside the app on 2027-01-02. Not counted in the meter."],
  ["Đo thật: 6 lần đọc trang trên gpt-6.1-terra, không cache. Giá thật tuỳ profile bạn chọn.", "Measured: 6 page reads on gpt-6.1-terra, no cache. The real cost depends on the chosen profile."],
  ["Bị chặn: chưa biết giá bước này nên không so được với trần.", "Blocked: the price of this step is unknown, so it cannot be checked against the cap."],
  ["Transform chưa được cắm.", "Transform is not plugged in."],
  ["Chưa cắm, sau M7", "Not plugged in, after M7"], ["Tạm: ước tính, thật ở", "For now: estimate; real cost in"],
  ["TMDB API, miễn phí phi thương mại, 0 token", "TMDB API, no charge for non-commercial use, 0 tokens"], ["Wikidata SPARQL, 0 token", "Wikidata SPARQL, 0 tokens"],
  ["MusicBrainz API, 0 token", "MusicBrainz API, 0 tokens"], ["AcoustID, miễn phí phi thương mại, 0 token", "AcoustID, no charge for non-commercial use, 0 tokens"],
  ["SerpApi Google Lens, chưa đo giá", "SerpApi Google Lens, price not measured"], ["gpt-image-2.6-flare, chưa đo token mỗi ảnh", "gpt-image-2.6-flare, tokens per image not measured"],
  ["ACRCloud ngân nga, giá theo báo giá", "ACRCloud humming, price on request"], ["gpt-live-transcribe, 1 phút giá $0.017", "gpt-live-transcribe, 1 minute at $0.017"],
  ["Pipeline cũ chưa dùng được ở đây: mở app desktop đã có profile model.", "The legacy pipeline is not available here: open the app with a model profile set up."],
];

type Pattern = { vi: RegExp; en: RegExp; toVi: (m: RegExpMatchArray) => string; toEn: (m: RegExpMatchArray) => string };
const PATTERNS: Pattern[] = [
  { en: /^Not plugged in yet: arrives in (\S+)\.$/, vi: /^Chưa cắm: có ở (\S+)\.$/, toVi: (m) => `Chưa cắm: có ở ${m[1]}.`, toEn: (m) => `Not plugged in yet: arrives in ${m[1]}.` },
  { en: /^Blocked: this turn would reach \$([\d.]+), over the \$([\d.]+) cap\.$/, vi: /^Bị chặn: lượt này sẽ lên \$([\d.]+), vượt trần \$([\d.]+)\.$/, toVi: (m) => `Bị chặn: lượt này sẽ lên $${m[1]}, vượt trần $${m[2]}.`, toEn: (m) => `Blocked: this turn would reach $${m[1]}, over the $${m[2]} cap.` },
  { en: /^Started (.+)\.$/, vi: /^Bắt đầu (.+)\.$/, toVi: (m) => `Bắt đầu ${m[1]}.`, toEn: (m) => `Started ${m[1]}.` },
  { en: /^Finished (.+)\.$/, vi: /^Xong (.+)\.$/, toVi: (m) => `Xong ${m[1]}.`, toEn: (m) => `Finished ${m[1]}.` },
  { en: /^Failed: ([\s\S]+)$/, vi: /^Lỗi: ([\s\S]+)$/, toVi: (m) => `Lỗi: ${translateOne("vi", m[1])}`, toEn: (m) => `Failed: ${translateOne("en", m[1])}` },
  { en: /^(\d+) Brave queries at \$5 per 1,000$/, vi: /^(\d+) truy vấn Brave, \$5 mỗi 1\.000$/, toVi: (m) => `${m[1]} truy vấn Brave, $5 mỗi 1.000`, toEn: (m) => `${m[1]} Brave queries at $5 per 1,000` },
  { en: /^(\S+), about ([\d,.]+) input and ([\d,.]+) output tokens$/, vi: /^(\S+), khoảng ([\d,.]+) token vào và ([\d,.]+) token ra$/, toVi: (m) => `${m[1]}, khoảng ${m[2]} token vào và ${m[3]} token ra`, toEn: (m) => `${m[1]}, about ${m[2]} input and ${m[3]} output tokens` },
  { en: /^Pipeline cũ · (.+) · chưa kiểm$/, vi: /^Old pipeline · (.+) · unchecked$/, toVi: (m) => `Pipeline cũ · ${m[1]} · chưa kiểm`, toEn: (m) => `Old pipeline · ${m[1]} · unchecked` },
];

const TO_EN = new Map<string, string>();
const TO_VI = new Map<string, string>();
for (const [vi, en] of PAIRS) {
  if (!TO_EN.has(vi)) TO_EN.set(vi, en);
  if (!TO_VI.has(en)) TO_VI.set(en, vi);
}

function translateOne(lang: UiLanguage, s: string): string {
  const direct = (lang === "en" ? TO_EN : TO_VI).get(s);
  if (direct !== undefined) return direct;
  for (const p of PATTERNS) {
    const m = s.match(lang === "en" ? p.vi : p.en);
    if (m) return lang === "en" ? p.toEn(m) : p.toVi(m);
  }
  return s;
}

/** Translate UI text. Text joined with "; " (cost bases) is translated part by part. */
export function translate(lang: UiLanguage, s: string): string {
  if (!s) return s;
  const whole = translateOne(lang, s);
  if (whole !== s || !s.includes("; ")) return whole;
  return s.split("; ").map((part) => translateOne(lang, part)).join("; ");
}

export const WorkbenchLanguage = createContext<UiLanguage>("vi");

export function useT(): (s: string) => string {
  const lang = useContext(WorkbenchLanguage);
  return (s: string) => translate(lang, s);
}

export function useLang(): UiLanguage {
  return useContext(WorkbenchLanguage);
}

export const LANGUAGE_STORAGE_KEY = "ais.uiLanguage";
