import { useUiText } from "./i18n";
import { isValidElement, useEffect, useRef, useState, type ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { Check, Copy, ExternalLink } from "lucide-react";
import {
  copyTextToClipboard,
  extractCodeBlockText,
  extractCodeLanguage,
  validateExternalUrl,
} from "../hub/chatInteraction";

interface Props {
  content: string;
  onOpenExternalLink: (rawHref: string) => void;
  onCopyError?: (err: string) => void;
}

function flattenReactText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") {
    return String(node);
  }
  if (Array.isArray(node)) {
    return node.map(flattenReactText).join("");
  }
  if (isValidElement(node)) {
    const props = node.props as { children?: ReactNode } | null;
    return props?.children ? flattenReactText(props.children) : "";
  }
  return "";
}

function CodeBlock({
  language,
  code,
  onCopyError,
}: {
  language: string | null;
  code: string;
  onCopyError?: (err: string) => void;
}) {
  const { t } = useUiText();
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  const handleCopy = async () => {
    const res = await copyTextToClipboard(code);
    if (!res.ok) {
      onCopyError?.(res.error);
      return;
    }
    setCopied(true);
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
    }
    timerRef.current = window.setTimeout(() => {
      setCopied(false);
      timerRef.current = null;
    }, 1800);
  };

  return (
    <div className="code-block">
      <div className="code-block-header">
        <span className="code-block-lang">{language ?? "code"}</span>
        <button
          type="button"
          className="code-copy-btn"
          onClick={() => void handleCopy()}
          title={t("Sao chép nội dung khối mã")}
        >
          {copied ? (
            <>
              <Check size={12} style={{ color: "var(--ok)" }} /> {t("Đã sao chép")}
            </>
          ) : (
            <>
              <Copy size={12} /> {t("Sao chép mã")}
            </>
          )}
        </button>
      </div>
      <pre>
        <code>{code}</code>
      </pre>
    </div>
  );
}

export function MarkdownContent({ content, onOpenExternalLink, onCopyError }: Props) {
  return (
    <div className="markdown">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        urlTransform={(url) => url}
        components={{
          pre({ children }) {
            let rawCode = "";
            let language: string | null = null;
            const child = isValidElement(children) ? children : null;
            if (child && child.props && typeof child.props === "object") {
              const props = child.props as { className?: string; children?: ReactNode };
              language = extractCodeLanguage(props.className);
              rawCode = flattenReactText(props.children);
            } else {
              rawCode = flattenReactText(children);
            }
            return (
              <CodeBlock
                language={language}
                code={extractCodeBlockText(rawCode)}
                onCopyError={onCopyError}
              />
            );
          },
          table({ children }) {
            return (
              <div className="md-table-wrap">
                <table>{children}</table>
              </div>
            );
          },
          a({ href, children }) {
            const rawHref = typeof href === "string" ? href : "";
            const safeCheck = validateExternalUrl(rawHref);
            return (
              <a
                href={safeCheck.ok ? safeCheck.url : "#"}
                title={rawHref || undefined}
                rel="noopener noreferrer"
                className="md-link"
                onClick={(e) => {
                  e.preventDefault();
                  onOpenExternalLink(rawHref);
                }}
              >
                {children}
                <ExternalLink size={11} className="md-link-icon" aria-hidden="true" />
              </a>
            );
          },
        }}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
}
