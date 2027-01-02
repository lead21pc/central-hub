import type { NicheModule, ResultColumn, ResultRow } from "../core/registry";
import type { Case, Offer } from "../core/types";
import { CLAIM_COLUMNS, claimRow } from "./common";

export const verifyModule: NicheModule = {
  id: "verify",
  label: "VERIFY",
  packageLabel: "Technical",
  modes: ["VERIFY"],
  rulesMilestone: "M4",
  preferredTransforms: ["brave-search", "read-page", "extract-findings", "find-counterevidence", "find-independent-source", "verify-quote", "legacy-ask"],
  view: (c) => ({
    title: "Phán quyết theo từng khẳng định",
    columns: [{ id: "title", label: "Khẳng định", track: "minmax(0, 2.2fr)" }, ...CLAIM_COLUMNS],
    rows: c.claims.map((cl) => claimRow(c, cl)),
    emptyText: "Chưa có khẳng định nào.",
    footnote: "ĐÚNG và SAI luôn có đoạn trích từ trang đã đọc. Không tìm thấy thì là CHƯA ĐỦ, không phải SAI.",
  }),
};

export const researchModule: NicheModule = {
  id: "research",
  label: "RESEARCH",
  packageLabel: "Nhiều gói",
  modes: ["RESEARCH"],
  rulesMilestone: "M4",
  preferredTransforms: ["brave-search", "read-page", "extract-findings", "find-counterevidence", "find-independent-source", "legacy-ask"],
  view: (c) => ({
    title: "Câu hỏi con và độ phủ",
    columns: [
      { id: "title", label: "Câu hỏi con", track: "minmax(0, 2fr)" },
      { id: "coverage", label: "Độ phủ", track: "130px" },
      { id: "verdict", label: "Kết luận", track: "112px" },
      { id: "note", label: "Đã biết", track: "minmax(0, 1.6fr)" },
    ],
    rows: c.claims.map((cl) => {
      const base = claimRow(c, cl);
      const reads = new Set([...(cl.readIds ?? []), ...cl.quoteIds.map((q) => c.quotes.find((x) => x.id === q)?.readRecordId).filter(Boolean)]);
      return { ...base, cells: { ...base.cells, coverage: reads.size ? { kind: "count", n: reads.size, label: "trang đã đọc" } : { kind: "text", text: "Chưa tìm", quiet: true } } };
    }),
    emptyText: "Chưa chia câu hỏi con.",
    footnote: "Trang đã đọc mà chưa có đoạn trích nguyên văn thì kết luận vẫn là CHƯA KIỂM.",
  }),
};

function offerView(c: Case, title: string, firstLabel: string, empty: string, footnote: string) {
  const conds = c.taskSpec.conditions;
  const columns: ResultColumn[] = [
    { id: "title", label: firstLabel, track: "minmax(0, 1.6fr)" },
    ...conds.map((k) => ({ id: `cond:${k.id}`, label: `${k.text} · ${k.strength}`, track: "122px" })),
    { id: "price", label: "Giá", track: "120px" },
    { id: "note", label: "Ghi chú", track: "minmax(0, 1fr)" },
  ];
  const rows: ResultRow[] = c.offers.map((o: Offer) => {
    const failedHard = conds.some((k) => k.strength === "HARD" && o.conditions[k.id]?.state === "not_met");
    const cells: ResultRow["cells"] = {
      price: o.price ? { kind: "text", text: `${o.price.amount.toLocaleString("vi-VN")} ${o.price.currency}` } : { kind: "text", text: "Chưa có trích dẫn", quiet: true },
      note: { kind: "text", text: [o.excluded?.reason, ...conds.map((k) => o.conditions[k.id]?.note)].filter(Boolean).join(" "), quiet: !o.excluded },
    };
    conds.forEach((k) => { cells[`cond:${k.id}`] = { kind: "condition", state: o.conditions[k.id]?.state ?? "unknown" }; });
    return { id: o.id, ref: { kind: "offer", id: o.id }, title: o.title, subtitle: o.seller, muted: failedHard || !!o.excluded, cells };
  });
  return { title, columns, rows, emptyText: empty, footnote };
}

export const shoppingModule: NicheModule = {
  id: "shopping",
  label: "SHOPPING",
  packageLabel: "Shopping",
  modes: ["RESEARCH", "EXPLORE", "IDENTIFY"],
  rulesMilestone: "M4",
  preferredTransforms: ["check-hard-conditions", "cover-channels", "read-page", "reverse-image", "legacy-ask"],
  view: (c) => offerView(c, "Offer theo điều kiện", "Sản phẩm · người bán", "Chưa có Offer nào.", "Mục vi phạm một điều kiện HARD bị làm mờ và giữ lại kèm lý do. Giá chỉ hiện khi có đoạn trích từ trang người bán."),
};

export const foodModule: NicheModule = {
  id: "food",
  label: "FOOD",
  packageLabel: "Food",
  modes: ["EXPLORE", "RESEARCH", "IDENTIFY"],
  rulesMilestone: "M4",
  preferredTransforms: ["check-hard-conditions", "read-page", "reverse-image", "legacy-ask"],
  view: (c) => offerView(c, "Quán và món theo điều kiện", "Quán · món", "Chưa có quán nào.", "Dị ứng là điều kiện HARD: món chưa rõ thành phần không vào tập an toàn."),
};

function identifyView(c: Case) {
  const columns: ResultColumn[] = [
    { id: "title", label: "Ứng viên", track: "minmax(0, 1.5fr)" },
    { id: "origin", label: "Nguồn sinh", track: "118px" },
    ...c.clues.map((k) => ({ id: `clue:${k.id}`, label: k.text, track: "minmax(92px, 1fr)" })),
  ];
  const rows: ResultRow[] = c.candidates.map((k) => {
    const cells: ResultRow["cells"] = { origin: { kind: "origin", origin: k.origin } };
    c.clues.forEach((clue) => {
      const m = c.matches.find((x) => x.candidateId === k.id && x.clueId === clue.id);
      cells[`clue:${clue.id}`] = { kind: "match", state: m?.state ?? (clue.role === "context" ? "context" : "unknown") };
    });
    return { id: k.id, ref: { kind: "candidate", id: k.id }, title: k.name, subtitle: k.summary, muted: k.status === "REJECTED_BY_USER" || k.status === "excluded", cells };
  });
  return {
    title: "Ứng viên × mảnh nhớ",
    columns,
    rows,
    emptyText: "Chưa có ứng viên.",
    footnote: "Mảnh bối cảnh (nơi, lúc bạn xem) không dùng để loại ứng viên. Ứng viên MODEL_RECALL chưa có ô nào được tính.",
  };
}

export const movieModule: NicheModule = {
  id: "movie",
  label: "MOVIE",
  packageLabel: "Media · Movie",
  modes: ["IDENTIFY"],
  rulesMilestone: "M5",
  preferredTransforms: ["tmdb-lookup", "wikidata-query", "wayback-schedule", "narrowing-question", "generate-image", "legacy-ask"],
  view: identifyView,
};

export const musicModule: NicheModule = {
  id: "music",
  label: "MUSIC",
  packageLabel: "Media · Music",
  modes: ["IDENTIFY"],
  rulesMilestone: "M5",
  preferredTransforms: ["acoustid-fingerprint", "humming-search", "beat-tempo", "transcribe-lyrics", "musicbrainz-lookup", "legacy-ask"],
  view: (c) => ({ ...identifyView(c), emptyText: "Chưa có ứng viên. Tìm theo âm thanh cắm ở M7." }),
};

export const NICHE_MODULES: NicheModule[] = [verifyModule, researchModule, shoppingModule, foodModule, movieModule, musicModule];
