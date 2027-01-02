import { quoteContext } from "../../core/evidence";
import type { Case } from "../../core/types";
import { useT } from "../workbench/text";
import { ReadBadge } from "./chips";

export function SourceLine({ c, readId }: { c: Case; readId: string }) {
  const t = useT();
  const read = c.reads.find((r) => r.id === readId);
  const source = read ? c.sources.find((s) => s.id === read.sourceId) : undefined;
  if (!read || !source) return <div className="ais-quiet">{t("Nguồn không còn trong hồ sơ.")}</div>;
  return (
    <div className="ais-source-line">
      <a href={source.url} target="_blank" rel="noreferrer">{source.title}</a>
      <span className="ais-quiet"> · {source.publisher} · {t(authorityLabel(source.authority))}</span>
      <ReadBadge level={read.level} pct={read.coveragePct} />
      {read.note ? <div className="ais-quiet">{t(read.note)}</div> : null}
    </div>
  );
}

const authorityLabel = (a: string) => ({ primary: "nguồn gốc", secondary: "nguồn thứ cấp", community: "cộng đồng", unknown: "chưa rõ thẩm quyền" } as Record<string, string>)[a] ?? a;

export function QuoteView({ c, quoteId }: { c: Case; quoteId: string }) {
  const t = useT();
  const { quote, read } = quoteContext(c, quoteId);
  if (!quote) return <div className="ais-quiet">{quoteId}: {t("Nguồn không còn trong hồ sơ.")}</div>;
  return (
    <figure className="ais-quote">
      <blockquote>“{quote.text}”</blockquote>
      <figcaption>
        {read ? <SourceLine c={c} readId={read.id} /> : null}
        <span className={quote.verified === "verified" ? "ais-chip ais-chip-ok" : quote.verified === "not_found" ? "ais-chip ais-chip-bad" : "ais-quiet"}>
          {t(quote.verified === "verified" ? "Đã kiểm: có trong trang." : quote.verified === "not_found" ? "Không tìm thấy trong trang đã lưu." : "Chưa kiểm bằng mã.")}
        </span>
      </figcaption>
    </figure>
  );
}
