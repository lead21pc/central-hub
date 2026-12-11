import { describe,expect,it } from "vitest";
import {
cleanPageContent,
extractReadableText,
} from "../htmlAndChunk";

describe("HTML extraction for current READ", () => {
  it("retains long content (>5000 chars) for READ, survives unclosed <nav>, and preserves long paragraphs mentioning advertisement", () => {
    const padding = "Giới thiệu chung về kiến trúc phần cứng hiện đại. ".repeat(220); // ~11,000 chars
    const html = `
      <html><body>
        <nav><a href="/">Menu without closing nav tag
        <article>
          <p>Accept all cookies</p>
          <p>${padding}</p>
          <p>Trong báo cáo này, mô hình doanh thu advertisement được phân tích chi tiết cùng thông số pin M4 4K là 72Wh.</p>
        </article>
      </body></html>
    `;
    const readable = extractReadableText(html);
    const cleaned = cleanPageContent(readable);

    expect(cleaned.length).toBeGreaterThan(5000);
    expect(cleaned).not.toContain("Accept all cookies");
    expect(cleaned).toContain("doanh thu advertisement được phân tích");
    expect(cleaned).toContain("72Wh");

  });
});
