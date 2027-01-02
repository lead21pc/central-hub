import { useEffect, useRef, useState } from "react";
import { formatUsd, modelCostUsd } from "../../core/pricing";
import { DEFAULT_CAP_USD } from "../../core/steps/engine";
import { LEGACY_ASK_ESTIMATE } from "../../transforms/catalog";
import { FAILURE_KINDS, FAILURE_LABEL, reportMarkdown, runBaseline, type BaselineRun, type CaseResult, type RunTurn } from "../../measure/baseline";
import { BASELINE_CASES } from "../../measure/baselineCases";
import type { ProfileChoice } from "../../transforms/legacyAskService";
import { useT } from "../workbench/text";

export const BASELINE_STORAGE_KEY = "ais.baseline.v1";
const KEEP_RUNS = 5;

function loadRuns(storage?: Storage): BaselineRun[] {
  try {
    const raw = JSON.parse(storage?.getItem(BASELINE_STORAGE_KEY) ?? "[]");
    return Array.isArray(raw) ? raw : [];
  } catch {
    return [];
  }
}

function download(name: string, text: string, type: string) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function ResultsTable({ results }: { results: CaseResult[] }) {
  const t = useT();
  return (
    <div className="ais-grid-scroll">
      <table className="ais-table">
        <thead>
          <tr>
            <th>{t("Ca")}</th><th>{t("Thời gian")}</th><th>{t("Chi phí thật")}</th><th>{t("Đọc trọn / một phần / snippet")}</th>
            {FAILURE_KINDS.map((k, i) => <th key={k} title={t(FAILURE_LABEL[k])}>F{i + 1}</th>)}
            <th>{t("Đúng kỳ vọng")}</th>
          </tr>
        </thead>
        <tbody>
          {results.map((r) => (
            <tr key={r.caseId}>
              <td>{r.caseId}{r.error ? <div className="ais-quiet">{t(r.error)}</div> : null}</td>
              <td>{(r.elapsedMs / 1000).toFixed(1)} s</td>
              <td>{r.totalUsd === null ? t("giá chưa biết") : formatUsd(r.totalUsd)}</td>
              <td>{r.reads.full} / {r.reads.partial} / {r.reads.snippetOnly}</td>
              {FAILURE_KINDS.map((k) => {
                const n = r.flags.filter((f) => f.kind === k).length;
                return <td key={k} className={n ? "is-bad" : undefined}>{n}</td>;
              })}
              <td>{r.expectFound === null ? "–" : t(r.expectFound ? "có" : "không")}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/**
 * Baseline of the old pipeline over ten fixed cases. Runs only in the desktop app, with the
 * saved main profile and the key in Windows Credential Manager. Each case stops at the cap.
 */
/** Tokens of one case in the first real baseline (2027-01-02, 10 cases): 742,843 in and 39,882 out in all. */
const TOKENS_PER_CASE = { input: 74_300, output: 4_000 };

export function pickDefaultProfile(profiles: ProfileChoice[]): string | undefined {
  const usable = profiles.filter((p) => p.priced);
  return (usable.find((p) => p.isMain) ?? usable.find((p) => p.model === "gpt-6.1-terra") ?? usable[0])?.id;
}

export function MeasurePanel({ runTurn, listProfiles, storage, appVersion }: { runTurn?: RunTurn; listProfiles?: () => Promise<ProfileChoice[]>; storage?: Storage; appVersion: string }) {
  const t = useT();
  const [profiles, setProfiles] = useState<ProfileChoice[]>([]);
  const [profileId, setProfileId] = useState<string | undefined>(undefined);
  useEffect(() => {
    let alive = true;
    void listProfiles?.().then((list) => { if (alive) { setProfiles(list); setProfileId(pickDefaultProfile(list)); } }).catch(() => {});
    return () => { alive = false; };
  }, [listProfiles]);
  const profile = profiles.find((p) => p.id === profileId);
  const [picked, setPicked] = useState<Set<string>>(() => new Set(BASELINE_CASES.map((c) => c.id)));
  const [runs, setRuns] = useState<BaselineRun[]>(() => loadRuns(storage));
  const [live, setLive] = useState<CaseResult[] | null>(null);
  const [current, setCurrent] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const stopRef = useRef<AbortController | null>(null);
  useEffect(() => () => stopRef.current?.abort(), []);

  const cases = BASELINE_CASES.filter((c) => picked.has(c.id));
  const perCase = profile ? modelCostUsd(profile.model, TOKENS_PER_CASE.input, TOKENS_PER_CASE.output) : null;
  const estimate = cases.length * (perCase ?? LEGACY_ASK_ESTIMATE.usd);
  const shown = live ?? runs[0]?.results ?? [];
  const shownRun: BaselineRun | undefined = live ? undefined : runs[0];

  const start = async () => {
    if (!runTurn || !cases.length) return;
    const stop = new AbortController();
    stopRef.current = stop;
    const startedAt = new Date().toISOString();
    const acc: CaseResult[] = [];
    setLive([]);
    let i = 0;
    setCurrent(cases[0]!.id);
    await runBaseline(cases, runTurn, {
      signal: stop.signal,
      profileId,
      onResult: (r) => { acc.push(r); setLive([...acc]); i++; setCurrent(cases[i]?.id ?? null); },
    });
    const run: BaselineRun = { id: `run_${Date.parse(startedAt).toString(36)}`, startedAt, appVersion, capUsd: DEFAULT_CAP_USD, ...(profile ? { profileName: `${profile.name} · ${profile.model}` } : {}), results: acc };
    const next = [run, ...runs].slice(0, KEEP_RUNS);
    setRuns(next);
    try { storage?.setItem(BASELINE_STORAGE_KEY, JSON.stringify(next)); } catch { /* storage full: the run stays on screen */ }
    setLive(null);
    setCurrent(null);
    stopRef.current = null;
  };

  const report = shownRun ? reportMarkdown(shownRun) : "";
  return (
    <div className="ais-measure">
      <section className="ais-card">
        <h3>{t("Đo baseline pipeline cũ")}</h3>
        <p className="ais-quiet">{t("Chạy 10 ca cố định qua pipeline cũ bằng hồ sơ model đã lưu. Khóa API lấy từ Windows Credential Manager, không cần dán vào đâu. Mỗi ca tự dừng khi chi phí báo về vượt trần.")}</p>
        <ul className="ais-measure-cases">
          {BASELINE_CASES.map((c) => (
            <li key={c.id}>
              <label>
                <input type="checkbox" checked={picked.has(c.id)} disabled={!!current}
                  onChange={(e) => setPicked((p) => { const n = new Set(p); if (e.target.checked) n.add(c.id); else n.delete(c.id); return n; })} />
                <strong>{c.id}</strong> <span className="ais-chip ais-chip-muted">{c.niche}</span>
                {current === c.id ? <span className="ais-chip ais-chip-info">{t("Đang chạy")}</span> : null}
              </label>
              <div>{c.question}</div>
              <div className="ais-quiet">{t(c.probes)}</div>
            </li>
          ))}
        </ul>
        <div className="ais-row-gap">
          <label className="ais-row-gap">
            <span>{t("Hồ sơ model")}</span>
            <select aria-label={t("Hồ sơ model")} value={profileId ?? ""} disabled={!!current || !profiles.length} onChange={(e) => setProfileId(e.target.value || undefined)}>
              {!profiles.length ? <option value="">{t("Chưa đọc được hồ sơ")}</option> : null}
              {profiles.map((p) => (
                <option key={p.id} value={p.id} disabled={!p.priced}>
                  {p.name} · {p.model}{p.priced ? "" : ` (${t(p.kind === "openai-compatible" ? "chưa có giá" : "CLI, không áp được trần")})`}
                </option>
              ))}
            </select>
          </label>
        </div>
        <p className="ais-quiet">{t("Chỉ chạy bằng hồ sơ API có giá trong bảng giá. Hồ sơ CLI dùng hạn mức gói thuê bao và không báo giá theo token, nên trần $1 không áp được.")}</p>
        <div className="ais-row-gap">
          <span>{t("Ước tính")}: {cases.length} × {formatUsd(perCase ?? LEGACY_ASK_ESTIMATE.usd)} = {formatUsd(estimate)}</span>
          <span className="ais-quiet">· {t("trần mỗi ca")} {formatUsd(DEFAULT_CAP_USD)} · {t("thêm khoảng 4 truy vấn Brave mỗi ca")}</span>
        </div>
        <div className="ais-row-gap ais-measure-actions">
          {current ? (
            <button type="button" className="ais-btn-ghost" onClick={() => stopRef.current?.abort()}>{t("Dừng sau ca này")}</button>
          ) : (
            <button type="button" className="ais-btn" disabled={!runTurn || !cases.length || !profile?.priced} onClick={() => void start()}>
              {t("Duyệt và chạy")} {cases.length} {t("ca")}
            </button>
          )}
          {!runTurn ? <span className="ais-quiet">{t("Chỉ chạy được trong ứng dụng desktop.")}</span> : null}
        </div>
      </section>
      {shown.length ? (
        <section className="ais-card">
          <h3>{live ? t("Kết quả đang chạy") : `${t("Lần đo gần nhất")} · ${shownRun?.startedAt ?? ""}`}</h3>
          {shownRun?.profileName ? <p className="ais-quiet">{t("Hồ sơ model")}: {shownRun.profileName}</p> : null}
          {shown.length && shown.every((r) => r.totalUsd === null) ? <p className="ais-footnote">{t("Model của lần đo này không có giá theo token, nên không tính được chi phí và trần không áp được.")}</p> : null}
          <ResultsTable results={shown} />
          <p className="ais-footnote">{FAILURE_KINDS.map((k, i) => `F${i + 1}: ${t(FAILURE_LABEL[k])}`).join(" · ")}</p>
          <p className="ais-footnote">{t("Các lỗi được đếm bằng mã trên trace của từng lượt. Báo cáo ghi rõ từng cờ để bạn kiểm tay. Báo cáo có cả câu trả lời: xem lại trước khi chia sẻ.")}</p>
          {shownRun ? (
            <div className="ais-row-gap">
              <button type="button" className="ais-btn-ghost" onClick={() => { void navigator.clipboard?.writeText(report).then(() => setCopied(true)); }}>{t(copied ? "Đã sao chép" : "Sao chép báo cáo")}</button>
              <button type="button" className="ais-btn-ghost" onClick={() => download(`ais-baseline-${shownRun.id}.md`, report, "text/markdown")}>{t("Tải .md")}</button>
              <button type="button" className="ais-btn-ghost" onClick={() => download(`ais-baseline-${shownRun.id}.json`, JSON.stringify(shownRun, null, 2), "application/json")}>{t("Tải .json")}</button>
            </div>
          ) : null}
        </section>
      ) : null}
    </div>
  );
}
