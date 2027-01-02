import { useUiText } from "./i18n";
import { useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import type { TokenUsage } from "../adapters/types";
import type { AisReadLevel } from "../ais/types";
import { isCurrentTurnTrace, type CurrentTurnTrace, type TurnTrace } from "../hub/types";
import { validateExternalUrl } from "../hub/chatInteraction";
import {
  buildTraceDetailModel,
  buildLegacyTraceDetailModel,
  buildTraceSummary,
  formatFallbackPhase,
  type SummaryTone,
} from "./traceSummary";

interface Props {
  trace: TurnTrace;
  onOpenExternalLink?: (rawHref: string) => void;
}

export function TraceSourceLink({
  url,
  label,
  onOpenExternalLink,
}: {
  url: string;
  label: string;
  onOpenExternalLink?: (rawHref: string) => void;
}) {
  const safeCheck = validateExternalUrl(url);
  if (!safeCheck.ok) {
    return (
      <span className="trace-unsafe-link" title={safeCheck.error}>
        {label}
      </span>
    );
  }
  return (
    <a
      href={safeCheck.url}
      rel="noopener noreferrer"
      onClick={(e) => {
        e.preventDefault();
        onOpenExternalLink?.(safeCheck.url);
      }}
    >
      {label}
    </a>
  );
}

function formatUsage(u?: TokenUsage): string {
  if (!u) return "không có dữ liệu";
  const cached = (u.cachedTokens ? `, cached ${u.cachedTokens.toLocaleString("en-US")}` : "")
    + (u.cacheWriteTokens ? `, cache write ${u.cacheWriteTokens.toLocaleString("en-US")}` : "");
  return `in ${u.inputTokens.toLocaleString("en-US")} · out ${u.outputTokens.toLocaleString("en-US")} · tổng ${u.totalTokens.toLocaleString("en-US")}${cached}`;
}

function toneClass(tone: SummaryTone): string {
  switch (tone) {
    case "ok":
      return "chip-ok";
    case "warn":
      return "chip-warn";
    case "err":
      return "chip-err";
    case "info":
      return "chip-info";
    case "muted":
    default:
      return "chip-muted";
  }
}

/** A page that was cut is "partly read" with its share, never "page read". */
function sourceReadText(
  source: { readLevel: AisReadLevel; coveragePct?: number | null; error?: string },
  t: ReturnType<typeof useUiText>["t"],
  owned: ReturnType<typeof useUiText>["owned"],
): string {
  if (source.readLevel === "extracted_page") {
    if (source.coveragePct === null) return t("Đọc một phần, không rõ %");
    if (source.coveragePct !== undefined && source.coveragePct < 100) return t("Đọc một phần {0}%", String(Math.floor(source.coveragePct)));
    if (source.coveragePct === undefined && /truncated/i.test(source.error ?? "")) return t("Đọc một phần, không rõ %");
  }
  return owned(readLevelLabel(source.readLevel));
}

function readLevelLabel(level: AisReadLevel): string {
  switch (level) {
    case "extracted_page":
      return "Đã đọc trang";
    case "verified_cli_read":
      return "Đã đọc (CLI)";
    case "search_snippet_only":
      return "Chỉ snippet";
    case "cli_search_hit":
      return "Hit tìm kiếm (chưa đọc)";
    case "fetch_failed":
      return "Lỗi tải";
    case "model_self_reported":
      return "Model tự nêu (chưa xác minh)";
    case "cli_observed":
      return "Nguồn CLI";
  }
}

export function TracePanel({ trace, onOpenExternalLink }: Props) {
  const { t, owned } = useUiText();
  const [open, setOpen] = useState(false);
  const summary = buildTraceSummary(trace);
  const legacy = isCurrentTurnTrace(trace) ? null : trace;

  return (
    <div className="trace-box">
      <button
        type="button"
        className="trace-toggle"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        <div className="trace-summary-bar">
          <span className={`chip ${toneClass(summary.executionStateTone)}`}>
            {owned(summary.executionStateLabel)}
          </span>
          {summary.isCancelled && summary.cancellationLabel && (
            <span className="chip chip-warn">{owned(summary.cancellationLabel)}</span>
          )}
          <span className="trace-summary-text">
            <strong>{summary.mainExecutorLabel}</strong>
            {" · "}
            {summary.packageLabel}
            {summary.usageLabel ? ` · ${summary.usageLabel} (${t(trace.usageCompleteness?.total ?? "unknown")})` : ""}
            {` · ${summary.elapsedLabel}`}
          </span>
          {summary.hasFallback && summary.fallbackLabel && (
            <span className="chip chip-warn">{owned(summary.fallbackLabel)}</span>
          )}
          {summary.aisRelevant && summary.aisStatusLabel && (
            <span className={`chip ${toneClass(summary.aisTone)}`}>{owned(summary.aisStatusLabel)}</span>
          )}
          {summary.warningCount > 0 && (
            <span className="chip chip-warn">{summary.warningCount}{" "}{t("cảnh báo")}</span>
          )}
          {summary.blockerCount > 0 && (
            <span className="chip chip-err">{summary.blockerCount} blocker</span>
          )}
        </div>
      </button>

      {summary.cancellationNote && (
        <div className="trace-cancel-note">{owned(summary.cancellationNote)}</div>
      )}

      {open && (
        <div className="trace-details">
          <details className="trace-section" open>
            <summary>{t("Chi tiết thực thi")}</summary>
            <div className="trace-section-body">
              <div>
                <strong>{t("Trạng thái thực thi:")}</strong>{" "}
                <span className={`chip ${toneClass(summary.executionStateTone)}`}>
                  {summary.executionState}
                </span>
                {trace.mainCapabilities && (
                  <span className="chip">{trace.mainCapabilities.networkBoundary}</span>
                )}
              </div>
              {legacy && <div>
                <strong>Router:</strong> {trace.authoringForm ? t("Deterministic parser (0 tokens)") : legacy.routerProfileName} ({legacy.routerModel})
                {legacy.routerUsage ? ` — ${owned(formatUsage(legacy.routerUsage))}` : ""}
              </div>}
              {trace.ais.status !== "NOT_NEEDED" && (
                <div>
                  <strong>AIS:</strong> {trace.ais.executor} ({trace.ais.status})
                  {legacy?.aisUsage ? ` — ${owned(formatUsage(legacy.aisUsage))}` : ""}
                </div>
              )}
              <div>
                <strong>Main:</strong> {trace.mainProfileName} ({trace.mainModel})
                {trace.mainUsage ? ` — ${owned(formatUsage(trace.mainUsage))}` : ""}
              </div>
              {trace.totalUsage && (
                <div>
                  <strong>{t("Tổng token lượt này:")}</strong> {owned(formatUsage(trace.totalUsage))}
                </div>
              )}

              <div>{t("Coverage")}: {legacy && <>Router {t(trace.usageCompleteness?.router ?? "unknown")} · AIS {t(trace.usageCompleteness?.ais ?? "unknown")} · </>}Main {t(trace.usageCompleteness?.main ?? "unknown")} · {t(trace.usageCompleteness?.total ?? "unknown")}</div>
              {trace.historyMessageCount !== undefined && <div>
                {t("History context")}: {trace.authoringForm === "/AT" ? t("Current request only (/AT)")
                  : t(trace.historyContextMode === "boundary" ? "Since boundary" : "Full")}
                {" · "}{t("Historical messages")}: {trace.historyMessageCount}
                {" · "}{t("History payload bytes")}: {trace.historyPayloadBytes}
              </div>}
              {trace.aisElapsedMs !== undefined && <div>{t("AIS elapsed")}: {(trace.aisElapsedMs / 1000).toFixed(1)}s</div>}
              {legacy?.executionSteps && legacy.executionSteps.length > 0 && (
                <div>
                  <strong>{t("Các bước thực thi (")}{legacy.executionSteps.length}):</strong>
                  {legacy.executionSteps.map((st) => (
                    <div key={`${st.seq}-${st.phase}-${st.executorId}`}>
                      <span
                        className={`chip ${
                          st.state === "executed_success"
                            ? "chip-ok"
                            : st.state === "executed_failed"
                              ? "chip-err"
                              : st.state === "not_executed"
                                ? "chip-muted"
                                : "chip-warn"
                        }`}
                      >
                        #{st.seq} {st.phase}: {st.state}
                      </span>
                      {st.portionId ? `[${st.portionId}] ` : ""}
                      <code>{st.executorId}</code> ({st.executorKind})
                      {st.detail ? ` — ${st.detail}` : ""}
                    </div>
                  ))}
                </div>
              )}

              {trace.fallbacks && trace.fallbacks.length > 0 && (
                <div style={{ color: "#fde68a" }}>
                  <strong>{t("Chuyển dự phòng / Fallback (")}{trace.fallbacks.length}):</strong>
                  {trace.fallbacks.map((fb, i) => (
                    <div key={i}>
                      <span className="chip chip-warn">
                        Fallback {formatFallbackPhase(fb.phase)}
                      </span>
                      {fb.fromProfile} → {fb.toProfile}
                      {fb.primaryExecutionState ? ` [primary=${fb.primaryExecutionState}]` : ""} (
                      {owned(fb.reason)})
                    </div>
                  ))}
                </div>
              )}

              {trace.warnings.length > 0 && (
                <div style={{ color: "#fde68a" }}>
                  <strong>{t("Cảnh báo:")}</strong> {trace.warnings.map(owned).join(" | ")}
                </div>
              )}
              {trace.blockers.length > 0 && (
                <div style={{ color: "#fca5a5" }}>
                  <strong>{t("Chặn (Blocker):")}</strong> {trace.blockers.map(owned).join(" | ")}
                </div>
              )}
            </div>
          </details>

          <TraceContent trace={trace} onOpenExternalLink={onOpenExternalLink} />

        </div>
      )}
    </div>
  );
}

export function CurrentTraceView({
  trace,
  onOpenExternalLink,
}: {
  trace: CurrentTurnTrace;
  onOpenExternalLink?: (rawHref: string) => void;
}) {
  const { t, owned } = useUiText();
  const detail = buildTraceDetailModel(trace);
  return <div data-trace-kind="current">
          <details className="trace-section">
            <summary>{t("Tasks and evidence needs")}</summary>
            <div className="trace-section-body">
              {trace.tasks.map((task) => <div key={task.id}>
                <strong>{task.id}: {task.objective}</strong> <span className="chip">{task.status}</span>
                {task.specialistContributions.length > 0 && <div>{task.specialistContributions.join(", ")}</div>}
                {task.evidenceNeeds.map((need) => <div key={need.id}>
                  <span className="chip">{need.id}: {need.status}</span>{need.question}
                  {need.findings.map((finding, i) => <div key={i}>{finding.text} ({finding.support}) {finding.sourceIds.join(", ")}</div>)}
                </div>)}
                {task.unresolved.map((gap, i) => <div key={i}>{gap}</div>)}
              </div>)}
              {trace.informationAttempts?.map((attempt) => <div key={attempt.id}>
                <span className="chip">{attempt.action}: {attempt.state}</span>
                {attempt.evidenceNeedId} · {attempt.executor} · {attempt.target}
                {attempt.error && <div>{attempt.error}</div>}
              </div>)}
            </div>
          </details>
    {trace.ais.status !== "NOT_NEEDED" && <details className="trace-section">
      <summary>{t("Nguồn quan sát được (")}{detail.ais.observedSourceCount}) · {trace.ais.status}</summary>
      <div className="trace-section-body">
        {trace.ais.queries.map((query, i) => <div key={i}>{query}</div>)}
        {detail.ais.observedSources.map((source) => <div key={source.index}>
          <TraceSourceLink
            url={source.url}
            label={source.title || source.url}
            onOpenExternalLink={onOpenExternalLink}
          />
          {" · "}{sourceReadText(source, t, owned)}
          {source.snippet && <div>{source.snippet}</div>}
          {source.error && <div>{source.error}</div>}
        </div>)}
        {detail.ais.actualReads !== null && <div>
          <strong>{t("Nguồn thực sự đọc (")}{detail.ais.actualReadCount}):</strong>
          {detail.ais.actualReads.map((source) => <div key={source.index}>
            <TraceSourceLink
              url={source.url}
              label={source.title || source.url}
              onOpenExternalLink={onOpenExternalLink}
            />
          </div>)}
        </div>}
        {trace.ais.supportedFindings.map((finding, i) => <div key={i}>{finding}</div>)}
        {trace.ais.conflicts.map((conflict, i) => <div key={i}>{conflict}</div>)}
        {trace.ais.decisiveGaps.map((gap, i) => <div key={i}>{gap}</div>)}
      </div>
    </details>}
  </div>;
}

export function LegacyTraceView({ trace }: { trace: import("../hub/legacyTrace").LegacyTurnTrace }) {
  const { t, owned } = useUiText();
  const detail = buildLegacyTraceDetailModel(trace);
  const summary = buildTraceSummary(trace);
  return <div data-trace-kind="legacy">
          <details className="trace-section">
            <summary>{" "}{t("Nguồn &amp; định tuyến (")}{trace.loadedFiles.length}{" "}{t("tệp")}{" "}{trace.portions ? ` · ${trace.portions.length} portion` : ""})
            </summary>
            <div className="trace-section-body">
              {trace.authoringForm && (
                <div>
                  <strong>{t("Authoring directive:")}</strong>{" "}
                  <span className="chip">{trace.authoringForm}</span>
                </div>
              )}
              {trace.routeReason && (
                <div>
                  <strong>{t("Lý do chọn gói:")}</strong> {trace.routeReason}
                </div>
              )}
              <div>
                <strong>{t("Gói đã chọn (selectedPackages):")}</strong>{" "}
                {detail.selectedPackages.length > 0 ? (
                  detail.selectedPackages.map((pkg) => (
                    <span key={pkg} className="chip">
                      {pkg}
                    </span>
                  ))
                ) : (
                  <span>{t("Baseline (không có gói bổ sung)")}</span>
                )}
              </div>
              <div>
                <strong>{t("Lá đã chọn (selectedLeaves):")}</strong>{" "}
                {detail.selectedLeaves.length > 0 ? (
                  detail.selectedLeaves.map((leaf) => (
                    <span key={leaf} className="chip">
                      {leaf}
                    </span>
                  ))
                ) : (
                  <span>{t("Không có")}</span>
                )}
              </div>
              {trace.portions && trace.portions.length > 0 && (
                <div>
                  <strong>Portions ({trace.portions.length}):</strong>
                  {trace.portions.map((p) => (
                    <div key={p.id}>
                      <span className={`chip ${p.status === "ready" ? "chip-ok" : "chip-warn"}`}>
                        {p.id}: {p.status}
                      </span>
                      {p.scope} —{" "}
                      {p.resolvedPackages.length > 0 ? p.resolvedPackages.join(", ") : "Baseline"}
                      {p.blockers.length > 0 ? ` | Blocker: ${p.blockers.join("; ")}` : ""}
                    </div>
                  ))}
                </div>
              )}
              <div>
                <strong>{t("Tệp quy tắc đã nạp (")}{trace.loadedFiles.length}):</strong>{" "}
                {trace.loadedFiles.map((f) => (
                  <span key={f} className="chip">
                    {f}
                  </span>
                ))}
              </div>
              {trace.readEvidence && trace.readEvidence.length > 0 && (
                <div>
                  <strong>{t("Bằng chứng đọc tệp lõi (")}{trace.readEvidence.length}):</strong>
                  {trace.readEvidence.map((ev) => (
                    <div key={`${ev.moduleId}-${ev.relPath}`}>
                      <span className="chip">{ev.moduleId}</span>
                      <code>{ev.relPath}</code> (v{ev.version} · {ev.runtimeRole} ·{" "}
                      {ev.byteLength.toLocaleString("en-US")} bytes)
                    </div>
                  ))}
                </div>
              )}
            </div>
          </details>

          {trace.ais.status !== "NOT_NEEDED" && (
            <details className="trace-section">
              <summary>{" "}{t("AIS evidence &amp; hành động (")}{trace.ais.status}
                {trace.ais.actionsPerformed ? t(" · {0} hành động", trace.ais.actionsPerformed.length) : ""})
              </summary>
              <div className="trace-section-body">
                <div>
                  <span className={`chip ${toneClass(summary.aisTone)}`}>
                    AIS: {trace.ais.status}
                  </span>
                  {trace.ais.contract && (
                    <span className="chip">
                      {trace.ais.contract.mode} / {trace.ais.contract.depth}
                    </span>
                  )}
                  {trace.ais.observedExecutor && (
                    <span className="chip">Observed: {trace.ais.observedExecutor}</span>
                  )}
                  {trace.ais.reason}
                </div>
                {detail.ais.semanticScope && (
                  <div>
                    <strong>{t("Phạm vi ngữ nghĩa (semanticScope):")}</strong> {detail.ais.semanticScope}
                  </div>
                )}
                {detail.ais.requestedSpans.length > 0 && (
                  <div>
                    <strong>{t("Mục tiêu yêu cầu (requestedSpans):")}</strong>{" "}
                    {detail.ais.requestedSpans.map((sp, idx) => (
                      <span key={`${sp}-${idx}`} className="chip">
                        {sp}
                      </span>
                    ))}
                  </div>
                )}
                {detail.ais.applicability && (
                  <div>
                    <strong>{t("Khả năng áp dụng (applicability):")}</strong> {detail.ais.applicability}
                  </div>
                )}
                {detail.ais.qualityTarget && (
                  <div>
                    <strong>{t("Mục tiêu chất lượng (qualityTarget):")}</strong> {detail.ais.qualityTarget}
                  </div>
                )}
                {trace.ais.achievedCoverage && (
                  <div>
                    <strong>{t("Bao phủ đạt được:")}</strong> {trace.ais.achievedCoverage}
                  </div>
                )}
                {trace.ais.queries.length > 0 && (
                  <div>
                    <strong>{t("Truy vấn:")}</strong> {trace.ais.queries.join(" | ")}
                    {` (bypass_cache=${trace.ais.bypassCache ? "true" : "false"}, cache_hits=${trace.ais.cacheHits})`}
                  </div>
                )}
                {trace.ais.actionsPerformed && trace.ais.actionsPerformed.length > 0 && (
                  <div>
                    <strong>{t("Hành động quan sát được (")}{trace.ais.actionsPerformed.length}):</strong>
                    {trace.ais.actionsPerformed.map((a, idx) => (
                      <div key={`${a.action}-${idx}`}>
                        <span
                          className={`chip ${a.status === "EXECUTED" ? "chip-ok" : "chip-warn"}`}
                        >
                          {a.action}: {a.status}
                        </span>{" "}
                        <code>{a.target}</code> — {a.evidenceBasis}
                      </div>
                    ))}
                  </div>
                )}
                {trace.ais.supportedFindings.length > 0 && (
                  <div>
                    <strong>{t("Phát hiện có nguồn đọc (")}{trace.ais.supportedFindings.length}):</strong>
                    {trace.ais.supportedFindings.map((f, idx) => (
                      <div key={idx}>• {f}</div>
                    ))}
                  </div>
                )}
                {trace.ais.materialInferences && trace.ais.materialInferences.length > 0 && (
                  <div>
                    <strong>{t("Suy luận tách biệt (")}{trace.ais.materialInferences.length}):</strong>
                    {trace.ais.materialInferences.map((inf, idx) => (
                      <div key={idx}>• {inf}</div>
                    ))}
                  </div>
                )}
                {trace.ais.conflicts.length > 0 && (
                  <div style={{ color: "#fde68a" }}>
                    <strong>{t("Mâu thuẫn nguồn:")}</strong> {trace.ais.conflicts.join(" | ")}
                  </div>
                )}
                {trace.ais.toolAccessLimits && trace.ais.toolAccessLimits.length > 0 && (
                  <div style={{ color: "#fde68a" }}>
                    <strong>{t("Giới hạn công cụ/truy cập:")}</strong>{" "}
                    {trace.ais.toolAccessLimits.join(" | ")}
                  </div>
                )}
                {detail.ais.observedSources.length > 0 && (
                  <div>
                    <strong>{t("Nguồn quan sát được (")}{detail.ais.observedSources.length}):</strong>
                    {detail.ais.observedSources.map((s) => (
                      <div key={`obs-${s.index}-${s.url}`}>
                        [S{s.index}] <span className="chip">{sourceReadText(s, t, owned)}</span>{" "}
                        {s.title} — <code>{s.url}</code>
                      </div>
                    ))}
                  </div>
                )}
                {detail.ais.actualReads !== null && (
                  <div>
                    <strong>{t("Nguồn thực sự đọc (")}{detail.ais.actualReads.length}):</strong>
                    {detail.ais.actualReads.length === 0 ? (
                      <div className="label-tiny">{" "}{t("Chưa có nguồn nào được xác nhận đã đọc nội dung.")}{" "}</div>
                    ) : (
                      detail.ais.actualReads.map((s) => (
                        <div key={`read-${s.index}-${s.url}`}>
                          [S{s.index}] <span className="chip chip-ok">{owned(readLevelLabel(s.readLevel))}</span>{" "}
                          {s.title} — <code>{s.url}</code>
                        </div>
                      ))
                    )}
                  </div>
                )}
                {trace.ais.decisiveGaps.length > 0 && (
                  <div style={{ color: "#fde68a" }}>
                    <strong>{t("Khoảng trống bằng chứng:")}</strong> {trace.ais.decisiveGaps.join(" | ")}
                  </div>
                )}
              </div>
            </details>
          )}
  </div>;
}

export function TraceContent({ trace, onOpenExternalLink }: Props) {
  return isCurrentTurnTrace(trace) ? (
    <CurrentTraceView trace={trace} onOpenExternalLink={onOpenExternalLink} />
  ) : (
    <LegacyTraceView trace={trace} />
  );
}
