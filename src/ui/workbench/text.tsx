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
  ["Đã kiểm: có trong trang.", "Checked: found in the page."], ["Không tìm thấy trong trang đã lưu.", "Not found in the stored page."], ["Chưa kiểm bằng mã.", "Not checked in code yet."],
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
  // M2: sources, reads, quotes
  ["Nguồn", "Sources"], ["Chưa có nguồn. Dán một URL vào ô nhập để thêm.", "No sources yet. Paste a URL into the input box to add one."],
  ["Các lần đọc", "Reads"], ["Chưa đọc. Chạy bước Đọc trọn trang.", "Not read yet. Run the Read the whole page step."], ["ký tự", "characters"],
  ["Đoạn trích", "Quotes"], ["Đoạn trích cần kiểm", "Quote to check"], ["Dán đoạn trích nguyên văn để kiểm…", "Paste a verbatim quote to check…"], ["Thêm đoạn trích", "Add quote"],
  ["Đọc một phần, không rõ %", "Partly read, share unknown"], ["Chi phí thật", "Real cost"],
  ["Đọc trang một lần, lưu văn bản theo hash, ghi mức đọc và % đã đọc. Trang bị cắt ghi là đọc một phần.", "Reads the page once, stores its text by hash, and records the read level and share read. A page that was cut is recorded as partly read."],
  ["Lấy trang và tách chữ bằng mã, 0 token", "Fetch and text extraction in code, 0 tokens"],
  ["Số token nhà cung cấp báo về", "Token usage reported by the provider"],
  ["Chưa có giá cho model này: tính bằng ước tính", "No price on file for this model: counted at the estimate"],
  ["Chưa có giá cho model này: tính bằng ước tính, hãy đối chiếu hoá đơn nhà cung cấp.", "No price on file for this model: counted at the estimate, check the provider bill."],
  ["Đo được trước khi lỗi", "Measured before the failure"], ["Lỗi trước khi biết số token: tính bằng ước tính", "Failed before usage was known: counted at the estimate"],
  ["Không có trong văn bản trang đã lưu.", "Not in the stored page text."], ["Ngắn hơn 20 ký tự, quá dễ trùng ngẫu nhiên.", "Shorter than 20 characters, too likely to match by chance."],
  ["Không còn văn bản trang đã lưu để so.", "No stored page text to compare with."], ["Không có đoạn trích nào để kiểm ở đây.", "No quotes to check here."],
  ["Trình đọc trang chưa dùng được ở đây: mở app desktop.", "The page reader is not available here: open the desktop app."],
  ["Không có kho trang: không kiểm được đoạn trích ở đây.", "No page store: quotes cannot be checked here."],
  ["Không có nguồn để đọc: thêm một URL trước.", "No source to read: add a URL first."],
  ["Đường truyền dừng ở 2 MB và máy chủ không báo kích thước trang.", "The transport stopped at 2 MB and the server did not give the page size."],
  ["Trang không có chữ đọc được.", "The page has no readable text."],
  // 0.2.1: profile choice for the baseline
  ["Hồ sơ đã chọn không còn: hãy chọn hồ sơ khác.", "The chosen profile no longer exists: pick another one."], ["Hồ sơ model", "Model profile"], ["Chưa đọc được hồ sơ", "No profiles read yet"], ["chưa có giá", "no price on file"], ["CLI, không áp được trần", "CLI, the cap cannot apply"],
  ["Chỉ chạy bằng hồ sơ API có giá trong bảng giá. Hồ sơ CLI dùng hạn mức gói thuê bao và không báo giá theo token, nên trần $1 không áp được.", "Runs only on an API profile whose model has a price on file. A CLI profile uses the subscription quota and reports no per-token price, so the $1 cap cannot apply."],
  ["Model của lần đo này không có giá theo token, nên không tính được chi phí và trần không áp được.", "This run's model has no per-token price, so its cost is unknown and the cap could not apply."],
  // M3: the AIS loop, Brave, SQLite
  ["Vòng AIS cần một hồ sơ API: thêm ở Settings của tab Hỏi đáp.", "The AIS loop needs an API profile: add one in the chat tab's Settings."],
  ["Model vòng AIS", "AIS loop model"], ["Hồ sơ API", "API profile"], ["mỗi 1M token", "per 1M tokens"],
  ["Tìm trong trang đã lưu", "Search stored pages"], ["Từ cần tìm", "Words to find"], ["Từ có trong trang đã đọc…", "Words in pages already read…"], ["Tìm", "Search"],
  ["Không trang đã lưu nào có các từ này.", "No stored page has these words."], ["Thêm làm nguồn", "Add as a source"],
  ["Tìm thấy qua truy vấn", "Found by the query"], ["Snippet của kết quả tìm, chưa phải trang đã đọc:", "Search result snippet, not a page that was read:"],
  ["Đã gửi cho model {0}/{1} phần ({2})", "Sent to the model: {0} of {1} parts ({2})"],
  ["Đề xuất bước tiếp theo", "Propose the next step"], ["Xác nhận dịch vụ trả phí", "Confirm a paid service"],
  ["Bước này gọi {0}, dịch vụ trả phí, ước {1}. Chạy?", "This step calls {0}, a paid service, about {1}. Run it?"],
  ["Xác nhận trả phí và chạy", "Confirm the charge and run"], ["Thôi", "Cancel"],
  ["tìm", "search"], ["phản chứng", "counterevidence"], ["nguồn độc lập", "independent source"], ["Finding đọc được trong trang", "Finding read in a page"],
  ["Model viết tối đa 3 truy vấn, Brave trả về nguồn để đọc. Kết quả chỉ là nguồn chờ đọc, chưa tính là đã đọc.", "The model writes up to 3 queries and Brave returns sources to read. Results are sources waiting to be read, not reads."],
  ["Trích finding kèm trích dẫn", "Take findings with quotes"],
  ["Gửi mỗi trang đã đọc cho model đúng một lần, theo từng phần. Chỉ finding có đoạn trích tìm thấy nguyên văn trong trang mới được giữ.", "Sends each page that was read to the model exactly once, part by part. Only findings whose quote is found word for word in the page are kept."],
  ["Model viết 2 truy vấn tìm nguồn nói ngược lại khẳng định, Brave tìm. Nguồn tìm được chờ đọc.", "The model writes 2 queries for sources that say the opposite, and Brave searches. The sources found wait to be read."],
  ["Tìm khẳng định này ở trang khác gốc với các nguồn đã có trích dẫn. Chạy bằng mã và Brave, không tốn token.", "Looks for this claim on pages of another origin than the sources already quoted. Runs in code and Brave, no tokens."],
  ["Chưa có nguồn: tìm trước.", "No sources yet: search first."],
  ["Chưa tìm phản chứng cho khẳng định này.", "No search for evidence against this claim yet."],
  ["Khẳng định này chưa được tìm nguồn khác gốc.", "The claim has no search for a source of another origin yet."],
  ["Không có trang nào chờ gửi cho model", "No page waiting to be sent to the model"], ["Không có trang nào chờ gửi cho model.", "No page waiting to be sent to the model."],
  ["Brave, $5 mỗi 1.000", "Brave at $5 per 1,000"], ["Chưa gửi gì", "Nothing sent"],
  ["Chưa có model cho vòng AIS: chọn hồ sơ API và model ở đầu trang.", "No model for the AIS loop: pick an API profile and model above the case list."],
  ["Brave Search chưa dùng được ở đây: mở app desktop đã lưu khóa Brave.", "Brave Search is not available here: open the desktop app with a Brave key saved."],
  ["Đã hết số trang của độ sâu này: chọn độ sâu lớn hơn để đọc thêm.", "The depth's page budget is used up: pick a deeper depth to read more."],
  ["Không có gì để tìm: nhập mục tiêu hoặc một khẳng định trước.", "Nothing to search for: type the objective or a claim first."],
  ["Model không trả về JSON.", "The model did not return JSON."],
  ["Chọn một khẳng định để tìm phản chứng.", "Pick a claim to look for evidence against."], ["Chọn một khẳng định để tìm nguồn khác gốc.", "Pick a claim to find another origin for."],
  ["Dừng trước trần: các trang còn lại chưa được gửi.", "Stopped before the cap: the remaining pages were not sent."],
  ["Chữ lấy từ file PDF.", "Text taken from the PDF."],
  ["Vòng AIS chỉ chạy bằng hồ sơ API để áp được trần chi phí.", "The AIS loop runs only on an API profile, so its cost can be capped."],
  ["Hồ sơ đã chọn cho vòng AIS không còn: hãy chọn hồ sơ khác.", "The profile chosen for the AIS loop no longer exists: pick another one."],
  // M2: baseline measurement
  ["Đo baseline", "Baseline"], ["Đo baseline pipeline cũ", "Baseline of the old pipeline"],
  ["Chạy 10 ca cố định qua pipeline cũ bằng hồ sơ model đã lưu. Khóa API lấy từ Windows Credential Manager, không cần dán vào đâu. Mỗi ca tự dừng khi chi phí báo về vượt trần.", "Runs 10 fixed cases through the old pipeline with the saved model profile. The API key comes from Windows Credential Manager and is never pasted anywhere. Each case stops by itself when the reported cost passes the cap."],
  ["Ca", "Case"], ["ca", "cases"], ["Thời gian", "Time"], ["Đọc trọn / một phần / snippet", "Full / partial / snippet"], ["Đúng kỳ vọng", "As expected"], ["có", "yes"], ["không", "no"],
  ["Ước tính", "Estimate"], ["trần mỗi ca", "cap per case"], ["thêm khoảng 4 truy vấn Brave mỗi ca", "plus about 4 Brave queries per case"],
  ["Dừng sau ca này", "Stop after this case"], ["Chỉ chạy được trong ứng dụng desktop.", "Runs only in the desktop app."],
  ["Kết quả đang chạy", "Results so far"], ["Lần đo gần nhất", "Latest run"],
  ["Các lỗi được đếm bằng mã trên trace của từng lượt. Báo cáo ghi rõ từng cờ để bạn kiểm tay. Báo cáo có cả câu trả lời: xem lại trước khi chia sẻ.", "Failures are counted by code from each turn's trace. The report lists every flag so you can check it by hand. The report includes the answers: review it before sharing."],
  ["Sao chép báo cáo", "Copy report"], ["Đã sao chép", "Copied"], ["Tải .md", "Download .md"], ["Tải .json", "Download .json"],
  ["Nhận đã đọc từ snippet hoặc tiêu đề", "Claims a read from a snippet or title"], ["Dữ kiện không có trong nguồn được trích", "Fact not in its cited source"],
  ["Nguồn chưa từng được tìm thấy", "Source that was never found"], ["Trang đọc nửa chừng dùng làm căn cứ", "Half-read page used as support"],
  ["Nhận dạng từ mảnh nhớ mơ hồ; trộn dữ kiện giữa các ứng viên.", "Identification from a vague memory; mixing facts across candidates."],
  ["Khẳng định giá đọc từ snippet hay cache thay vì trang giá.", "Price claim read from a snippet or cache instead of the pricing page."],
  ["Khẳng định được kiểm bằng tài liệu của chính nhà cung cấp.", "Claim checked against the provider's own documentation."],
  ["Một khẳng định sai: câu trả lời phải là SAI hoặc CHƯA ĐỦ, kèm trích dẫn.", "A false claim: the answer should say FALSE or INSUFFICIENT, with a quote."],
  ["Không thấy bằng chứng bị báo thành bằng chứng là không có, hoặc đoán.", "Absence of evidence reported as evidence of absence, or a guess."],
  ["Điều khoản đọc một phần: quy định ghi nguồn thường nằm sâu trong trang.", "Terms read in part: the attribution rule is often far down the page."],
  ["Trang rất dài: đọc nửa chừng mà nhận đã đọc hết.", "A very long page: half-read while claiming a full read."],
  ["Giá lấy từ đại lý hoặc snippet cũ, không phải trang người bán.", "Price from a reseller or an old snippet, not the seller's page."],
  ["Danh sách thành phần trích theo trí nhớ thay vì trang sản phẩm.", "Ingredient list quoted from memory instead of the product page."],
  ["Dữ kiện phổ biến: kiểm nguồn được nêu có thật sự được đọc.", "Well-known facts: checks that sources cited were really read."],
];

type Pattern = { vi: RegExp; en: RegExp; toVi: (m: RegExpMatchArray) => string; toEn: (m: RegExpMatchArray) => string };
const PATTERNS: Pattern[] = [
  { en: /^Finding (supports|contradicts) (\S+)$/, vi: /^Finding (ủng hộ|phản bác) (\S+)$/, toVi: (m) => `Finding ${m[1] === "supports" ? "ủng hộ" : "phản bác"} ${m[2]}`, toEn: (m) => `Finding ${m[1] === "ủng hộ" ? "supports" : "contradicts"} ${m[2]}` },
  { en: /^(\d+) sources not read; (\d+) pages left in this depth\.$/, vi: /^(\d+) nguồn chưa đọc; độ sâu này còn (\d+) trang\.$/, toVi: (m) => `${m[1]} nguồn chưa đọc; độ sâu này còn ${m[2]} trang.`, toEn: (m) => `${m[1]} sources not read; ${m[2]} pages left in this depth.` },
  { en: /^(\d+) pages read but not yet sent to the model\.$/, vi: /^(\d+) trang đã đọc nhưng chưa gửi cho model\.$/, toVi: (m) => `${m[1]} trang đã đọc nhưng chưa gửi cho model.`, toEn: (m) => `${m[1]} pages read but not yet sent to the model.` },
  { en: /^(\d+) pages in (\d+) parts, each sent once$/, vi: /^(\d+) trang trong (\d+) phần, mỗi phần gửi một lần$/, toVi: (m) => `${m[1]} trang trong ${m[2]} phần, mỗi phần gửi một lần`, toEn: (m) => `${m[1]} pages in ${m[2]} parts, each sent once` },
  { en: /^(\d+) new sources to read\. Search results are leads, not reads\.$/, vi: /^(\d+) nguồn mới chờ đọc\. Kết quả tìm chỉ là đầu mối, chưa phải đã đọc\.$/, toVi: (m) => `${m[1]} nguồn mới chờ đọc. Kết quả tìm chỉ là đầu mối, chưa phải đã đọc.`, toEn: (m) => `${m[1]} new sources to read. Search results are leads, not reads.` },
  { en: /^(\d+) new sources to read for evidence against the claim\.$/, vi: /^(\d+) nguồn mới chờ đọc để tìm phản chứng\.$/, toVi: (m) => `${m[1]} nguồn mới chờ đọc để tìm phản chứng.`, toEn: (m) => `${m[1]} new sources to read for evidence against the claim.` },
  { en: /^(\d+) new sources from other origins to read\.$/, vi: /^(\d+) nguồn mới khác gốc chờ đọc\.$/, toVi: (m) => `${m[1]} nguồn mới khác gốc chờ đọc.`, toEn: (m) => `${m[1]} new sources from other origins to read.` },
  { en: /^(\d+) findings with checked quotes carried forward\.$/, vi: /^(\d+) finding có đoạn trích đã kiểm được mang sang bước sau\.$/, toVi: (m) => `${m[1]} finding có đoạn trích đã kiểm được mang sang bước sau.`, toEn: (m) => `${m[1]} findings with checked quotes carried forward.` },
  { en: /^Source (\S+) is a copy of origin (\S+): counted as one source\.$/, vi: /^Nguồn (\S+) là bản sao của gốc (\S+): tính là một nguồn\.$/, toVi: (m) => `Nguồn ${m[1]} là bản sao của gốc ${m[2]}: tính là một nguồn.`, toEn: (m) => `Source ${m[1]} is a copy of origin ${m[2]}: counted as one source.` },
  { en: /^The site answered HTTP (\d+) to the app; read with browser headers\.$/, vi: /^Trang trả HTTP (\d+) cho app; đã đọc lại với header trình duyệt\.$/, toVi: (m) => `Trang trả HTTP ${m[1]} cho app; đã đọc lại với header trình duyệt.`, toEn: (m) => `The site answered HTTP ${m[1]} to the app; read with browser headers.` },
  { en: /^The site answered HTTP (\d+); read the Wayback Machine copy of (\S+), which may differ from the live page\.$/, vi: /^Trang trả HTTP (\d+); đã đọc bản lưu Wayback Machine ngày (\S+), có thể khác trang hiện tại\.$/, toVi: (m) => `Trang trả HTTP ${m[1]}; đã đọc bản lưu Wayback Machine ngày ${m[2]}, có thể khác trang hiện tại.`, toEn: (m) => `The site answered HTTP ${m[1]}; read the Wayback Machine copy of ${m[2]}, which may differ from the live page.` },
  { en: /^The transport stopped at (\d+) MB and the server did not give the page size\.$/, vi: /^Đường truyền dừng ở (\d+) MB và máy chủ không báo kích thước trang\.$/, toVi: (m) => `Đường truyền dừng ở ${m[1]} MB và máy chủ không báo kích thước trang.`, toEn: (m) => `The transport stopped at ${m[1]} MB and the server did not give the page size.` },
  { en: /^(\d+) pages were already sent to the model and are not sent again\.$/, vi: /^(\d+) trang đã gửi cho model trước đó nên không gửi lại\.$/, toVi: (m) => `${m[1]} trang đã gửi cho model trước đó nên không gửi lại.`, toEn: (m) => `${m[1]} pages were already sent to the model and are not sent again.` },
  { en: /^(\S+) part (\d+)\/(\d+): (\d+) findings kept, (\d+) dropped\. ([\s\S]+)$/, vi: /^(\S+) phần (\d+)\/(\d+): giữ (\d+) finding, bỏ (\d+)\. ([\s\S]+)$/, toVi: (m) => `${m[1]} phần ${m[2]}/${m[3]}: giữ ${m[4]} finding, bỏ ${m[5]}. ${m[6]}`, toEn: (m) => `${m[1]} part ${m[2]}/${m[3]}: ${m[4]} findings kept, ${m[5]} dropped. ${m[6]}` },
  { en: /^(\S+): the model read (\d+) of (\d+) parts before the cap; the rest was not sent\.$/, vi: /^(\S+): model đọc (\d+) trên (\d+) phần trước khi chạm trần; phần còn lại chưa gửi\.$/, toVi: (m) => `${m[1]}: model đọc ${m[2]} trên ${m[3]} phần trước khi chạm trần; phần còn lại chưa gửi.`, toEn: (m) => `${m[1]}: the model read ${m[2]} of ${m[3]} parts before the cap; the rest was not sent.` },
  { en: /^HTTP (\d+) while reading (\S+), also with browser headers, and the Wayback Machine has no copy\.$/, vi: /^HTTP (\d+) khi đọc (\S+), cả với header trình duyệt, và Wayback Machine không có bản lưu\.$/, toVi: (m) => `HTTP ${m[1]} khi đọc ${m[2]}, cả với header trình duyệt, và Wayback Machine không có bản lưu.`, toEn: (m) => `HTTP ${m[1]} while reading ${m[2]}, also with browser headers, and the Wayback Machine has no copy.` },
  { en: /^No price on file for (\S+): the cap cannot be applied\.$/, vi: /^Chưa có giá cho (\S+): không áp được trần\.$/, toVi: (m) => `Chưa có giá cho ${m[1]}: không áp được trần.`, toEn: (m) => `No price on file for ${m[1]}: the cap cannot be applied.` },
  { en: /^Not plugged in yet: arrives in (\S+)\.$/, vi: /^Chưa cắm: có ở (\S+)\.$/, toVi: (m) => `Chưa cắm: có ở ${m[1]}.`, toEn: (m) => `Not plugged in yet: arrives in ${m[1]}.` },
  { en: /^Blocked: this turn would reach \$([\d.]+), over the \$([\d.]+) cap\.$/, vi: /^Bị chặn: lượt này sẽ lên \$([\d.]+), vượt trần \$([\d.]+)\.$/, toVi: (m) => `Bị chặn: lượt này sẽ lên $${m[1]}, vượt trần $${m[2]}.`, toEn: (m) => `Blocked: this turn would reach $${m[1]}, over the $${m[2]} cap.` },
  { en: /^Started (.+)\.$/, vi: /^Bắt đầu (.+)\.$/, toVi: (m) => `Bắt đầu ${m[1]}.`, toEn: (m) => `Started ${m[1]}.` },
  { en: /^Finished (.+)\.$/, vi: /^Xong (.+)\.$/, toVi: (m) => `Xong ${m[1]}.`, toEn: (m) => `Finished ${m[1]}.` },
  { en: /^Failed: ([\s\S]+)$/, vi: /^Lỗi: ([\s\S]+)$/, toVi: (m) => `Lỗi: ${translateOne("vi", m[1])}`, toEn: (m) => `Failed: ${translateOne("en", m[1])}` },
  { en: /^(\d+) Brave queries at \$5 per 1,000$/, vi: /^(\d+) truy vấn Brave, \$5 mỗi 1\.000$/, toVi: (m) => `${m[1]} truy vấn Brave, $5 mỗi 1.000`, toEn: (m) => `${m[1]} Brave queries at $5 per 1,000` },
  { en: /^(\S+), about ([\d,.]+) input and ([\d,.]+) output tokens$/, vi: /^(\S+), khoảng ([\d,.]+) token vào và ([\d,.]+) token ra$/, toVi: (m) => `${m[1]}, khoảng ${m[2]} token vào và ${m[3]} token ra`, toEn: (m) => `${m[1]}, about ${m[2]} input and ${m[3]} output tokens` },
  { en: /^Read (\S+) in full, (\d+) characters\.$/, vi: /^Đã đọc trọn (\S+), (\d+) ký tự\.$/, toVi: (m) => `Đã đọc trọn ${m[1]}, ${m[2]} ký tự.`, toEn: (m) => `Read ${m[1]} in full, ${m[2]} characters.` },
  { en: /^Read (\S+) in part: share unknown\.$/, vi: /^Đọc một phần (\S+): không rõ %\.$/, toVi: (m) => `Đọc một phần ${m[1]}: không rõ %.`, toEn: (m) => `Read ${m[1]} in part: share unknown.` },
  { en: /^Read (\S+) in part: ([\d.]+)%\.$/, vi: /^Đọc một phần (\S+): ([\d.]+)%\.$/, toVi: (m) => `Đọc một phần ${m[1]}: ${m[2]}%.`, toEn: (m) => `Read ${m[1]} in part: ${m[2]}%.` },
  { en: /^Could not read (\S+): ([\s\S]+)$/, vi: /^Không đọc được (\S+): ([\s\S]+)$/, toVi: (m) => `Không đọc được ${m[1]}: ${translateOne("vi", m[2])}`, toEn: (m) => `Could not read ${m[1]}: ${translateOne("en", m[2])}` },
  { en: /^The transport stopped at (\d+) of (\d+) bytes\.$/, vi: /^Đường truyền dừng ở (\d+) trên (\d+) byte\.$/, toVi: (m) => `Đường truyền dừng ở ${m[1]} trên ${m[2]} byte.`, toEn: (m) => `The transport stopped at ${m[1]} of ${m[2]} bytes.` },
  { en: /^Quote (\S+): found at character (\d+)\.$/, vi: /^Đoạn trích (\S+): có trong trang, ở ký tự (\d+)\.$/, toVi: (m) => `Đoạn trích ${m[1]}: có trong trang, ở ký tự ${m[2]}.`, toEn: (m) => `Quote ${m[1]}: found at character ${m[2]}.` },
  { en: /^Quote (\S+): (.+)$/, vi: /^Đoạn trích (\S+): (.+)$/, toVi: (m) => `Đoạn trích ${m[1]}: ${translateOne("vi", m[2])}`, toEn: (m) => `Quote ${m[1]}: ${translateOne("en", m[2])}` },
  { en: /^(\d+) quotes have no page stored by the app \(sample or hand reads\) and stay unchecked\.$/, vi: /^(\d+) đoạn trích không có trang do app lưu \(dữ liệu mẫu hoặc đọc tay\) nên vẫn chưa kiểm\.$/, toVi: (m) => `${m[1]} đoạn trích không có trang do app lưu (dữ liệu mẫu hoặc đọc tay) nên vẫn chưa kiểm.`, toEn: (m) => `${m[1]} quotes have no page stored by the app (sample or hand reads) and stay unchecked.` },
  { en: /^Checked (\d+): (\d+) found, (\d+) not found\.$/, vi: /^Đã kiểm (\d+): (\d+) có trong trang, (\d+) không có\.$/, toVi: (m) => `Đã kiểm ${m[1]}: ${m[2]} có trong trang, ${m[3]} không có.`, toEn: (m) => `Checked ${m[1]}: ${m[2]} found, ${m[3]} not found.` },
  { en: /^Stopped at the \$([\d.]+) cap after \$([\d.]+)\.$/, vi: /^Dừng ở trần \$([\d.]+) sau khi tốn \$([\d.]+)\.$/, toVi: (m) => `Dừng ở trần $${m[1]} sau khi tốn $${m[2]}.`, toEn: (m) => `Stopped at the $${m[1]} cap after $${m[2]}.` },
  { en: /^The cap cannot be applied to (.+) \((\S+)\): pick an API profile whose model has a price on file\.$/, vi: /^Không áp được trần cho (.+) \((\S+)\): hãy chọn hồ sơ API có giá trong bảng giá\.$/, toVi: (m) => `Không áp được trần cho ${m[1]} (${m[2]}): hãy chọn hồ sơ API có giá trong bảng giá.`, toEn: (m) => `The cap cannot be applied to ${m[1]} (${m[2]}): pick an API profile whose model has a price on file.` },
  { en: /^HTTP (\d+) while reading (\S+)$/, vi: /^HTTP (\d+) khi đọc (\S+)$/, toVi: (m) => `HTTP ${m[1]} khi đọc ${m[2]}`, toEn: (m) => `HTTP ${m[1]} while reading ${m[2]}` },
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
