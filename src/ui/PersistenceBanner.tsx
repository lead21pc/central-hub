import { useUiText } from "./i18n";
import { AlertTriangle, CheckCircle2, RefreshCw, X } from "lucide-react";

export interface IoStatusNotice {
  ok: boolean;
  message: string;
}

interface Props {
  saveError: string | null;
  retryingSave: boolean;
  recoveryNotices: string[];
  ioStatus: IoStatusNotice | null;
  onRetrySave: () => void;
  onDismissRecovery: () => void;
  onDismissIoStatus: () => void;
}

export function PersistenceBanner({
  saveError,
  retryingSave,
  recoveryNotices,
  ioStatus,
  onRetrySave,
  onDismissRecovery,
  onDismissIoStatus,
}: Props) {
  const { t, owned } = useUiText();
  if (!saveError && recoveryNotices.length === 0 && !ioStatus) {
    return null;
  }

  return (
    <div className="persistence-banners">
      {saveError && (
        <div className="p-banner p-banner-err" role="alert">
          <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: 2 }} />
          <div style={{ flex: 1 }}>
            <strong>{t("Không lưu được dữ liệu xuống ổ đĩa:")}</strong>{" "}{t("Thay đổi hiện chỉ nằm tạm trong bộ nhớ và chưa được xác nhận lưu bền vững (")}{saveError.split(" | ").map(owned).join(" | ")}).
          </div>
          <button
            type="button"
            className="btn btn-sm"
            disabled={retryingSave}
            onClick={onRetrySave}
          >
            <RefreshCw size={13} /> {retryingSave ? t("Đang lưu lại…") : t("Thử lưu lại")}
          </button>
        </div>
      )}

      {recoveryNotices.length > 0 && (
        <div className="p-banner p-banner-warn" role="status">
          <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: 2 }} />
          <div style={{ flex: 1 }}>
            {recoveryNotices.map((notice, idx) => (
              <div key={idx}>{owned(notice)}</div>
            ))}
          </div>
          <button
            type="button"
            className="icon-btn"
            title={t("Đóng thông báo khôi phục")}
            onClick={onDismissRecovery}
          >
            <X size={14} />
          </button>
        </div>
      )}

      {ioStatus && (
        <div
          className={`p-banner ${ioStatus.ok ? "p-banner-ok" : "p-banner-err"}`}
          role="status"
        >
          {ioStatus.ok ? (
            <CheckCircle2 size={15} style={{ flexShrink: 0, marginTop: 2 }} />
          ) : (
            <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: 2 }} />
          )}
          <div style={{ flex: 1 }}>{owned(ioStatus.message)}</div>
          <button
            type="button"
            className="icon-btn"
            title={t("Đóng thông báo")}
            onClick={onDismissIoStatus}
          >
            <X size={14} />
          </button>
        </div>
      )}
    </div>
  );
}
