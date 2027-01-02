import { displayVerdict, validateCase } from "../../core/evidence";
import { formatUsd } from "../../core/pricing";
import type { Registry } from "../../core/registry";
import { transformPlugged } from "../../core/registry";
import type { Case, EntityRef } from "../../core/types";
import { MatchChip, NotPluggedBadge, OriginChip, VerdictChip } from "../evidence/chips";
import { QuoteView, SourceLine } from "../evidence/QuoteView";

function Evidence({ c, entity }: { c: Case; entity: EntityRef }) {
  if (entity.kind === "claim") {
    const claim = c.claims.find((x) => x.id === entity.id);
    if (!claim) return null;
    return (
      <>
        <div className="ais-row-gap"><VerdictChip verdict={displayVerdict(c, claim)} /></div>
        <h4>{claim.text}</h4>
        {claim.quoteIds.map((q) => <QuoteView key={q} c={c} quoteId={q} />)}
        {claim.quoteIds.length === 0 ? <p className="ais-quiet">Chưa có đoạn trích nguyên văn, nên chưa có phán quyết ĐÚNG hay SAI.</p> : null}
        {(claim.readIds ?? []).map((r) => <SourceLine key={r} c={c} readId={r} />)}
        {claim.note ? <p>{claim.note}</p> : null}
      </>
    );
  }
  if (entity.kind === "candidate") {
    const k = c.candidates.find((x) => x.id === entity.id);
    if (!k) return null;
    const matches = c.matches.filter((m) => m.candidateId === k.id);
    return (
      <>
        <div className="ais-row-gap"><OriginChip origin={k.origin} /></div>
        <h4>{k.name}</h4>
        <p className="ais-quiet">{k.summary}</p>
        {k.origin === "MODEL_RECALL" ? <p>Model tự nhớ ra ứng viên này. Chưa đọc trang nào về nó, nên không ô nào được tính là khớp hay mâu thuẫn.</p> : null}
        {c.clues.map((clue) => {
          const m = matches.find((x) => x.clueId === clue.id);
          return (
            <div key={clue.id} className="ais-evidence-item">
              <div className="ais-row-gap"><MatchChip state={m?.state ?? (clue.role === "context" ? "context" : "unknown")} /> <span>{clue.text}</span></div>
              {m?.quoteIds.map((q) => <QuoteView key={q} c={c} quoteId={q} />)}
              {m?.note ? <p className="ais-quiet">{m.note}</p> : null}
            </div>
          );
        })}
      </>
    );
  }
  if (entity.kind === "offer") {
    const o = c.offers.find((x) => x.id === entity.id);
    if (!o) return null;
    return (
      <>
        <h4>{o.title}</h4>
        <p className="ais-quiet">{o.seller}</p>
        {o.price ? <QuoteView c={c} quoteId={o.price.quoteId} /> : <p className="ais-quiet">Chưa có giá: giá chỉ hiện khi có đoạn trích từ trang người bán.</p>}
        {c.taskSpec.conditions.map((k) => (
          <div key={k.id} className="ais-evidence-item">
            <strong>{k.text} · {k.strength}</strong>
            {o.conditions[k.id]?.quoteId ? <QuoteView c={c} quoteId={o.conditions[k.id]!.quoteId!} /> : null}
            {o.conditions[k.id]?.note ? <p className="ais-quiet">{o.conditions[k.id]!.note}</p> : null}
          </div>
        ))}
      </>
    );
  }
  return <p className="ais-quiet">{c.taskSpec.objective}</p>;
}

export function DetailsPane(props: { c: Case; entity: EntityRef; registry: Registry; onQueue: (transformId: string) => void }) {
  const { c, entity, registry, onQueue } = props;
  const suggestions = registry.suggestionsFor(entity, c.niche);
  const violations = validateCase(c).filter((v) => v.entityId === entity.id || v.entityId.startsWith(`${entity.id}:`));
  return (
    <aside className="ais-details" aria-label="Chi tiết">
      <div className="ais-pane-title">Chi tiết</div>
      <Evidence c={c} entity={entity} />
      {violations.length ? (
        <div className="ais-violation" role="alert">
          {violations.map((v, i) => <div key={i}>Vi phạm luật {v.rule}: {v.message}</div>)}
        </div>
      ) : null}
      <div className="ais-pane-title">Bước có thể chạy từ đây</div>
      <ul className="ais-transform-list">
        {suggestions.map((t) => (
          <li key={t.id}>
            <button type="button" onClick={() => onQueue(t.id)} title={t.description}>
              <span>{t.label}</span>
              <span className="ais-quiet">
                {t.estimate(c, [entity]).unknown ? "giá chưa biết" : formatUsd(t.estimate(c, [entity]).usd)}
                {t.thirdParty ? ` · trả phí: ${t.thirdParty}` : ""}
              </span>
              {transformPlugged(t) ? null : <NotPluggedBadge milestone={t.milestone} />}
            </button>
          </li>
        ))}
      </ul>
    </aside>
  );
}
