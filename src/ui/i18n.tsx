import { createContext, useContext } from "react";
import type { UiLanguage } from "../hub/types";
import { EN } from "./uiCatalog";

export const VI = {
  "Ask naturally; specialist guidance is applied when useful.": "Hỏi tự nhiên; hướng dẫn chuyên miền được áp dụng khi hữu ích.",
  "on the first line to construct a prompt.": "ở dòng đầu để dựng prompt.",
  "Search and source reading": "Tìm kiếm và đọc nguồn",
  "Structured model output": "Đầu ra model có cấu trúc",
  "Standalone information client. No Project folder required.": "Ứng dụng thông tin độc lập. Không cần thư mục Project.",
  "Search uses Brave; reading uses the native HTTP transport.": "Tìm kiếm dùng Brave; đọc nguồn dùng HTTP transport của ứng dụng.",
  "Tasks and evidence needs": "Task và nhu cầu bằng chứng",
  "Evaluating request…": "Đang đánh giá yêu cầu…",
  "History context": "Ngữ cảnh lịch sử",
  "Full": "Toàn bộ",
  "Since boundary": "Từ mốc ngữ cảnh",
  "Start new model context": "Bắt đầu ngữ cảnh model mới",
  "Start new model context from here": "Bắt đầu ngữ cảnh model mới từ đây",
  "Use full history": "Dùng toàn bộ lịch sử",
  "Earlier messages remain in this conversation but will not be sent to Main with new turns while a boundary is active.": "Các tin nhắn trước mốc vẫn được lưu trong cuộc trò chuyện nhưng sẽ không gửi cho Main ở lượt mới khi mốc đang được dùng.",
  "Configured history boundary was invalid; full history was used.": "Mốc ngữ cảnh không hợp lệ; đã dùng toàn bộ lịch sử.",
  "Historical messages": "Tin nhắn lịch sử",
  "History payload bytes": "Byte nội dung lịch sử",
  "Current request only (/AT)": "Chỉ yêu cầu hiện tại (/AT)",
  "Deterministic parser (0 tokens)": "Parser tất định (0 token)",
  "2. Models": "2. Model", "4. Fallback": "4. Dự phòng", "5. Credentials": "5. Khóa truy cập",

  "Token budget must be a positive number.": "Ngân sách token phải là số dương.",
  "AIS time budget must be between 1 and 2147483 seconds.": "Giới hạn AIS phải từ 1 đến 2147483 giây.",
  "Routing…": "Đang định tuyến…", "Loading Hub…": "Đang nạp Hub…", "Parsing directives…": "Đang đọc chỉ thị…",
  "AIS running…": "AIS đang chạy…", "Generating…": "Đang tạo câu trả lời…", "Done": "Hoàn tất", "Error": "Lỗi",
  "2. Models & Provider Profiles (API / CLI Subscription)": "2. Model và profile provider (API / CLI gói thuê bao)",
  "API preset:": "Mẫu API:", "Streaming:": "Truyền chữ trực tiếp:", "Native Web Search:": "Tìm kiếm web sẵn có:",
  "Base URL (OpenAI-compatible) *": "Base URL (OpenAI-compatible) *",
  "5. Credentials (Windows Credential Manager)": "5. Khóa truy cập (Windows Credential Manager)",
  "Brave Search API Key": "API key Brave Search", "blocker": "mục bị chặn", "Authoring directive:": "Chỉ thị Authoring:",
  "Portions (": "Các phần (", "Observed:": "Đã quan sát:",

  "Language": "Ngôn ngữ", "AIS elapsed": "Thời gian AIS", "AIS time budget (seconds)": "Giới hạn thời gian AIS (giây)",
  "Unlimited": "Không giới hạn", "Usage & local budgets": "Usage và ngân sách cục bộ",
  "Accounting unavailable or not saved": "Dữ liệu usage chưa sẵn sàng hoặc chưa lưu",
  "Observed usage only; provider quota is unavailable.": "Chỉ ghi nhận usage quan sát được; không biết hạn mức của provider.",
  "Usage accounting was not persisted": "Chưa lưu được dữ liệu usage",
  "Retry accounting": "Thử lại dữ liệu usage", "Current session": "Phiên hiện tại", "Today": "Hôm nay",
  "Known usage": "Usage đã ghi nhận", "Coverage": "Độ đầy đủ", "All recorded usage": "Tất cả usage đã ghi nhận",
  "Budget cycle": "Chu kỳ ngân sách", "Local budget": "Ngân sách cục bộ", "Disabled": "Tắt",
  "Known remaining": "Phần còn lại theo dữ liệu đã biết", "Cannot determine; enforcement unavailable": "Không xác định được; chưa thể chặn theo ngân sách",
  "Incomplete accounting; known usage is a lower bound.": "Dữ liệu chưa đầy đủ; usage đã biết là cận dưới.",
  "Local budget warning: known remaining ≤ 20%": "Cảnh báo ngân sách cục bộ: phần còn lại đã biết ≤ 20%",
  "Hard block enabled": "Đã bật chặn", "Local token budget": "Ngân sách token cục bộ",
  "Enable local budget": "Bật ngân sách cục bộ", "Token budget": "Ngân sách token", "Reset cycle on save": "Đặt lại chu kỳ khi lưu",
  "Warning at 20% known remaining. Incomplete accounting remains visible.": "Cảnh báo khi phần còn lại đã biết ≤ 20%. Luôn hiển thị dữ liệu chưa đầy đủ.",
  "Hard block before dispatch": "Chặn trước khi gửi yêu cầu", "Block threshold": "Ngưỡng chặn",
  "daily": "Hằng ngày", "monthly": "Hằng tháng", "manual": "Thủ công",
  "complete": "Đầy đủ", "partial": "Một phần", "unknown": "Không xác định",
  "Settings": "Cài đặt", "Models & profiles": "Model và profile", "Credentials": "Khóa truy cập", "Fallback": "Dự phòng",
  "Diagnostics": "Chẩn đoán", "AIS time limit reached; Main may continue with evidence gaps.": "AIS đã hết thời gian; Main có thể tiếp tục với khoảng trống bằng chứng.",
} as const;

export type UiKey = keyof typeof EN | keyof typeof VI;
export type UiTranslator = (key: UiKey, ...args: unknown[]) => string;
export const UiLanguageContext = createContext<UiLanguage>("en");
const decodeEntities = (s: string) => s.replace(/&amp;/g, "&").replace(/&ldquo;/g, "“").replace(/&rdquo;/g, "”");
const interpolate = (s: string, args: unknown[]) => s.replace(/\{(\d+)\}/g, (_, n) => String(args[Number(n)] ?? ""));

// Legacy app-owned diagnostics use explicit anchored patterns. This function is
// used only at diagnostic/label boundaries, never for message content or names.
const diagnosticPattern = (template: string) => new RegExp("^" + template.split(/\{\d+\}/)
  .map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("([\\s\\S]*?)") + "$");
const patterns = Object.entries(EN).map(([key, value]) => ({ key,
  regex: diagnosticPattern(key), englishRegex: diagnosticPattern(value),
}));

export function makeUiText(language: UiLanguage = "en") {
  const t: UiTranslator = (key, ...args) => {
    const en = (EN as Record<string, string>)[key] ?? key;
    const vi = (VI as Record<string, string>)[key] ?? key;
    return decodeEntities(interpolate(language === "vi" ? vi : en, args));
  };
  const owned = (source: string | null | undefined): string => {
    if (!source) return "";
    if (source in VI) return t(source as UiKey);
    for (const p of patterns) {
      const match = p.regex.exec(source) ?? p.englishRegex.exec(source);
      if (match) return t(p.key as UiKey, ...match.slice(1));
    }
    return source; // raw native/provider diagnostic, deliberately untranslated
  };
  return { t, owned, language };
}
export function useUiText() { return makeUiText(useContext(UiLanguageContext)); }
