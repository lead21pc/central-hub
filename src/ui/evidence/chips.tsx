import type { CandidateOrigin, ConditionState, MatchState, Milestone, ReadLevel, StepStatus, Verdict } from "../../core/types";
import { useT } from "../workbench/text";

type Tone = "ok" | "bad" | "warn" | "muted" | "info";

const Chip = ({ tone, children, title }: { tone: Tone; children: React.ReactNode; title?: string }) => (
  <span className={`ais-chip ais-chip-${tone}`} title={title}>{children}</span>
);

const VERDICT: Record<Verdict, [string, Tone]> = {
  TRUE: ["ĐÚNG", "ok"],
  FALSE: ["SAI", "bad"],
  CONFLICTED: ["MÂU THUẪN", "warn"],
  INSUFFICIENT: ["CHƯA ĐỦ", "muted"],
  UNCHECKED: ["CHƯA KIỂM", "muted"],
};
export const verdictLabel = (v: Verdict) => VERDICT[v][0];
export function VerdictChip({ verdict }: { verdict: Verdict }) {
  const t = useT();
  return <Chip tone={VERDICT[verdict][1]}>{t(VERDICT[verdict][0])}</Chip>;
}

const MATCH: Record<MatchState, [string, Tone]> = {
  match: ["Khớp", "ok"],
  contradiction: ["Mâu thuẫn", "bad"],
  unknown: ["Chưa rõ", "muted"],
  context: ["Bối cảnh", "info"],
  unverified: ["Chưa kiểm", "muted"],
};
export function MatchChip({ state }: { state: MatchState }) {
  const t = useT();
  return <Chip tone={MATCH[state][1]}>{t(MATCH[state][0])}</Chip>;
}

const CONDITION: Record<ConditionState, [string, Tone]> = { met: ["Đạt", "ok"], not_met: ["Không đạt", "bad"], unknown: ["Chưa rõ", "muted"] };
export function ConditionChip({ state }: { state: ConditionState }) {
  const t = useT();
  return <Chip tone={CONDITION[state][1]}>{t(CONDITION[state][0])}</Chip>;
}

export function OriginChip({ origin }: { origin: CandidateOrigin }) {
  const t = useT();
  return origin === "SOURCE" ? <Chip tone="ok" title={t("Ứng viên sinh từ nguồn đã đọc")}>{t("Từ nguồn")}</Chip>
    : <Chip tone="warn" title={t("Model tự nhớ ra, chưa có nguồn")}>MODEL_RECALL</Chip>;
}

export function readLabel(level: ReadLevel | "none", pct: number | null | undefined, t: (s: string) => string): string {
  switch (level) {
    case "full": return t("Đọc trọn 100%");
    case "partial": return pct === null || pct === undefined ? t("Đọc một phần, không rõ %") : t("Đọc một phần {0}%").replace("{0}", String(Math.floor(pct)));
    case "snippet": return t("Chỉ snippet");
    case "unmeasured": return t("Đọc tay, chưa đo %");
    case "failed": return t("Đọc lỗi");
    default: return t("Chưa đọc");
  }
}
export function ReadBadge({ level, pct }: { level: ReadLevel | "none"; pct?: number | null }) {
  const t = useT();
  const tone: Tone = level === "full" ? "ok" : level === "partial" || level === "unmeasured" ? "info" : level === "none" ? "muted" : "warn";
  return <Chip tone={tone}>{readLabel(level, pct, t)}</Chip>;
}

const STEP: Record<StepStatus, [string, Tone]> = {
  proposed: ["Chờ duyệt", "info"],
  approved: ["Đã duyệt", "info"],
  running: ["Đang chạy", "info"],
  done: ["Xong", "ok"],
  skipped: ["Bỏ qua", "muted"],
  failed: ["Lỗi", "bad"],
  blocked_by_cap: ["Bị chặn", "warn"],
  not_plugged: ["Chưa cắm", "muted"],
};
export function StepStatusChip({ status, milestone }: { status: StepStatus; milestone?: Milestone }) {
  const t = useT();
  return <Chip tone={STEP[status][1]}>{status === "not_plugged" && milestone ? `${t("Chưa cắm")}, ${milestone}` : t(STEP[status][0])}</Chip>;
}

/** The one label every empty slot shows. */
export function NotPluggedBadge({ milestone }: { milestone: Milestone }) {
  const t = useT();
  return <Chip tone="muted" title={t("Tính năng này chưa có. Bấm vào sẽ không chạy gì.")}>{milestone === "later" ? t("Chưa cắm, sau M7") : `${t("Chưa cắm")}, ${milestone}`}</Chip>;
}
