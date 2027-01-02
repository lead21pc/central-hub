import { describe, expect, it, vi } from "vitest";
import { findWord, PACKAGE_RULES, rulesFor, validateRules } from "../../niches/rules";
import { nextLoopStep } from "../../transforms/aisLoop";
import { approveSpecDraft, AT_MODEL, AT_RULES, dismissSpecDraft } from "../../transforms/atClarify";
import { isModelUnavailable } from "../../transforms/loopServices";
import { createPageReader } from "../../sources/pageReader";
import { addEntry, emptyCase } from "../../ui/workbench/Workbench";
import { createDefaultRegistry } from "../defaultRegistry";
import { MemoryPageStore } from "../read/pageStore";
import type { LoopModelCall, SearchHit, Services } from "../registry";
import { approveStep, proposeStep, runStep } from "../steps/engine";
import type { Case, EntityRef, NicheId } from "../types";

const NOW = "2027-01-02T18:00:00.000Z";
const reg = createDefaultRegistry();

interface Web { pages: Record<string, string>; search: Record<string, SearchHit[]> }

function services(web: Web, reply: (call: LoopModelCall) => unknown) {
  const pages = new MemoryPageStore();
  const calls: LoopModelCall[] = [];
  const queries: string[] = [];
  const s: Services = {
    pages, now: () => NOW, modelName: "gpt-6.1-terra",
    readPage: createPageReader(async (url) => {
      const body = web.pages[url];
      if (body === undefined) throw new Error(`HTTP 404 while fetching '${url}'`);
      return { finalUrl: url, status: 200, contentType: "text/plain", body, truncated: false };
    }, pages),
    search: vi.fn(async (q: string) => { queries.push(q); return web.search[q] ?? []; }),
    model: vi.fn(async (call: LoopModelCall) => {
      calls.push(call);
      return { text: JSON.stringify(reply(call)), model: call.model ?? "gpt-6.1-terra", usage: { inputTokens: 1_000, outputTokens: 200, totalTokens: 0 } };
    }),
  };
  return { s, calls, queries };
}

async function run(c: Case, s: Services, transformId: string, inputs: EntityRef[] = [{ kind: "case", id: c.id }]): Promise<Case> {
  const proposed = proposeStep(reg, c, transformId, inputs, NOW, { model: s.modelName });
  const step = proposed.steps.at(-1)!;
  return runStep(reg, approveStep(proposed, step.id), step.id, s);
}

const lastStep = (c: Case) => c.steps.at(-1)!;
const start = (niche: NicheId, text: string) => addEntry(emptyCase(niche, NOW, reg), text, NOW);
const spec = (x: Partial<Record<string, unknown>>) => ({ niche: "food", objective: "", claims: [], conditions: [], depth: "NORMAL", missing: [], ...x });

const SHRIMP_VENUE = [
  "Quán Bếp Nhà Sài Gòn, 12 Lê Lợi, Quận 1. Mở cửa từ 10 giờ đến 22 giờ mỗi ngày.",
  "Thực đơn nổi bật: gỏi cuốn tôm thịt, bún riêu cua và cơm tấm sườn nướng.",
  "Giá trung bình khoảng 150.000 đồng một người, có chỗ đậu xe máy.",
].join("\n");
const FRYER = [
  "Nồi chiên không dầu Lumo 5 lít, công suất 1500W, bảo hành 12 tháng chính hãng.",
  "Giá bán hôm nay: 2.490.000đ, giao nhanh trong 2 giờ tại Hà Nội.",
].join("\n");

describe("M4: package rules", () => {
  it("every rule file validates, and each niche of Technical, Shopping and Food has its rules", () => {
    expect(PACKAGE_RULES.map((r) => r.id).sort()).toEqual(["food", "shopping", "technical"]);
    for (const n of ["verify", "research", "shopping", "food"] as NicheId[]) expect(rulesFor(n)).toBeDefined();
    expect(rulesFor("movie")).toBeUndefined();
    for (const r of PACKAGE_RULES) expect(r.conditionKinds.some((k) => k.id === "other")).toBe(true);
    expect(() => validateRules({ id: "x", label: "X", niches: ["food"], required: [], conditionKinds: [], terms: {}, priority: [], channels: [] })).toThrow();
    expect(AT_RULES).toContain("Package Food");
  });

  it("matches whole words only: cá is not in các, tôm is in Tôm", () => {
    expect(findWord("Các món nướng", "cá")).toBe(-1);
    expect(findWord("Lẩu cá kèo", "cá")).toBeGreaterThan(-1);
    expect(findWord("Gỏi cuốn Tôm thịt", "tôm")).toBeGreaterThan(-1);
  });
});

describe("M4: AT drafts a TaskSpec you approve", () => {
  it("a vague request gives a draft with the missing fields marked; nothing applies before you approve", async () => {
    const c0 = start("food", "tìm chỗ ăn tối");
    expect(nextLoopStep(c0)?.transformId).toBe("clarify-request");
    const { s, calls } = services({ pages: {}, search: {} }, () => spec({ objective: "Tìm chỗ ăn tối", missing: ["area", "allergen", "time", "bogus"] }));
    const c = await run(c0, s, "clarify-request");
    expect(lastStep(c).status).toBe("done");
    expect(calls[0]).toMatchObject({ model: AT_MODEL, effort: "none", instructions: AT_RULES });
    expect(c.specDraft?.spec.missing?.map((f) => f.id)).toEqual(["area", "allergen", "time"]);
    expect(c.specDraft?.spec.missing?.[0]?.question).toMatch(/khu vực/);
    expect(c.taskSpec.approved).toBe(false);
    // The loop waits for you while a draft is open.
    expect(nextLoopStep(c)).toBeNull();
    expect(dismissSpecDraft(c, NOW).specDraft).toBeUndefined();
    expect(dismissSpecDraft(c, NOW).taskSpec).toEqual(c.taskSpec);
  });

  it("an allergy is always HARD and is checked by its words, whatever the model said", async () => {
    const { s } = services({ pages: {}, search: {} }, () => spec({
      objective: "Quán ăn tối Quận 1 cho người dị ứng tôm",
      conditions: [{ text: "dị ứng tôm", kind: "allergen", strength: "SOFT", amount: null, currency: null, terms: [] },
        { text: "dưới 200 nghìn mỗi người", kind: "budget", strength: "HARD", amount: 200000, currency: "vnd", terms: [] },
        { text: "gần chợ", kind: "nonsense", strength: "SOFT", amount: null, currency: null, terms: [] }],
    }));
    const c = await run(start("food", "quán ăn q1, dị ứng tôm, dưới 200k"), s, "clarify-request");
    const [allergy, budget, other] = c.specDraft!.spec.conditions;
    expect(allergy).toMatchObject({ strength: "HARD", kind: "allergen", check: { kind: "excludes" } });
    expect(allergy!.check!.kind === "excludes" && allergy!.check!.terms).toContain("tôm");
    expect(budget).toMatchObject({ kind: "budget", check: { kind: "max_price", amount: 200000, currency: "VND" } });
    expect(other).toMatchObject({ kind: "other", strength: "SOFT", check: { kind: "quote" } });
    expect(c.specDraft!.spec.priorityOrder.at(-1)).toBe(other!.id);
  });

  it("approving applies the spec and its claims; the niche moves only while the case has no evidence", async () => {
    const { s } = services({ pages: {}, search: {} }, () => spec({ niche: "verify", objective: "Kiểm ngày ra mắt GitHub", claims: ["GitHub ra mắt năm 2008"], missing: [] }));
    const fresh = await run(start("research", "github tạo ra ngày nào"), s, "clarify-request");
    expect(fresh.specDraft?.nicheNote).toMatch(/moves the case from research to verify/);
    const approved = approveSpecDraft(fresh, NOW);
    expect(approved).toMatchObject({ niche: "verify", taskSpec: { approved: true, origin: "at", niche: "verify" } });
    expect(approved.claims.map((x) => x.text)).toContain("GitHub ra mắt năm 2008");
    expect(approved.specDraft).toBeUndefined();
    expect(nextLoopStep(approved)?.transformId).toBe("brave-search");

    const withEvidence: Case = { ...start("research", "github tạo ra ngày nào"), sources: [{ id: "s1", url: "https://a.example/", title: "", publisher: "", originGroup: "a.example", authority: "unknown" }] };
    const drafted = await run(withEvidence, s, "clarify-request");
    expect(drafted.specDraft?.nicheNote).toMatch(/approving keeps research/);
    expect(approveSpecDraft(drafted, NOW).niche).toBe("research");
  });
});

/** A food or shopping case with an approved spec, one source, read and extracted. */
async function offersFrom(niche: NicheId, conditions: unknown[], url: string, page: string, offer: (input: string) => unknown) {
  const web: Web = { pages: { [url]: page }, search: {} };
  const { s: at } = services(web, () => spec({ niche, objective: "tìm", conditions }));
  let c = await run(start(niche, "tìm"), at, "clarify-request");
  c = addEntry(approveSpecDraft(c, NOW), url, NOW);
  const { s, calls } = services(web, (call) => offer(call.input));
  c = await run(c, s, "read-page");
  c = await run(c, s, "extract-findings");
  return { c, s, calls };
}

describe("M4: offers and HARD conditions, checked in code", () => {
  it("a venue with a shrimp dish is excluded for a HARD shrimp allergy, with a quote and the reason", async () => {
    const { c: extracted, s, calls } = await offersFrom("food",
      [{ text: "dị ứng tôm", kind: "allergen", strength: "HARD", amount: null, currency: null, terms: ["tôm"] }],
      "https://review.example/bep-nha", SHRIMP_VENUE,
      () => ({ offers: [{ title: "Bếp Nhà Sài Gòn", seller: "12 Lê Lợi, Quận 1", price: null, conditions: [] }] }));
    expect(calls[0]!.input).toContain("(HARD): dị ứng tôm");
    expect(extracted.offers).toHaveLength(1);
    expect(nextLoopStep(extracted)?.transformId).toBe("check-hard-conditions");
    const c = await run(extracted, s, "check-hard-conditions");
    const o = c.offers[0]!;
    const k = c.taskSpec.conditions[0]!;
    expect(o.conditions[k.id]).toMatchObject({ state: "not_met" });
    const q = c.quotes.find((x) => x.id === o.conditions[k.id]!.quoteId)!;
    expect(SHRIMP_VENUE.replace(/\s+/g, " ")).toContain(q.text.replace(/\s+/g, " "));
    expect(q.text).toContain("tôm");
    expect(o.excluded).toMatchObject({ conditionId: k.id });
    expect(o.excluded!.reason).toMatch(/Vi phạm điều kiện HARD "dị ứng tôm"/);
    expect(reg.niche("food")!.view(c).rows[0]).toMatchObject({ muted: true });
  });

  it("a venue whose page does not name the allergen stays unknown, not safe", async () => {
    const { c: extracted, s } = await offersFrom("food",
      [{ text: "dị ứng đậu phộng", kind: "allergen", strength: "HARD", amount: null, currency: null, terms: [] }],
      "https://review.example/bep-nha", SHRIMP_VENUE,
      () => ({ offers: [{ title: "Bếp Nhà Sài Gòn", seller: "Quận 1", price: null, conditions: [] }] }));
    const c = await run(extracted, s, "check-hard-conditions");
    const k = c.taskSpec.conditions[0]!;
    expect(c.offers[0]!.conditions[k.id]).toMatchObject({ state: "unknown" });
    expect(c.offers[0]!.excluded).toBeUndefined();
  });

  it("an offer over the HARD price limit is excluded; a price whose quote is not in the page is dropped", async () => {
    const budget = { text: "dưới 2 triệu", kind: "budget", strength: "HARD", amount: 2000000, currency: "VND", terms: [] };
    const { c: extracted, s } = await offersFrom("shopping", [budget], "https://shop.example/lumo", FRYER,
      () => ({ offers: [
        { title: "Nồi chiên Lumo 5 lít", seller: "shop.example", price: { quote: "Giá bán hôm nay: 2.490.000đ, giao nhanh", amount: 2490000, currency: "VND" }, conditions: [] },
        { title: "Nồi chiên Lumo 4 lít", seller: "shop.example", price: { quote: "Giá sốc chỉ còn 1.290.000đ hôm nay", amount: 1290000, currency: "VND" }, conditions: [] },
      ] }));
    const [five, four] = extracted.offers;
    expect(five!.price).toMatchObject({ amount: 2490000, currency: "VND" });
    expect(four!.price).toBeUndefined();
    expect(extracted.steps.at(-1)!.log.join(" ")).toMatch(/price of "Nồi chiên Lumo 4 lít" left out/);
    const c = await run(extracted, s, "check-hard-conditions");
    expect(c.offers[0]!.excluded?.reason).toMatch(/2\.490\.000 VND so với mức 2\.000\.000/);
    expect(c.offers[1]!.excluded).toBeUndefined();
    expect(c.offers[1]!.conditions[c.taskSpec.conditions[0]!.id]).toMatchObject({ state: "unknown" });
  });

  it("covers the sales channels of the package rules with site: queries, once", async () => {
    const { c: checked0, s: s0 } = await offersFrom("shopping", [], "https://shop.example/lumo", FRYER, () => ({ offers: [] }));
    const web: Web = { pages: {}, search: { "tìm site:shopee.vn": [{ title: "Lumo 5L", url: "https://shopee.vn/lumo-5l", description: "Nồi chiên" }] } };
    const { s, queries } = services(web, () => ({}));
    expect(nextLoopStep(checked0)?.transformId).toBe("cover-channels");
    const c = await run(checked0, { ...s0, search: s.search }, "cover-channels");
    expect(queries).toEqual(["tìm site:shopee.vn", "tìm site:lazada.vn", "tìm site:tiki.vn", "tìm site:thegioididong.com"]);
    expect(c.sources.at(-1)).toMatchObject({ url: "https://shopee.vn/lumo-5l", foundBy: { purpose: "channel" } });
    expect(nextLoopStep(c)?.transformId).toBe("read-page");
  });
});

describe("M4: AT's smaller model", () => {
  it("falls back to the loop's model only when the endpoint does not serve the smaller one", () => {
    expect(isModelUnavailable(new Error("HTTP 404: The model `gpt-6-luna` does not exist"))).toBe(true);
    expect(isModelUnavailable(new Error("model_not_found"))).toBe(false);
    expect(isModelUnavailable(new Error("The model gpt-6-luna is not available on this key"))).toBe(true);
    expect(isModelUnavailable(new Error("HTTP 401: invalid key"))).toBe(false);
  });
});
