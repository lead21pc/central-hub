import { useState } from "react";
import { formatUsd } from "../../core/pricing";
import type { NextStep } from "../../transforms/aisLoop";
import { committedUsd } from "../../core/steps/engine";
import type { Case } from "../../core/types";
import { StepStatusChip } from "../evidence/chips";
import { useT } from "./text";

export function CostMeter({ c, capUsd, onNewTurn }: { c: Case; capUsd: number; onNewTurn: () => void }) {
  const t = useT();
  const used = committedUsd(c);
  const pct = Math.min(100, (used / capUsd) * 100);
  return (
    <div className="ais-meter" aria-label={t("Chi phí lượt này")}>
      <span>{t("Lượt {0} · đã duyệt {1} / trần {2}").replace("{0}", String(c.turn)).replace("{1}", formatUsd(used)).replace("{2}", formatUsd(capUsd))}</span>
      <span className="ais-meter-bar"><span style={{ width: `${pct}%` }} className={pct >= 80 ? "is-high" : undefined} /></span>
      <button type="button" className="ais-btn-ghost" onClick={onNewTurn}>{t("Lượt mới")}</button>
    </div>
  );
}

export function StepQueue(props: { c: Case; onApprove: (id: string) => void; onSkip: (id: string) => void; next?: NextStep | null; onProposeNext?: () => void }) {
  const { c, onApprove, onSkip, next, onProposeNext } = props;
  const t = useT();
  // A step that calls a paid third-party service asks once more before it runs.
  const [confirming, setConfirming] = useState<string | null>(null);
  const steps = [...c.steps].reverse();
  return (
    <section className="ais-card ais-queue" aria-label={t("Hàng đợi bước")}>
      <h3>{t("Hàng đợi bước")}</h3>
      {next && onProposeNext ? (
        <div className="ais-row-gap ais-next-step">
          <button type="button" className="ais-btn-ghost" onClick={onProposeNext}>{t("Đề xuất bước tiếp theo")}</button>
          <span className="ais-quiet">{t(next.why)}</span>
        </div>
      ) : null}
      {steps.length === 0 ? <p className="ais-quiet">{t("Chưa có bước nào. Chọn một dòng rồi thêm bước từ ô Chi tiết.")}</p> : null}
      <ol>
        {steps.map((s) => (
          <li key={s.id} className={`ais-step is-${s.status}`}>
            <div className="ais-step-main">
              <StepStatusChip status={s.status} milestone={s.pluggedIn} />
              <span className="ais-step-label">{t(s.label)}</span>
              <span className="ais-quiet">{t("lượt")} {s.turn}</span>
            </div>
            <div className="ais-step-cost">
              {s.estimate.unknown ? t("giá chưa biết") : `${t("ước")} ${formatUsd(s.estimate.usd)}`}
              {s.actualUsd !== undefined ? <strong> · {t("thật")} {formatUsd(s.actualUsd)}</strong> : null}
              <span className="ais-quiet"> · {t(s.estimate.basis)}{s.estimate.thirdParty ? ` · ${t("trả phí")}: ${s.estimate.thirdParty}` : ""}</span>
              {s.actualBasis && s.actualBasis !== s.estimate.basis ? <div className="ais-quiet">{t("Chi phí thật")}: {t(s.actualBasis)}</div> : null}
            </div>
            {s.log.length ? <div className="ais-quiet ais-step-log">{t(s.log.at(-1) ?? "")}</div> : null}
            {(s.status === "proposed" || s.status === "blocked_by_cap") && confirming === s.id ? (
              <div className="ais-step-actions ais-paid-confirm" role="alertdialog" aria-label={t("Xác nhận dịch vụ trả phí")}>
                <span>{t("Bước này gọi {0}, dịch vụ trả phí, ước {1}. Chạy?").replace("{0}", s.estimate.thirdParty ?? "").replace("{1}", formatUsd(s.estimate.usd))}</span>
                <button type="button" className="ais-btn" onClick={() => { setConfirming(null); onApprove(s.id); }}>{t("Xác nhận trả phí và chạy")}</button>
                <button type="button" className="ais-btn-ghost" onClick={() => setConfirming(null)}>{t("Thôi")}</button>
              </div>
            ) : s.status === "proposed" || s.status === "blocked_by_cap" ? (
              <div className="ais-step-actions">
                <button type="button" className="ais-btn" onClick={() => (s.estimate.thirdParty ? setConfirming(s.id) : onApprove(s.id))}>{t("Duyệt và chạy")}</button>
                <button type="button" className="ais-btn-ghost" onClick={() => onSkip(s.id)}>{t("Bỏ")}</button>
              </div>
            ) : null}
          </li>
        ))}
      </ol>
    </section>
  );
}
