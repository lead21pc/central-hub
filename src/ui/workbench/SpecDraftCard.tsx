import type { Case, Condition } from "../../core/types";
import { useT } from "./text";

function checkLabel(k: Condition, t: (s: string) => string): string {
  const c = k.check;
  if (c?.kind === "max_price") return `${t("tối đa")} ${c.amount.toLocaleString("vi-VN")} ${c.currency}`;
  if (c?.kind === "excludes") return `${t("loại nếu trang có")}: ${c.terms.join(", ")}`;
  return t("cần trích dẫn");
}

/** AT's TaskSpec draft, shown until you approve or dismiss it. Nothing in it applies before you approve. */
export function SpecDraftCard({ c, onApprove, onDismiss }: { c: Case; onApprove: () => void; onDismiss: () => void }) {
  const t = useT();
  const d = c.specDraft;
  if (!d) return null;
  const s = d.spec;
  return (
    <section className="ais-card" aria-label={t("TaskSpec AT đề xuất")}>
      <h3>{t("TaskSpec AT đề xuất")}</h3>
      <div className="ais-row-gap">
        <span className="ais-chip ais-chip-info">{s.mode}</span>
        <span className="ais-chip ais-chip-muted">{t("Gói")}: {s.niche}</span>
        <span className="ais-chip ais-chip-muted">{s.depth}</span>
        <span className="ais-quiet">{t("Chưa áp dụng cho đến khi bạn duyệt.")}</span>
      </div>
      <p className="ais-objective">{s.objective}</p>
      {d.nicheNote ? <p className="ais-quiet">{t(d.nicheNote)}</p> : null}
      {d.claims.length ? (
        <>
          <div className="ais-quiet">{t(s.niche === "research" ? "Câu hỏi con sẽ thêm" : "Khẳng định sẽ kiểm")}</div>
          <ul>{d.claims.map((x) => <li key={x}>{x}</li>)}</ul>
        </>
      ) : null}
      {s.conditions.length ? (
        <>
          <div className="ais-quiet">{t("Điều kiện, theo thứ tự ưu tiên")}</div>
          <ul>
            {s.priorityOrder.map((id) => s.conditions.find((k) => k.id === id)).filter((k): k is Condition => !!k).map((k) => (
              <li key={k.id}><span className={`ais-chip ${k.strength === "HARD" ? "ais-chip-warn" : "ais-chip-muted"}`}>{k.strength}</span> {k.text} <span className="ais-quiet">· {checkLabel(k, t)}</span></li>
            ))}
          </ul>
        </>
      ) : null}
      {s.missing?.length ? (
        <>
          <div className="ais-quiet">{t("Còn thiếu, nên trả lời trước khi tìm")}</div>
          <ul>{s.missing.map((f) => <li key={f.id}><strong>{t(f.label)}</strong>: {t(f.question)}</li>)}</ul>
        </>
      ) : null}
      <div className="ais-row-gap">
        <button type="button" className="ais-btn" onClick={onApprove}>{t("Duyệt TaskSpec")}</button>
        <button type="button" className="ais-btn-ghost" onClick={onDismiss}>{t("Bỏ bản nháp")}</button>
      </div>
    </section>
  );
}
