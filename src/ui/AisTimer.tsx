import { useEffect, useState } from "react";
import { useUiText } from "./i18n";

export function AisTimer({ startedAt }: { startedAt: number | null }) {
  const { t } = useUiText();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (startedAt === null) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 300);
    return () => clearInterval(timer);
  }, [startedAt]);
  if (startedAt === null) return null;
  return <span className="chip chip-info" role="timer">{t("AIS elapsed")}: {(Math.max(0, now - startedAt) / 1000).toFixed(1)}s</span>;
}
