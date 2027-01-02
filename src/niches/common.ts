import { displayVerdict, independentOrigins, quoteContext } from "../core/evidence";
import type { Cell, ResultColumn, ResultRow } from "../core/registry";
import type { Case, Claim } from "../core/types";

export function readCell(c: Case, claim: Claim): Cell {
  const firstQuote = claim.quoteIds[0];
  const readId = firstQuote ? quoteContext(c, firstQuote).read?.id : claim.readIds?.[0];
  const read = readId ? c.reads.find((r) => r.id === readId) : undefined;
  return read ? { kind: "read", level: read.level, coveragePct: read.coveragePct } : { kind: "read", level: "none" };
}

export function claimRow(c: Case, claim: Claim): ResultRow {
  return {
    id: claim.id,
    ref: { kind: "claim", id: claim.id },
    title: claim.text,
    ...(claim.origin === "finding" ? { subtitle: claim.stance ? (claim.stance.relation === "supports" ? "Finding ủng hộ {0}" : "Finding phản bác {0}").replace("{0}", claim.stance.claimId) : "Finding đọc được trong trang" } : {}),
    cells: {
      verdict: { kind: "verdict", verdict: displayVerdict(c, claim) },
      origins: { kind: "count", n: independentOrigins(c, claim.quoteIds), label: "nguồn độc lập" },
      read: readCell(c, claim),
      note: { kind: "text", text: claim.note ?? "", quiet: true },
    },
  };
}

export const CLAIM_COLUMNS: ResultColumn[] = [
  { id: "verdict", label: "Phán quyết", track: "112px" },
  { id: "origins", label: "Nguồn độc lập", track: "110px" },
  { id: "read", label: "Đã đọc", track: "120px" },
  { id: "note", label: "Ghi chú", track: "minmax(0, 1.4fr)" },
];

