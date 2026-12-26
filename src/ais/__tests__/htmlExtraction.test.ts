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

  it("keeps repeated table cells, CSV rows and JSON lines", () => {
    const row = (...cells: string[]) => `<tr>${cells.map((c) => `<td>${c}</td>`).join("")}</tr>`;
    const table = `<table>${row("A", "10", "Yes")}${row("B", "10", "Yes")}</table>`;
    expect(cleanPageContent(extractReadableText(table)).split("\n\n")).toEqual(["A", "10", "Yes", "B", "10", "Yes"]);

    expect(cleanPageContent("x,1\nx,1\ny,2").split("\n\n")).toEqual(["x,1", "x,1", "y,2"]);

    const data = [{ n: "A", p: 10 }, { n: "B", p: 10 }];
    expect(JSON.parse(cleanPageContent(JSON.stringify(data, null, 2)))).toEqual(data);
  });

  it("strips paired blocks and comments but keeps text around unclosed or malformed tags", () => {
    expect(extractReadableText("a<!-- x -->b<NAV class='m'>menu</nav >c<script>1<2</script>d")).toBe("a b\nc\nd");
    expect(extractReadableText("<nav>one</nav>two<nav>three")).toBe("two three");
    expect(extractReadableText("a<!-- open")).toBe("a<!-- open");
    expect(extractReadableText("x <> y <p")).toBe("x <> y <p");
  });

  it.each(["<!--", "<nav>", "<nav ", "<p ", "<", "</nav"])("stays fast on 2 MiB of repeated %s", (token) => {
    const html = token.repeat(Math.ceil((2 * 1024 * 1024) / token.length));
    const started = performance.now();
    extractReadableText(html);
    // Quadratic scanning needs minutes here; the margin only absorbs slow CI machines.
    expect(performance.now() - started).toBeLessThan(3000);
  });
});
