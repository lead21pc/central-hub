import { useUiText } from "./i18n";
import type { RefObject } from "react";
import {
  Check,
  Download,
  FileJson,
  FileText,
  PanelLeftClose,
  Pencil,
  Plus,
  Search,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import type { ChatSession } from "../hub/types";

interface Props {
  sessions: ChatSession[];
  activeSessionId: string;
  busy: boolean;
  filter: string;
  filterInputRef?: RefObject<HTMLInputElement | null>;
  renamingSessionId: string | null;
  renameDraft: string;
  renameError: string | null;
  deleteConfirmId: string | null;
  onCollapse: () => void;
  onNewChat: () => void;
  onFilterChange: (value: string) => void;
  onSelectSession: (id: string) => void;
  onStartRename: (session: ChatSession) => void;
  onRenameDraftChange: (value: string) => void;
  onConfirmRename: () => void;
  onCancelRename: () => void;
  onRequestDelete: (id: string) => void;
  onConfirmDelete: (id: string) => void;
  onCancelDelete: () => void;
  onExportActiveMarkdown: () => void;
  onExportActiveJson: () => void;
  onExportAllJson: () => void;
  onImportJson: () => void;
}

export function SessionSidebar({
  sessions,
  activeSessionId,
  busy,
  filter,
  filterInputRef,
  renamingSessionId,
  renameDraft,
  renameError,
  deleteConfirmId,
  onCollapse,
  onNewChat,
  onFilterChange,
  onSelectSession,
  onStartRename,
  onRenameDraftChange,
  onConfirmRename,
  onCancelRename,
  onRequestDelete,
  onConfirmDelete,
  onCancelDelete,
  onExportActiveMarkdown,
  onExportActiveJson,
  onExportAllJson,
  onImportJson,
}: Props) {
  const { t, owned } = useUiText();
  return (
    <aside className="sidebar">
      <div className="brand">
        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <h1>Central Hub</h1>
        </div>
        <button
          type="button"
          className="icon-btn"
          onClick={onCollapse}
          title={t("Thu gọn thanh bên")}
          aria-label={t("Thu gọn thanh bên")}
        >
          <PanelLeftClose size={16} />
        </button>
      </div>

      <button
        type="button"
        className="btn btn-primary"
        onClick={onNewChat}
        disabled={busy}
        title={
          busy
            ? t("Đang chạy lượt hiện tại — bấm Dừng hoặc đợi hoàn tất trước khi tạo phiên mới")
            : t("Tạo cuộc trò chuyện mới (Ctrl+N)")
        }
      >
        <Plus size={15} />{" "}{t("Cuộc trò chuyện mới")}{" "}</button>

      <div className="sidebar-filter">
        <Search size={13} className="sidebar-filter-icon" />
        <input
          ref={filterInputRef}
          type="text"
          value={filter}
          onChange={(e) => onFilterChange(e.target.value)}
          placeholder={t("Lọc theo tiêu đề… (Ctrl+K)")}
          aria-label={t("Lọc cuộc trò chuyện theo tiêu đề")}
        />
        {filter && (
          <button
            type="button"
            className="icon-btn"
            onClick={() => onFilterChange("")}
            title={t("Xóa bộ lọc")}
          >
            <X size={13} />
          </button>
        )}
      </div>

      <div className="session-list">
        {sessions.length === 0 && (
          <div className="sidebar-empty">{t("Không có cuộc trò chuyện khớp bộ lọc.")}</div>
        )}

        {sessions.map((s) => {
          const isRenaming = renamingSessionId === s.id;
          const isConfirmingDelete = deleteConfirmId === s.id;
          const isActive = s.id === activeSessionId;

          if (isRenaming) {
            return (
              <div
                key={s.id}
                className={`session-item session-item-editing ${isActive ? "active" : ""}`}
                onClick={(e) => e.stopPropagation()}
              >
                <div style={{ flex: 1, display: "flex", flexDirection: "column", gap: 4 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
                    <input
                      className="rename-input"
                      value={renameDraft}
                      autoFocus
                      onChange={(e) => onRenameDraftChange(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          onConfirmRename();
                        } else if (e.key === "Escape") {
                          e.preventDefault();
                          e.stopPropagation();
                          onCancelRename();
                        }
                      }}
                    />
                    <button
                      type="button"
                      className="icon-btn"
                      title={t("Lưu tiêu đề")}
                      onClick={onConfirmRename}
                    >
                      <Check size={14} style={{ color: "var(--ok)" }} />
                    </button>
                    <button
                      type="button"
                      className="icon-btn"
                      title={t("Hủy đổi tên")}
                      onClick={onCancelRename}
                    >
                      <X size={14} />
                    </button>
                  </div>
                  {renameError && <span className="rename-error">{owned(renameError)}</span>}
                </div>
              </div>
            );
          }

          if (isConfirmingDelete) {
            return (
              <div
                key={s.id}
                className={`session-item ${isActive ? "active" : ""}`}
                onClick={(e) => e.stopPropagation()}
              >
                <span className="session-title" title={s.title}>{" "}{t("Xóa &ldquo;")}{s.title}&rdquo;?
                </span>
                <div className="confirm-inline">
                  <button
                    type="button"
                    className="btn btn-danger btn-sm"
                    disabled={busy}
                    onClick={() => onConfirmDelete(s.id)}
                  >{" "}{t("Xóa")}{" "}</button>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={onCancelDelete}
                  >{" "}{t("Hủy")}{" "}</button>
                </div>
              </div>
            );
          }

          return (
            <div
              key={s.id}
              className={`session-item ${isActive ? "active" : ""}`}
              onClick={() => !busy && onSelectSession(s.id)}
              onDoubleClick={() => {
                if (!busy) onStartRename(s);
              }}
            >
              <span className="session-title" title={s.title}>
                {s.title}
              </span>
              <div className="session-actions">
                <button
                  type="button"
                  className="icon-btn"
                  title={
                    busy
                      ? t("Đang chạy lượt hiện tại — không thể đổi tên lúc này")
                      : t("Đổi tên cuộc trò chuyện")
                  }
                  disabled={busy}
                  onClick={(e) => {
                    e.stopPropagation();
                    if (!busy) onStartRename(s);
                  }}
                >
                  <Pencil size={13} />
                </button>
                <button
                  type="button"
                  className="icon-btn"
                  title={
                    busy ? t("Đang chạy lượt hiện tại — không thể xóa lúc này") : t("Xóa cuộc trò chuyện")
                  }
                  disabled={busy}
                  onClick={(e) => {
                    e.stopPropagation();
                    if (!busy) onRequestDelete(s.id);
                  }}
                >
                  <Trash2 size={13} />
                </button>
              </div>
            </div>
          );
        })}
      </div>

      <div className="sidebar-backup">
        <div className="label-tiny">{t("Phiên đang mở:")}</div>
        <div className="sidebar-backup-row">
          <button
            type="button"
            className="btn btn-sm"
            disabled={busy || !activeSessionId}
            onClick={onExportActiveMarkdown}
            title={
              busy
                ? t("Đang chạy lượt hiện tại — đợi hoàn tất để xuất tệp")
                : t("Xuất cuộc trò chuyện hiện tại ra tệp Markdown (.md)")
            }
          >
            <FileText size={13} />{" "}{t("Xuất .md")}{" "}</button>
          <button
            type="button"
            className="btn btn-sm"
            disabled={busy || !activeSessionId}
            onClick={onExportActiveJson}
            title={
              busy
                ? t("Đang chạy lượt hiện tại — đợi hoàn tất để xuất tệp")
                : t("Xuất cuộc trò chuyện hiện tại ra tệp sao lưu JSON (.json)")
            }
          >
            <FileJson size={13} />{" "}{t("Xuất .json")}{" "}</button>
        </div>

        <div className="label-tiny">{t("Toàn bộ lịch sử:")}</div>
        <div className="sidebar-backup-row">
          <button
            type="button"
            className="btn btn-sm"
            disabled={busy}
            onClick={onExportAllJson}
            title={
              busy
                ? t("Đang chạy lượt hiện tại — đợi hoàn tất để sao lưu")
                : t("Sao lưu toàn bộ cuộc trò chuyện ra tệp JSON (.json)")
            }
          >
            <Download size={13} />{" "}{t("Sao lưu JSON")}{" "}</button>
          <button
            type="button"
            className="btn btn-sm"
            disabled={busy}
            onClick={onImportJson}
            title={
              busy
                ? t("Đang chạy lượt hiện tại — đợi hoàn tất để nhập lịch sử")
                : t("Nhập / khôi phục lịch sử hội thoại từ tệp JSON (hợp nhất an toàn)")
            }
          >
            <Upload size={13} />{" "}{t("Nhập JSON")}{" "}</button>
        </div>
      </div>
    </aside>
  );
}
