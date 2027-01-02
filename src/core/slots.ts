import type { Registry } from "./registry";
import { adapterPlugged, transformPlugged, verifierPlugged } from "./registry";
import type { CaseStore } from "./store/caseStore";
import type { Milestone } from "./types";

export type SlotState = "plugged" | "sample" | "empty";

export interface Slot {
  id: string;
  label: string;
  kind: "transform" | "source" | "verifier" | "store" | "rules" | "input" | "view" | "estimator";
  milestone: Milestone;
  probe(reg: Registry, store?: CaseStore): SlotState;
}

const t = (id: string) => (reg: Registry): SlotState => {
  const x = reg.transform(id);
  return x && transformPlugged(x) ? "plugged" : "empty";
};
const a = (id: string) => (reg: Registry): SlotState => {
  const x = reg.adapter(id);
  return x && adapterPlugged(x) ? "plugged" : "empty";
};
const v = (id: string) => (reg: Registry): SlotState => {
  const x = reg.verifier(id);
  return x && verifierPlugged(x) ? "plugged" : "empty";
};

/** The 16 places that later milestones fill. The workbench shows each empty one as "chưa cắm, Mx". */
export const SLOTS: Slot[] = [
  { id: "legacy-ask", label: "Hỏi nhanh (pipeline cũ)", kind: "transform", milestone: "M1", probe: t("legacy-ask") },
  { id: "real-cost", label: "Chi phí thật từng bước", kind: "estimator", milestone: "M2", probe: () => "plugged" },
  { id: "read-page", label: "Đọc trang, ghi % đã đọc", kind: "source", milestone: "M2", probe: a("page-reader") },
  { id: "verify-quote", label: "Kiểm đoạn trích", kind: "verifier", milestone: "M2", probe: v("quote-in-page") },
  { id: "brave", label: "Tìm qua Brave", kind: "source", milestone: "M3", probe: a("brave") },
  { id: "ais-loop", label: "Vòng AIS mới", kind: "transform", milestone: "M3", probe: t("brave-search") },
  { id: "counter", label: "Phản chứng, nguồn độc lập", kind: "transform", milestone: "M3", probe: t("find-counterevidence") },
  { id: "sqlite", label: "Lưu bằng SQLite", kind: "store", milestone: "M3", probe: (_r, store) => (store?.kind === "sqlite" ? "plugged" : "empty") },
  { id: "at", label: "Làm rõ yêu cầu (AT)", kind: "transform", milestone: "M4", probe: t("clarify-request") },
  { id: "package-rules", label: "Luật gói Technical, Shopping, Food", kind: "rules", milestone: "M4", probe: t("check-hard-conditions") },
  { id: "clue-ledger", label: "Sổ mảnh nhớ và câu hỏi thu hẹp", kind: "rules", milestone: "M5", probe: t("narrowing-question") },
  { id: "structured", label: "TMDB, Wikidata, Wayback, MusicBrainz", kind: "source", milestone: "M5", probe: t("tmdb-lookup") },
  { id: "image", label: "Thả ảnh, tìm ngược bằng ảnh", kind: "input", milestone: "M6", probe: t("reverse-image") },
  { id: "audio", label: "Thu âm, AcoustID", kind: "input", milestone: "M7", probe: t("acoustid-fingerprint") },
  { id: "hum-beat", label: "Ngân nga, gõ nhịp, beat", kind: "input", milestone: "M7", probe: t("humming-search") },
  { id: "graph", label: "Đồ thị nguồn gốc", kind: "view", milestone: "later", probe: () => "empty" },
];

export function slotById(id: string): Slot {
  const s = SLOTS.find((x) => x.id === id);
  if (!s) throw new Error(`Unknown slot ${id}.`);
  return s;
}
