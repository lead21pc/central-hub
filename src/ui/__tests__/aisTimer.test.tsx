import { expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { AisTimer } from "../AisTimer";

it("displays increasing elapsed time from the runtime epoch clock and hides when cleared", () => {
  vi.useFakeTimers();
  try {
    vi.setSystemTime(new Date("2026-12-07T00:00:00Z"));
    const startedAt = Date.now();
    vi.advanceTimersByTime(1200);
    expect(renderToStaticMarkup(<AisTimer startedAt={startedAt} />)).toContain("1.2s");
    vi.advanceTimersByTime(1800);
    expect(renderToStaticMarkup(<AisTimer startedAt={startedAt} />)).toContain("3.0s");
    expect(renderToStaticMarkup(<AisTimer startedAt={null} />)).toBe("");
  } finally { vi.useRealTimers(); }
});
