import type { ChatSession } from "../hub/types";
import { canStartNewHistoryContext, eligibleHistory, resolveMainHistory } from "../hub/historyContext";
import { useUiText } from "./i18n";

interface Props {
  session: ChatSession;
  busy: boolean;
  onStart: () => void;
  onFull: () => void;
}

export function HistoryContextControls({ session, busy, onStart, onFull }: Props) {
  const { t } = useUiText();
  const selection = resolveMainHistory(eligibleHistory(session.messages), session);
  const configured = session.historyContextMode !== undefined || session.contextBoundaryAfterMessageId !== undefined;
  return <section className="history-context" aria-label={t("History context")}>
    <div className="history-context-actions">
      <span>{t("History context")}: <strong>{t(selection.mode === "boundary" ? "Since boundary" : "Full")}</strong></span>
      <button type="button" className="btn btn-sm" disabled={busy || !canStartNewHistoryContext(session.messages)} onClick={onStart}>
        {t(selection.mode === "boundary" ? "Start new model context from here" : "Start new model context")}
      </button>
      {configured && <button type="button" className="btn btn-sm" disabled={busy} onClick={onFull}>{t("Use full history")}</button>}
    </div>
    <div className="history-context-note">{t("Earlier messages remain in this conversation but will not be sent to Main with new turns while a boundary is active.")}</div>
    {selection.warning && <div role="alert" className="usage-warning">{t(selection.warning)}</div>}
  </section>;
}
