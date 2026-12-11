import { aggregateUsage, budgetStatus, DEFAULT_LOCAL_BUDGET, type UsageLedger } from "../hub/usageLedger";
import type { ProviderProfile } from "../hub/types";
import { useUiText } from "./i18n";

export function UsagePanel({ ledger, profiles, sessionId, error, available, onRetry }: {
  ledger: UsageLedger; profiles: ProviderProfile[]; sessionId: string; error: string | null; available: boolean; onRetry: () => void;
}) {
  const { t } = useUiText();
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const fmt = (records: UsageLedger["records"], start = 0) => {
    if (!available) return `? · ${t("unknown")}`;
    const a = aggregateUsage(records, !!ledger.incompleteBefore && start <= Date.parse(ledger.incompleteBefore));
    return `${a.hasKnown ? a.knownUsed.toLocaleString() : "?"} · ${t(a.completeness)}`;
  };
  return <details className="usage-panel">
    <summary>{t("Usage & local budgets")}{error ? ` · ${t("Accounting unavailable or not saved")}` : ""}</summary>
    <p>{t("Observed usage only; provider quota is unavailable.")}</p>
    {error && <div role="alert">{t("Usage accounting was not persisted")}: {error} <button className="btn btn-sm" onClick={onRetry}>{t("Retry accounting")}</button></div>}
    <div>{t("Current session")}: {fmt(ledger.records.filter((r) => r.sessionId === sessionId))}</div>
    <div>{t("Today")}: {fmt(ledger.records.filter((r) => Date.parse(r.timestamp) >= today), today)}</div>
    {profiles.map((profile) => {
      const s = budgetStatus(profile, ledger, now);
      return <div className="usage-profile" key={profile.id}>
        <strong>{profile.name}</strong> · {t("Known usage")}: {available ? s.knownUsed.toLocaleString() : "?"} · {t("Coverage")}: {t(available ? s.completeness : "unknown")}
        <div>{t("All recorded usage")}: {fmt(ledger.records.filter((r) => r.profileId === profile.id))}</div>
        <div>{t("Budget cycle")}: {t(s.budget.cycle)} · {s.start.toLocaleString()}</div>
        <div>{t("Local budget")}: {s.budget.enabled ? s.budget.tokenBudget?.toLocaleString() ?? "?" : t("Disabled")}
          {s.budget.enabled && <> · {t("Known remaining")}: {available && s.remaining !== undefined ? `${s.completeness !== "complete" ? "≤ " : ""}${s.remaining.toLocaleString()}` : t("Cannot determine; enforcement unavailable")}</>}
        </div>
        {(!available || s.completeness !== "complete") && <div className="usage-warning">{t("Incomplete accounting; known usage is a lower bound.")}</div>}
        {available && s.warn && <div className="usage-warning" role="alert">{t("Local budget warning: known remaining ≤ 20%")}{s.blocked ? ` · ${t("Hard block enabled")}` : ""}</div>}
      </div>;
    })}
  </details>;
}

export function BudgetFields({ profile, onChange }: { profile: ProviderProfile; onChange: (next: ProviderProfile) => void }) {
  const { t } = useUiText();
  const b = { ...DEFAULT_LOCAL_BUDGET, ...profile.localBudget };
  const update = (patch: Partial<typeof b>) => onChange({ ...profile, localBudget: { ...b, ...patch } });
  return <div className="section-card">
    <h4>{t("Local token budget")}</h4>
    <p>{t("Observed usage only; provider quota is unavailable.")}</p>
    <label><input type="checkbox" checked={b.enabled} onChange={(e) => update({ enabled: e.target.checked })} /> {t("Enable local budget")}</label>
    <div className="field-row">
      <label>{t("Token budget")} <input aria-label={t("Token budget")} type="number" min="1" value={b.tokenBudget ?? ""} onChange={(e) => update({ tokenBudget: e.target.value ? Number(e.target.value) : null })} /></label>
      <label>{t("Budget cycle")} <select value={b.cycle} onChange={(e) => update({ cycle: e.target.value as typeof b.cycle })}>
        <option value="daily">{t("daily")}</option><option value="monthly">{t("monthly")}</option><option value="manual">{t("manual")}</option>
      </select></label>
      {b.cycle === "manual" && <button type="button" className="btn btn-sm" onClick={() => update({ manualResetAt: new Date().toISOString() })}>{t("Reset cycle on save")}</button>}
    </div>
    <p>{t("Warning at 20% known remaining. Incomplete accounting remains visible.")}</p>
    <label><input type="checkbox" checked={b.hardBlockEnabled} onChange={(e) => update({ hardBlockEnabled: e.target.checked })} /> {t("Hard block before dispatch")}</label>
    <select aria-label={t("Block threshold")} value={b.blockRemainingPercent} onChange={(e) => update({ blockRemainingPercent: Number(e.target.value) })}>
      <option value="20">20%</option><option value="0">0%</option>
    </select>
  </div>;
}
