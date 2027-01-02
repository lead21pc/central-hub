import { useState } from "react";
import type { Case, ReadRecord } from "../../core/types";
import { ReadBadge } from "../evidence/chips";
import { QuoteView } from "../evidence/QuoteView";
import { useT } from "./text";

const PURPOSE_LABEL = { search: "tìm", counter: "phản chứng", independent: "nguồn độc lập", channel: "kênh bán" } as const;

export const latestRead = (c: Case, sourceId: string): ReadRecord | undefined => [...c.reads].reverse().find((r) => r.sourceId === sourceId);
const quotableRead = (c: Case, sourceId: string) =>
  [...c.reads].reverse().find((r) => r.sourceId === sourceId && r.how === "app" && !!r.pageHash && (r.level === "full" || r.level === "partial"));

/** Sources of the case with how much of each was read. A pasted URL lands here unread. */
export function SourceBoard({ c, selectedId, onSelect }: { c: Case; selectedId?: string; onSelect: (id: string) => void }) {
  const t = useT();
  return (
    <section className="ais-card" aria-label={t("Nguồn")}>
      <h3>{t("Nguồn")}</h3>
      {c.sources.length === 0 ? <p className="ais-quiet">{t("Chưa có nguồn. Dán một URL vào ô nhập để thêm.")}</p> : null}
      <ul className="ais-sources">
        {c.sources.map((s) => {
          const r = latestRead(c, s.id);
          return (
            <li key={s.id}>
              <button type="button" className={`ais-source-row${selectedId === s.id ? " is-selected" : ""}`} onClick={() => onSelect(s.id)}>
                <span className="ais-source-title">{s.title}</span>
                <span className="ais-quiet">{s.publisher}{s.foundBy ? ` · ${t(PURPOSE_LABEL[s.foundBy.purpose])}` : ""}</span>
                <ReadBadge level={r?.level ?? "none"} pct={r?.coveragePct} />
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/** Details of one source: every read of it, its quotes, and a box to add a quote to check. */
export function SourceDetails({ c, sourceId, onAddQuote }: { c: Case; sourceId: string; onAddQuote?: (sourceId: string, text: string) => void }) {
  const t = useT();
  const [text, setText] = useState("");
  const s = c.sources.find((x) => x.id === sourceId);
  if (!s) return null;
  const reads = c.reads.filter((r) => r.sourceId === s.id);
  const readIds = new Set(reads.map((r) => r.id));
  const quotes = c.quotes.filter((q) => readIds.has(q.readRecordId));
  const canQuote = !!quotableRead(c, s.id) && !!onAddQuote;
  const submit = () => { if (text.trim() && onAddQuote) { onAddQuote(s.id, text); setText(""); } };
  return (
    <>
      <h4><a href={s.url} target="_blank" rel="noreferrer">{s.title}</a></h4>
      <p className="ais-quiet">{s.publisher}</p>
      {s.foundBy ? <p className="ais-quiet">{t("Tìm thấy qua truy vấn")}: {s.foundBy.query}</p> : null}
      {s.snippet ? (
        <div className="ais-evidence-item">
          <div className="ais-quiet">{t("Snippet của kết quả tìm, chưa phải trang đã đọc:")}</div>
          <div>{s.snippet}</div>
        </div>
      ) : null}
      <div className="ais-pane-title">{t("Các lần đọc")}</div>
      {reads.length === 0 ? <p className="ais-quiet">{t("Chưa đọc. Chạy bước Đọc trọn trang.")}</p> : null}
      {reads.map((r) => (
        <div key={r.id} className="ais-evidence-item">
          <div className="ais-row-gap"><ReadBadge level={r.level} pct={r.coveragePct} /><span className="ais-quiet">{r.readAt}</span></div>
          {r.pageHash ? <div className="ais-quiet">sha-256 {r.pageHash.slice(0, 12)}…{r.pageChars !== undefined ? ` · ${r.pageChars} ${t("ký tự")}` : ""}</div> : null}
          {r.note ? <div className="ais-quiet">{t(r.note)}</div> : null}
          {(c.modelReads ?? []).filter((m) => m.pageHash && m.pageHash === r.pageHash).map((m) => (
            <div key={m.id} className="ais-quiet">{t("Đã gửi cho model {0}/{1} phần ({2})").replace("{0}", String(m.chunksSent)).replace("{1}", String(m.chunksTotal)).replace("{2}", m.model)}</div>
          ))}
        </div>
      ))}
      {quotes.length ? <div className="ais-pane-title">{t("Đoạn trích")}</div> : null}
      {quotes.map((q) => <QuoteView key={q.id} c={c} quoteId={q.id} />)}
      {canQuote ? (
        <div className="ais-quote-add">
          <textarea aria-label={t("Đoạn trích cần kiểm")} value={text} placeholder={t("Dán đoạn trích nguyên văn để kiểm…")} onChange={(e) => setText(e.target.value)} rows={3} />
          <button type="button" className="ais-btn-ghost" onClick={submit}>{t("Thêm đoạn trích")}</button>
        </div>
      ) : null}
    </>
  );
}
