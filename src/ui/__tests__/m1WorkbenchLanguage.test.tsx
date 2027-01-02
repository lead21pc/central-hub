import { readFileSync, readdirSync } from "node:fs";
import { FAILURE_LABEL } from "../../measure/baseline";
import { BASELINE_CASES } from "../../measure/baselineCases";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { createDefaultRegistry } from "../../core/defaultRegistry";
import { SLOTS } from "../../core/slots";
import { sampleCases } from "../../niches/fixtures";
import { TRANSFORMS } from "../../transforms/catalog";
import { translate, WorkbenchLanguage } from "../workbench/text";
import { Workbench } from "../workbench/Workbench";

const VIETNAMESE = /[ăâđêôơưàảãáạằẳẵắặầẩẫấậèẻẽéẹềểễếệìỉĩíịòỏõóọồổỗốộờởỡớợùủũúụừửữứựỳỷỹýỵ]/i;

function renderIn(lang: "vi" | "en", caseIndex = 0) {
  const cases = sampleCases();
  const ordered = [cases[caseIndex], ...cases.filter((_, i) => i !== caseIndex)];
  return renderToStaticMarkup(
    <WorkbenchLanguage.Provider value={lang}>
      <Workbench registry={createDefaultRegistry()} services={{}} initialCases={ordered} now={() => "2027-01-02T08:00:00.000Z"} />
    </WorkbenchLanguage.Provider>,
  );
}

describe("workbench language switch", () => {
  it("renders the interface in English", () => {
    const html = renderIn("en");
    for (const s of ["Verdict per claim", "TRUE", "FALSE", "INSUFFICIENT", "Step queue", "Not plugged in, M6", "Steps you can run from here", "Turn 1 · approved $0.000 / cap $1.000"]) {
      expect(html).toContain(s);
    }
    for (const s of ["Hàng đợi bước", "Chi tiết", "Chưa cắm", "Phán quyết"]) expect(html).not.toContain(s);
  });

  it("keeps case content as it was written", () => {
    expect(renderIn("en")).toContain("Brave Search API tính $5 cho 1.000 request");
  });

  it("translates step logs and cost bases both ways", () => {
    expect(translate("vi", "Not plugged in yet: arrives in M3.")).toBe("Chưa cắm: có ở M3.");
    expect(translate("en", "Chưa cắm: có ở M3.")).toBe("Not plugged in yet: arrives in M3.");
    expect(translate("vi", "2 Brave queries at $5 per 1,000; gpt-6.1-terra, about 12,000 input and 600 output tokens"))
      .toBe("2 truy vấn Brave, $5 mỗi 1.000; gpt-6.1-terra, khoảng 12,000 token vào và 600 token ra");
    expect(translate("vi", "Blocked: this turn would reach $1.100, over the $1.00 cap.")).toBe("Bị chặn: lượt này sẽ lên $1.100, vượt trần $1.00.");
  });

  it("has an English entry for every Vietnamese interface string", () => {
    const dirs = ["src/ui/workbench", "src/ui/evidence", "src/ui/measure"];
    const keys = new Set<string>();
    for (const d of dirs) {
      for (const f of readdirSync(d).filter((x) => x.endsWith(".tsx") && x !== "text.tsx")) {
        const src = readFileSync(join(d, f), "utf8");
        for (const m of src.matchAll(/t\("([^"]+)"\)/g)) keys.add(m[1]);
        for (const m of src.matchAll(/\["([^"]+)", "(?:ok|bad|warn|muted|info)"\]/g)) keys.add(m[1]);
      }
    }
    TRANSFORMS.forEach((x) => { keys.add(x.label); keys.add(x.description); keys.add(x.estimate({} as never, []).basis); });
    SLOTS.forEach((s) => keys.add(s.label));
    BASELINE_CASES.forEach((c) => keys.add(c.probes));
    Object.values(FAILURE_LABEL).forEach((l) => keys.add(l));
    const reg = createDefaultRegistry();
    for (const c of sampleCases()) {
      const v = reg.niche(c.niche)!.view(c);
      [v.title, v.emptyText, v.footnote ?? "", ...v.columns.filter((col) => col.id === "title" || !col.id.includes(":")).map((col) => col.label)].forEach((k) => keys.add(k));
    }
    const missing = [...keys].filter((k) => k && VIETNAMESE.test(k) && translate("en", k) === k);
    const missingVi = [...keys].filter((k) => k && !VIETNAMESE.test(k) && /[a-z]{3} [a-z]{3}/.test(k) && translate("vi", k) === k && !/^(gpt|MODEL_RECALL)/.test(k));
    expect(missing).toEqual([]);
    expect(missingVi).toEqual([]);
  });
});
