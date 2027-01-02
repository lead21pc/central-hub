import { formatUsd } from "../../core/pricing";
import { committedUsd } from "../../core/steps/engine";
import type { Case } from "../../core/types";
import { StepStatusChip } from "../evidence/chips";

export function CostMeter({ c, capUsd, onNewTurn }: { c: Case; capUsd: number; onNewTurn: () => void }) {
  const used = committedUsd(c);
  const pct = Math.min(100, (used / capUsd) * 100);
  return (
    <div className="ais-meter" aria-label="Chi phí lượt này">
      <span>Lượt {c.turn} · đã duyệt {formatUsd(used)} / trần {formatUsd(capUsd)}</span>
      <span className="ais-meter-bar"><span style={{ width: `${pct}%` }} className={pct >= 80 ? "is-high" : undefined} /></span>
      <button type="button" className="ais-btn-ghost" onClick={onNewTurn}>Lượt mới</button>
    </div>
  );
}

export function StepQueue(props: { c: Case; onApprove: (id: string) => void; onSkip: (id: string) => void }) {
  const { c, onApprove, onSkip } = props;
  const steps = [...c.steps].reverse();
  return (
    <section className="ais-card ais-queue" aria-label="Hàng đợi bước">
      <h3>Hàng đợi bước</h3>
      {steps.length === 0 ? <p className="ais-quiet">Chưa có bước nào. Chọn một dòng rồi thêm bước từ ô Chi tiết.</p> : null}
      <ol>
        {steps.map((s) => (
          <li key={s.id} className={`ais-step is-${s.status}`}>
            <div className="ais-step-main">
              <StepStatusChip status={s.status} milestone={s.pluggedIn} />
              <span className="ais-step-label">{s.label}</span>
              <span className="ais-quiet">lượt {s.turn}</span>
            </div>
            <div className="ais-step-cost">
              {s.actualUsd !== undefined ? `thật ${formatUsd(s.actualUsd)}` : s.estimate.unknown ? "giá chưa biết" : `ước ${formatUsd(s.estimate.usd)}`}
              <span className="ais-quiet"> · {s.estimate.basis}{s.estimate.thirdParty ? ` · trả phí: ${s.estimate.thirdParty}` : ""}</span>
            </div>
            {s.log.length ? <div className="ais-quiet ais-step-log">{s.log.at(-1)}</div> : null}
            {s.status === "proposed" || s.status === "blocked_by_cap" ? (
              <div className="ais-step-actions">
                <button type="button" className="ais-btn" onClick={() => onApprove(s.id)}>Duyệt và chạy</button>
                <button type="button" className="ais-btn-ghost" onClick={() => onSkip(s.id)}>Bỏ</button>
              </div>
            ) : null}
          </li>
        ))}
      </ol>
    </section>
  );
}
