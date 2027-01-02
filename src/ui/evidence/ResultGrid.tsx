import type { Cell, ResultView } from "../../core/registry";
import { useT } from "../workbench/text";
import { ConditionChip, MatchChip, OriginChip, ReadBadge, VerdictChip } from "./chips";

export function CellView({ cell }: { cell: Cell | undefined }) {
  const t = useT();
  if (!cell) return <span className="ais-quiet">—</span>;
  switch (cell.kind) {
    case "text": return <span className={cell.quiet ? "ais-quiet" : undefined}>{t(cell.text)}</span>;
    case "verdict": return <VerdictChip verdict={cell.verdict} />;
    case "match": return <MatchChip state={cell.state} />;
    case "condition": return <ConditionChip state={cell.state} />;
    case "origin": return <OriginChip origin={cell.origin} />;
    case "read": return <ReadBadge level={cell.level} pct={cell.coveragePct} />;
    case "count": return <span>{cell.n} <span className="ais-quiet">{t(cell.label)}</span></span>;
  }
}

/** A table drawn from the columns a niche module declares. The workbench knows nothing of niches. */
export function ResultGrid({ view, selectedId, onSelect }: { view: ResultView; selectedId?: string; onSelect: (rowId: string) => void }) {
  const t = useT();
  const template = view.columns.map((c) => c.track).join(" ");
  return (
    <section className="ais-card" aria-label={t(view.title)}>
      <h3>{t(view.title)}</h3>
      <div className="ais-grid-scroll">
        <div className="ais-grid" role="table">
          <div className="ais-grid-row ais-grid-head" role="row" style={{ gridTemplateColumns: template }}>
            {view.columns.map((c) => <div key={c.id} role="columnheader">{t(c.label)}</div>)}
          </div>
          {view.rows.length === 0 ? <div className="ais-quiet ais-grid-empty">{t(view.emptyText)}</div> : null}
          {view.rows.map((r) => (
            <button
              type="button"
              key={r.id}
              role="row"
              className={`ais-grid-row${r.id === selectedId ? " is-selected" : ""}${r.muted ? " is-muted" : ""}`}
              style={{ gridTemplateColumns: template }}
              onClick={() => onSelect(r.id)}
            >
              {view.columns.map((col) => (
                <div key={col.id} role="cell">
                  {col.id === "title" ? (
                    <>
                      <strong>{r.title}</strong>
                      {r.subtitle ? <div className="ais-quiet">{t(r.subtitle)}</div> : null}
                    </>
                  ) : <CellView cell={r.cells[col.id]} />}
                </div>
              ))}
            </button>
          ))}
        </div>
      </div>
      {view.footnote ? <p className="ais-footnote">{t(view.footnote)}</p> : null}
    </section>
  );
}
