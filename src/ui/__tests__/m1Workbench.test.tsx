import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { createDefaultRegistry } from "../../core/defaultRegistry";
import type { NicheModule } from "../../core/registry";
import type { Case, NicheId } from "../../core/types";
import { sampleCases } from "../../niches/fixtures";
import { emptyCase, Workbench } from "../workbench/Workbench";

const render = (cases: Case[], reg = createDefaultRegistry()) =>
  renderToStaticMarkup(<Workbench registry={reg} services={{}} initialCases={cases} now={() => "2027-01-02T08:00:00.000Z"} />);

describe("workbench", () => {
  it("renders each sample case with its own niche table", () => {
    const expected: Record<string, string> = {
      verify: "Phán quyết theo từng khẳng định",
      research: "Câu hỏi con và độ phủ",
      shopping: "Offer theo điều kiện",
      food: "Quán và món theo điều kiện",
      movie: "Ứng viên × mảnh nhớ",
      music: "Ứng viên × mảnh nhớ",
    };
    for (const c of sampleCases()) {
      const html = render([c, ...sampleCases().filter((x) => x.id !== c.id)]);
      expect(html, c.id).toContain(expected[c.niche]);
    }
  });

  it("shows every empty slot as not plugged, with its milestone", () => {
    const html = render(sampleCases());
    for (const m of ["M2", "M3", "M5", "M6", "M7"]) expect(html).toContain(`Chưa cắm, ${m}`);
    expect(html).not.toContain("Chưa cắm, M4");
    expect(html).toContain("7/16 đã cắm");
  });

  it("shows verdicts with their quote in the details pane", () => {
    const html = render(sampleCases());
    expect(html).toContain("ĐÚNG");
    expect(html).toContain("SAI");
    expect(html).toContain("CHƯA ĐỦ");
    expect(html).toContain("$5.00 per 1,000 requests");
  });

  it("takes a new niche by registering a module only", () => {
    const reg = createDefaultRegistry();
    const fake: NicheModule = {
      id: "fake" as NicheId,
      label: "FAKE",
      packageLabel: "Fake",
      modes: ["RESEARCH"],
      rulesMilestone: "M4",
      preferredTransforms: [],
      view: () => ({ title: "Bảng của ngách giả", columns: [{ id: "title", label: "Cột giả", track: "1fr" }], rows: [], emptyText: "Trống" }),
    };
    reg.registerNiche(fake);
    const html = render([emptyCase("fake" as NicheId, "2027-01-02T08:00:00.000Z", reg)], reg);
    expect(html).toContain("Bảng của ngách giả");
    expect(html).toContain("Cột giả");
  });
});
