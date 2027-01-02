import { useState } from "react";
import type { PageSearchHit, PageStore } from "../../core/read/pageStore";
import { useT } from "./text";

/**
 * Search the text of every page the app has stored, across cases (SQLite FTS5). A hit is a page
 * read before; adding it to this case makes it a source that still needs a read step here.
 */
export function PageSearch({ pages, onAdd }: { pages?: PageStore; onAdd: (url: string) => void }) {
  const t = useT();
  const [q, setQ] = useState("");
  const [hits, setHits] = useState<PageSearchHit[] | null>(null);
  const [error, setError] = useState("");
  if (!pages?.search) return null;
  const run = async () => {
    if (!q.trim()) return;
    setError("");
    try { setHits(await pages.search!(q, 20)); } catch (e) { setError(e instanceof Error ? e.message : String(e)); setHits(null); }
  };
  return (
    <section className="ais-card" aria-label={t("Tìm trong trang đã lưu")}>
      <h3>{t("Tìm trong trang đã lưu")}</h3>
      <div className="ais-row-gap">
        <input aria-label={t("Từ cần tìm")} value={q} placeholder={t("Từ có trong trang đã đọc…")} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") void run(); }} />
        <button type="button" className="ais-btn-ghost" onClick={() => void run()}>{t("Tìm")}</button>
      </div>
      {error ? <p className="ais-violation">{error}</p> : null}
      {hits && !hits.length ? <p className="ais-quiet">{t("Không trang đã lưu nào có các từ này.")}</p> : null}
      <ul className="ais-sources">
        {(hits ?? []).map((h) => (
          <li key={h.hash} className="ais-evidence-item">
            <div className="ais-quiet">{h.url || `sha-256 ${h.hash.slice(0, 12)}…`}</div>
            <div>{h.snippet}</div>
            {h.url ? <button type="button" className="ais-btn-ghost" onClick={() => onAdd(h.url)}>{t("Thêm làm nguồn")}</button> : null}
          </li>
        ))}
      </ul>
    </section>
  );
}
