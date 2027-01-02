import type { CandidateOrigin, ConditionState, MatchState, Milestone, ReadLevel, StepStatus, Verdict } from "../../core/types";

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
export const VerdictChip = ({ verdict }: { verdict: Verdict }) => <Chip tone={VERDICT[verdict][1]}>{VERDICT[verdict][0]}</Chip>;

const MATCH: Record<MatchState, [string, Tone]> = {
  match: ["Khớp", "ok"],
  contradiction: ["Mâu thuẫn", "bad"],
  unknown: ["Chưa rõ", "muted"],
  context: ["Bối cảnh", "info"],
  unverified: ["Chưa kiểm", "muted"],
};
export const MatchChip = ({ state }: { state: MatchState }) => <Chip tone={MATCH[state][1]}>{MATCH[state][0]}</Chip>;

const CONDITION: Record<ConditionState, [string, Tone]> = { met: ["Đạt", "ok"], not_met: ["Không đạt", "bad"], unknown: ["Chưa rõ", "muted"] };
export const ConditionChip = ({ state }: { state: ConditionState }) => <Chip tone={CONDITION[state][1]}>{CONDITION[state][0]}</Chip>;

export const OriginChip = ({ origin }: { origin: CandidateOrigin }) =>
  origin === "SOURCE" ? <Chip tone="ok" title="Ứng viên sinh từ nguồn đã đọc">Từ nguồn</Chip>
    : <Chip tone="warn" title="Model tự nhớ ra, chưa có nguồn">MODEL_RECALL</Chip>;

export function readLabel(level: ReadLevel | "none", pct?: number): string {
  switch (level) {
    case "full": return "Đọc trọn 100%";
    case "partial": return `Đọc một phần ${Math.round(pct ?? 0)}%`;
    case "snippet": return "Chỉ snippet";
    case "unmeasured": return "Đọc tay, chưa đo %";
    case "failed": return "Đọc lỗi";
    default: return "Chưa đọc";
  }
}
export const ReadBadge = ({ level, pct }: { level: ReadLevel | "none"; pct?: number }) => {
  const tone: Tone = level === "full" ? "ok" : level === "partial" || level === "unmeasured" ? "info" : level === "none" ? "muted" : "warn";
  return <Chip tone={tone}>{readLabel(level, pct)}</Chip>;
};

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
export const StepStatusChip = ({ status, milestone }: { status: StepStatus; milestone?: Milestone }) => (
  <Chip tone={STEP[status][1]}>{status === "not_plugged" && milestone ? `Chưa cắm, ${milestone}` : STEP[status][0]}</Chip>
);

/** The one label every empty slot shows. */
export const NotPluggedBadge = ({ milestone }: { milestone: Milestone }) => (
  <Chip tone="muted" title="Tính năng này chưa có. Bấm vào sẽ không chạy gì.">{milestone === "later" ? "Chưa cắm, sau M7" : `Chưa cắm, ${milestone}`}</Chip>
);
