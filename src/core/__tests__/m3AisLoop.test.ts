import { describe, expect, it, vi } from "vitest";
import { OpenAICompatibleAdapter, type HttpTransport } from "../../adapters/openaiCompat";
import type { ModelAdapter, ModelRequest } from "../../adapters/types";
import { APPLICATION_CONTEXT } from "../../hub/applicationContext";
import { PROTOCOL } from "../../hub/informationProtocol";
import { runCentralHubTurn } from "../../hub/orchestrator";
import { DEFAULT_APP_SETTINGS } from "../../hub/persistence";
import { createPageReader, type FetchOptions } from "../../sources/pageReader";
import { EXTRACT_RULES, nextLoopStep, readBudgetLeft } from "../../transforms/aisLoop";
import { addEntry, emptyCase } from "../../ui/workbench/Workbench";
import { createDefaultRegistry } from "../defaultRegistry";
import { assessClaim, displayVerdict, independentOrigins, validateCase } from "../evidence";
import { chunkText } from "../read/chunks";
import { isCopy, shingles, siteOf } from "../read/origin";
import { MemoryPageStore } from "../read/pageStore";
import { sha256Hex, type RawFetch } from "../read/readLedger";
import { CACHE_WRITE_FACTOR, modelCostUsd } from "../pricing";
import type { LoopModelCall, SearchHit, Services } from "../registry";
import { SLOTS } from "../slots";
import { approveStep, committedUsd, proposeStep, runStep } from "../steps/engine";
import { JsonLocalCaseStore } from "../store/caseStore";
import { migrateLocalToSqlite, SqliteCaseStore, SqlitePageStore, type AisStoreBridge } from "../store/sqliteStore";
import type { Case, EntityRef } from "../types";

const NOW = "2027-01-02T15:00:00.000Z";
const reg = createDefaultRegistry();

const ACE = [
  "Ace Lightning is a British children's television series that aired on CBBC from 2002 to 2005.",
  "Mark Hollander is a fifteen-year-old boy who is pulled into the world of his new video game.",
  "The science teacher Horace Cheseborough builds a homemade radar to track the game characters.",
  "Ace can project blasts of lightning from the wrist cannons he wears.",
].join("\n");
const MENU = "Home | Shows | Schedule | Contact\nSubscribe to our newsletter";
/** The same article on a mirror: other menus and footer, same text. */
const ACE_MIRROR = `Mirror Home | TV Archive\n${ACE}\nCopyright Mirror Archive, all rights reserved.`;
const OTHER = "Disney Channel Asia aired a different line-up in 2004. The lightning hero series is not listed in its schedule for that year.";

interface Web { pages: Record<string, string>; search: Record<string, SearchHit[]> }

function services(web: Web, reply: (call: LoopModelCall) => unknown, extra: Partial<Services> = {}, inputTokens?: number) {
  const pages = new MemoryPageStore();
  const calls: LoopModelCall[] = [];
  const s: Services = {
    pages, now: () => NOW, modelName: "gpt-6.1-terra",
    readPage: createPageReader(async (url) => {
      const body = web.pages[url];
      if (body === undefined) throw new Error(`HTTP 404 while fetching '${url}'`);
      return { finalUrl: url, status: 200, contentType: "text/plain", body, truncated: false };
    }, pages),
    search: vi.fn(async (q: string) => web.search[q] ?? Object.values(web.search)[0] ?? []),
    model: vi.fn(async (call: LoopModelCall) => {
      calls.push(call);
      return { text: JSON.stringify(reply(call)), model: "gpt-6.1-terra", usage: { inputTokens: inputTokens ?? Math.ceil(call.input.length / 4) + 300, outputTokens: 200, totalTokens: 0 } };
    }),
    ...extra,
  };
  return { s, calls, pages };
}

async function run(c: Case, s: Services, transformId: string, inputs: EntityRef[] = [{ kind: "case", id: c.id }]): Promise<Case> {
  const proposed = proposeStep(reg, c, transformId, inputs, NOW, { model: s.modelName });
  const step = proposed.steps.at(-1)!;
  const approved = approveStep(proposed, step.id);
  return runStep(reg, approved, step.id, s);
}

const lastStep = (c: Case) => c.steps.at(-1)!;

function verifyCase(objective = "Phim có nhân vật game dùng sấm sét và thầy giáo rình bắt"): Case {
  return addEntry(emptyCase("research", NOW, reg), objective, NOW);
}

/** What the fake model says for each part of a page: a real quote from the part, plus whatever the test adds. */
const quoteFrom = (call: LoopModelCall) => call.input.split("<<<PAGE\n")[1]!.split("\nPAGE>>>")[0]!;

describe("M3 loop: search, read once, quoted findings only", () => {
  it("search results are leads: they add sources with a snippet and no read", async () => {
    const web: Web = { pages: {}, search: { q1: [{ title: "Ace Lightning", url: "https://en.wikipedia.org/wiki/Ace_Lightning#top", description: "Ace Lightning is a British series" }, { title: "dup", url: "https://en.wikipedia.org/wiki/Ace_Lightning", description: "" }] } };
    const { s } = services(web, () => ({ queries: ["q1"] }));
    const c = await run(verifyCase(), s, "brave-search");
    expect(lastStep(c).status).toBe("done");
    expect(c.sources).toHaveLength(1);
    expect(c.sources[0]).toMatchObject({ snippet: "Ace Lightning is a British series", originGroup: "wikipedia.org", foundBy: { purpose: "search", query: "q1" } });
    expect(c.reads).toEqual([]);
    expect(c.claims.filter((x) => x.verdict === "TRUE")).toEqual([]);
    expect(lastStep(c).actualUsd).toBeGreaterThan(0.005);
    expect(lastStep(c).estimate.thirdParty).toBe("Brave Search API");
  });

  it("F1: a finding quoted from a search snippet of a page that was never read is not kept", async () => {
    const web: Web = { pages: { "https://a.example/ace": ACE }, search: { q: [{ title: "Ace", url: "https://a.example/ace", description: "" }, { title: "B", url: "https://b.example/only-snippet", description: "The teacher was played by Disney star John Smith in 2004." }] } };
    const { s, calls } = services(web, (call) => (call.schema === undefined || !call.instructions.startsWith("You read") ? { queries: ["q"] } : {
      findings: [
        { text: "Thầy giáo do John Smith đóng.", quote: "The teacher was played by Disney star John Smith in 2004.", claimId: null, relation: "none" },
        { text: "Thầy giáo Horace Cheseborough dùng radar tự chế.", quote: "The science teacher Horace Cheseborough builds a homemade radar", claimId: null, relation: "none" },
      ],
    }));
    let c = await run(verifyCase(), s, "brave-search");
    c = await run({ ...c, sources: c.sources.slice(0, 1) }, s, "read-page");
    c = { ...c, sources: [...c.sources, { id: "snip", url: "https://b.example/only-snippet", title: "B", publisher: "b", originGroup: "b.example", authority: "unknown", snippet: "The teacher was played by Disney star John Smith in 2004." }] };
    c = await run(c, s, "extract-findings");
    expect(calls.filter((x) => x.instructions === EXTRACT_RULES)).toHaveLength(1);
    expect(c.claims.map((x) => x.text)).toEqual(["Thầy giáo Horace Cheseborough dùng radar tự chế."]);
    expect(c.quotes[0]).toMatchObject({ verified: "verified" });
    expect(lastStep(c).log.join("\n")).toMatch(/Dropped a finding from https:\/\/a\.example\/ace: Not in the stored page text/);
    expect(validateCase(c)).toEqual([]);
  });

  it("F2: a fact from another page is dropped: each quote is checked against the page it was sent with", async () => {
    const web: Web = { pages: { "https://a.example/ace": ACE, "https://c.example/asia": OTHER }, search: {} };
    const { s } = services(web, (call) => {
      const part = quoteFrom(call);
      return part.includes("Cheseborough")
        ? { findings: [{ text: "Phim chiếu trên Disney Channel Asia năm 2004.", quote: "Disney Channel Asia aired a different line-up in 2004.", claimId: null, relation: "none" }] }
        : { findings: [{ text: "Disney Channel Asia có lịch phát khác năm 2004.", quote: "Disney Channel Asia aired a different line-up in 2004.", claimId: null, relation: "none" }] };
    });
    let c = verifyCase();
    c = addEntry(addEntry(c, "https://a.example/ace", NOW), "https://c.example/asia", NOW);
    c = await run(c, s, "read-page");
    c = await run(c, s, "extract-findings");
    expect(c.claims.filter((x) => x.origin === "finding")).toHaveLength(1);
    const q = c.quotes[0]!;
    const read = c.reads.find((r) => r.id === q.readRecordId)!;
    expect(c.sources.find((x) => x.id === read.sourceId)!.url).toBe("https://c.example/asia");
  });

  it("F3: an invented quote, or a page the app never read, never makes a finding", async () => {
    const web: Web = { pages: { "https://a.example/ace": ACE }, search: {} };
    const { s } = services(web, () => ({ findings: [{ text: "Bộ phim dài 52 tập.", quote: "The series ran for fifty-two episodes on Disney Channel.", claimId: null, relation: "none" }] }));
    let c = addEntry(verifyCase(), "https://a.example/ace", NOW);
    c = addEntry(c, "https://invented.example/never-fetched", NOW);
    c = await run(c, s, "read-page");
    expect(c.reads.find((r) => r.sourceId === c.sources[1]!.id)).toMatchObject({ level: "failed" });
    c = await run(c, s, "extract-findings");
    expect(c.claims).toEqual([]);
    expect(c.quotes).toEqual([]);
  });

  it("F4: a long page is sent in parts; when the cap stops it, the record says how many parts the model read", async () => {
    const long = Array.from({ length: 90 }, (_, i) => `Paragraph ${i}: ${"lightning hero and the snooping teacher ".repeat(20)}`).join("\n");
    expect(chunkText(long).length).toBeGreaterThan(2);
    const web: Web = { pages: { "https://long.example/": long }, search: {} };
    // Each part costs far more than estimated ($0.09 against about $0.012), so the cap is reached inside the step.
    const { s } = services(web, () => ({ findings: [] }), {}, 90_000);
    let c = addEntry(verifyCase(), "https://long.example/", NOW);
    c = await run(c, s, "read-page");
    expect(c.reads[0]).toMatchObject({ level: "full", coveragePct: 100 });
    c = { ...c, steps: [...c.steps, { id: "spent", transformId: "legacy-ask", label: "x", inputIds: [], estimate: { usd: 0, basis: "" }, actualUsd: 0.9, status: "done", log: [], createdAt: NOW, turn: c.turn }] };
    c = await run(c, s, "extract-findings");
    const total = chunkText((await s.pages!.get(c.reads[0]!.pageHash))!).length;
    expect(total).toBeGreaterThan(2);
    expect(c.modelReads).toEqual([expect.objectContaining({ chunksSent: 1, chunksTotal: total })]);
    expect(lastStep(c).log.join("\n")).toMatch(new RegExp(`the model read 1 of ${total} parts before the cap`));
    expect(committedUsd(c)).toBeLessThanOrEqual(1);
  });

  it("never sends a page to the model twice, not even the same text under another URL", async () => {
    const web: Web = { pages: { "https://a.example/ace": ACE, "https://copy.example/ace": ACE }, search: {} };
    const { s, calls } = services(web, (call) => ({ findings: [{ text: "Ace bắn sét từ súng đeo cổ tay.", quote: quoteFrom(call).split("\n")[3]!, claimId: null, relation: "none" }] }));
    let c = addEntry(addEntry(verifyCase(), "https://a.example/ace", NOW), "https://copy.example/ace", NOW);
    c = await run(c, s, "read-page");
    c = await run(c, s, "extract-findings");
    c = await run(c, s, "extract-findings");
    const extract = calls.filter((x) => x.instructions === EXTRACT_RULES);
    expect(extract).toHaveLength(1);
    expect(c.modelReads).toHaveLength(1);
    expect(lastStep(c).log).toContain("2 pages were already sent to the model and are not sent again.");
    expect(lastStep(c).actualUsd).toBe(0);
  });

  it("counts two copies of one article on different sites as one independent source", async () => {
    const web: Web = { pages: { "https://a.example/ace": `${MENU}\n${ACE}`, "https://mirror.example.net/ace": ACE_MIRROR }, search: {} };
    const line = "The science teacher Horace Cheseborough builds a homemade radar to track the game characters.";
    const { s } = services(web, () => ({ findings: [{ text: "Thầy giáo dùng radar tự chế.", quote: line, claimId: null, relation: "none" }] }));
    let c = addEntry(addEntry(verifyCase(), "https://a.example/ace", NOW), "https://mirror.example.net/ace", NOW);
    c = await run(c, s, "read-page");
    expect(c.sources[1]!.originGroup).toBe(c.sources[0]!.originGroup);
    expect(lastStep(c).log.join("\n")).toMatch(/is a copy of origin a\.example: counted as one source/);
    c = await run(c, s, "extract-findings");
    // Both pages gave the same finding text; the second is not added again, and its quote would count once anyway.
    const quoteIds = c.quotes.map((q) => q.id);
    expect(independentOrigins(c, quoteIds)).toBe(1);
    expect(isCopy(shingles(`${MENU}\n${ACE}`), shingles(OTHER.repeat(5)))).toBe(false);
  });

  it("a claim with quotes on both sides is CONFLICTED; only against is FALSE; nothing quoted stays INSUFFICIENT", async () => {
    const web: Web = { pages: { "https://a.example/ace": ACE, "https://c.example/asia": OTHER }, search: {} };
    let c = addEntry(verifyCase("Kiểm khẳng định"), "Ace Lightning từng chiếu trên Disney Channel", NOW);
    const claimId = c.claims[0]!.id;
    const { s } = services(web, (call) => {
      const part = quoteFrom(call);
      return part.includes("CBBC")
        ? { findings: [{ text: "Phim chiếu trên CBBC 2002-2005.", quote: "aired on CBBC from 2002 to 2005", claimId, relation: "supports" }] }
        : { findings: [{ text: "Lịch Disney Channel Asia 2004 không có phim này.", quote: "The lightning hero series is not listed in its schedule for that year.", claimId, relation: "contradicts" }] };
    });
    c = addEntry(addEntry(c, "https://a.example/ace", NOW), "https://c.example/asia", NOW);
    c = await run(c, s, "read-page");
    c = await run(c, s, "extract-findings");
    const claim = c.claims.find((x) => x.id === claimId)!;
    expect(claim.verdict).toBe("CONFLICTED");
    expect(displayVerdict(c, claim)).toBe("CONFLICTED");
    expect(claim.quoteIds).toHaveLength(2);
    const against = c.claims.find((x) => x.stance?.relation === "contradicts")!;
    const onlyAgainst = { ...c, claims: c.claims.filter((x) => x.stance?.relation !== "supports").map((x) => (x.id === claimId ? { ...x, quoteIds: against.quoteIds } : x)) };
    expect(assessClaim(onlyAgainst, claimId)?.verdict).toBe("FALSE");
    const nothing = { ...c, claims: [{ ...claim, quoteIds: [], readIds: [c.reads[0]!.id] }] };
    expect(assessClaim(nothing, claimId)?.verdict).toBe("INSUFFICIENT");
  });

  it("0.3.1: in VERIFY the first line is also the claim that gets a verdict", async () => {
    let c = addEntry(emptyCase("verify", NOW, reg), "Ace Lightning từng chiếu trên Disney Channel", NOW);
    expect(c.taskSpec.objective).toBe("Ace Lightning từng chiếu trên Disney Channel");
    expect(c.claims).toEqual([expect.objectContaining({ text: "Ace Lightning từng chiếu trên Disney Channel", verdict: "UNCHECKED" })]);
    const claimId = c.claims[0]!.id;
    const web: Web = { pages: { "https://c.example/asia": OTHER }, search: {} };
    const { s, calls } = services(web, () => ({ findings: [{ text: "Lịch Disney Channel Asia 2004 không có phim này.", quote: "The lightning hero series is not listed in its schedule for that year.", claimId, relation: "contradicts" }] }));
    c = await run(addEntry(c, "https://c.example/asia", NOW), s, "read-page");
    c = await run(c, s, "extract-findings");
    expect(calls[0]!.input).toContain(claimId);
    expect(c.claims.find((x) => x.id === claimId)!.verdict).toBe("FALSE");
    expect(addEntry(emptyCase("research", NOW, reg), "Câu hỏi", NOW).claims).toEqual([]);
  });

  it("finds counterevidence and sources of another origin for a claim", async () => {
    const web: Web = { pages: {}, search: {
      c1: [{ title: "Myth", url: "https://debunk.example/ace", description: "" }],
      "Ace Lightning aired on CBBC -site:a.example": [{ title: "Same site", url: "https://www.a.example/other", description: "" }, { title: "BBC", url: "https://www.bbc.co.uk/ace", description: "" }],
    } };
    const { s } = services(web, () => ({ queries: ["c1"] }));
    let c = addEntry(verifyCase("Kiểm"), "Ace Lightning aired on CBBC", NOW);
    const claimId = c.claims[0]!.id;
    c = { ...c, sources: [{ id: "s0", url: "https://a.example/ace", title: "A", publisher: "a", originGroup: "a.example", authority: "unknown" }],
      reads: [{ id: "r0", sourceId: "s0", level: "full", coveragePct: 100, pageHash: "h", readAt: NOW, how: "app" }],
      quotes: [{ id: "q0", readRecordId: "r0", text: "aired on CBBC from 2002 to 2005", verified: "verified" }] };
    c = { ...c, claims: c.claims.map((x) => ({ ...x, verdict: "TRUE" as const, quoteIds: ["q0"] })) };
    c = await run(c, s, "find-counterevidence", [{ kind: "claim", id: claimId }]);
    expect(c.sources.at(-1)).toMatchObject({ url: "https://debunk.example/ace", foundBy: { purpose: "counter", forClaimId: claimId } });
    c = await run(c, s, "find-independent-source", [{ kind: "claim", id: claimId }]);
    expect(lastStep(c).status).toBe("done");
    expect(c.sources.at(-1)).toMatchObject({ url: "https://www.bbc.co.uk/ace", originGroup: "bbc.co.uk", foundBy: { purpose: "independent" } });
    expect(c.sources.some((x) => x.url === "https://www.a.example/other")).toBe(false);
    expect(siteOf("https://m.en.wikipedia.org/wiki/X")).toBe("wikipedia.org");
  });

  it("proposes the default chain within the depth: search, read, extract, counterevidence, independent source", async () => {
    let c = addEntry(verifyCase("Kiểm"), "Ace Lightning aired on CBBC", NOW);
    expect(nextLoopStep(c)?.transformId).toBe("clarify-request");
    c = { ...c, steps: [{ id: "s0", transformId: "clarify-request", label: "", inputIds: [`case:${c.id}`], estimate: { usd: 0, basis: "" }, status: "skipped", log: [], createdAt: NOW, turn: 1 }] };
    expect(nextLoopStep(c)?.transformId).toBe("brave-search");
    c = { ...c, steps: [...c.steps, { id: "s1", transformId: "brave-search", label: "", inputIds: [`case:${c.id}`], estimate: { usd: 0, basis: "" }, status: "done", log: [], createdAt: NOW, turn: 1 }],
      sources: Array.from({ length: 8 }, (_, i) => ({ id: `s${i}`, url: `https://x${i}.example/`, title: "", publisher: "", originGroup: `x${i}.example`, authority: "unknown" as const })) };
    expect(nextLoopStep(c)?.transformId).toBe("read-page");
    expect(readBudgetLeft(c)).toBe(6);
    c = { ...c, reads: c.sources.slice(0, 6).map((x, i) => ({ id: `r${i}`, sourceId: x.id, level: "full" as const, coveragePct: 100, pageHash: `h${i}`, readAt: NOW, how: "app" as const })) };
    expect(nextLoopStep(c)?.transformId).toBe("extract-findings");
    c = { ...c, modelReads: c.reads.map((r, i) => ({ id: `m${i}`, pageHash: r.pageHash, readRecordId: r.id, stepId: "x", model: "m", chunksSent: 1, chunksTotal: 1, charsSent: 1, at: NOW })) };
    // NORMAL reads 6 pages: the budget is used, so the loop stops there.
    expect(nextLoopStep(c)).toBeNull();
    c = { ...c, taskSpec: { ...c.taskSpec, depth: "EXTENSIVE" } };
    expect(nextLoopStep(c)?.transformId).toBe("read-page");
    c = { ...c, sources: c.sources.slice(0, 6) };
    expect(nextLoopStep(c)).toMatchObject({ transformId: "find-counterevidence", inputs: [{ kind: "claim", id: c.claims[0]!.id }] });
  });

  it("asks the model with fixed rules and no reasoning effort, and stops at a missing model", async () => {
    const web: Web = { pages: { "https://a.example/ace": ACE }, search: {} };
    const { s, calls } = services(web, () => ({ findings: [] }));
    let c = await run(addEntry(verifyCase(), "https://a.example/ace", NOW), s, "read-page");
    c = await run(c, s, "extract-findings");
    expect(calls[0]).toMatchObject({ instructions: EXTRACT_RULES, effort: "none" });
    expect(calls[0]!.input).toContain("(part 1 of 1)");
    const noModel = await run(addEntry(verifyCase(), "https://b.example/", NOW), { ...s, model: undefined }, "brave-search");
    expect(lastStep(noModel)).toMatchObject({ status: "failed" });
  });
});

describe("M3 page reader: PDF, blocked pages, long pages", () => {
  const ok = (url: string, body: string, contentType = "text/html"): RawFetch => ({ finalUrl: url, status: 200, contentType, body, truncated: false });

  it("retries a 403 once with browser headers", async () => {
    const seen: Array<FetchOptions | undefined> = [];
    const read = createPageReader(async (url, _t, _s, opts) => {
      seen.push(opts);
      if (!opts?.browserLike) throw new Error(`HTTP 403 while fetching '${url}'`);
      return ok(url, "<p>Raspberry Pi 5 is priced from $50 for the 2GB model.</p>");
    }, new MemoryPageStore());
    const page = await read("https://www.raspberrypi.com/products/raspberry-pi-5/");
    expect(page.text).toContain("priced from $50");
    expect(page.note).toBe("The site answered HTTP 403 to the app; read with browser headers.");
    expect(seen.map((o) => !!o?.browserLike)).toEqual([false, true]);
    expect(seen[0]).toMatchObject({ allowPdf: true, maxBytes: 24 * 1024 * 1024 });
  });

  it("reads the Wayback Machine copy when the site still refuses, and says so", async () => {
    const urls: string[] = [];
    const read = createPageReader(async (url) => {
      urls.push(url);
      if (url.startsWith("https://archive.org/wayback/available")) {
        return ok(url, JSON.stringify({ archived_snapshots: { closest: { available: true, status: "200", timestamp: "20261201093000", url: "http://web.archive.org/web/20261201093000/https://blocked.example/p" } } }), "application/json");
      }
      if (url.startsWith("https://web.archive.org/")) return ok(url, "<p>Archived text of the blocked page, long enough.</p>");
      throw new Error(`HTTP 403 while fetching '${url}'`);
    }, new MemoryPageStore());
    const page = await read("https://blocked.example/p");
    expect(urls.at(-1)).toBe("https://web.archive.org/web/20261201093000id_/https://blocked.example/p");
    expect(page.note).toBe("The site answered HTTP 403; read the Wayback Machine copy of 2026-12-01, which may differ from the live page.");
    await expect(createPageReader(async (url) => { throw new Error(`HTTP 404 while fetching '${url}'`); }, new MemoryPageStore())("https://x.example/"))
      .rejects.toThrow("HTTP 404");
  });

  it("accepts the text of a PDF and stores it by hash with its URL", async () => {
    const pages = new MemoryPageStore();
    const put = vi.spyOn(pages, "put");
    const read = createPageReader(async (url) => ok(url, "Annual report 2004\nDisney Channel Asia schedule", "application/pdf"), pages);
    const page = await read("https://example.org/report.pdf");
    expect(page.note).toBe("Text taken from the PDF.");
    expect(put).toHaveBeenCalledWith(page.pageHash, page.text, "https://example.org/report.pdf");
    expect(page.pageHash).toBe(await sha256Hex(page.text));
  });
});

describe("M3 cost: prompt cache", () => {
  it("prices cache writes at 1.25 times input and reads at the cached rate", () => {
    expect(CACHE_WRITE_FACTOR).toBe(1.25);
    // gpt-6.1-terra: $1 input, $0.05 cached, $5 output per 1M tokens.
    expect(modelCostUsd("gpt-6.1-terra", 1_000_000, 0, 0, 1_000_000)).toBeCloseTo(1.25, 6);
    expect(modelCostUsd("gpt-6.1-terra", 1_000_000, 0, 500_000, 0)).toBeCloseTo(0.525, 6);
    expect(modelCostUsd("gpt-6.1-terra", 1_000_000, 100_000, 400_000, 100_000)).toBeCloseTo(0.5 + 0.02 + 0.125 + 0.5, 6);
  });

  function capture(baseUrl: string, model: string, apiMode: "responses" | "chat_completions") {
    const bodies: Array<Record<string, unknown>> = [];
    const transport: HttpTransport = {
      async json(req) {
        bodies.push(JSON.parse(req.body ?? "{}"));
        return { status: 200, body: JSON.stringify({ output_text: "{}", usage: { input_tokens: 3000, output_tokens: 5, total_tokens: 3005, input_tokens_details: { cached_tokens: 1100, cache_write_tokens: 0 } } }) };
      },
      async stream() { return { status: 200, body: "" }; },
    };
    const adapter = new OpenAICompatibleAdapter({ ...DEFAULT_APP_SETTINGS.profiles[0]!, baseUrl, model, apiMode }, transport);
    return { adapter, bodies };
  }

  it("puts the fixed rules first with the only cache breakpoint on the OpenAI Responses API", async () => {
    const { adapter, bodies } = capture("https://api.openai.com/v1", "gpt-6.1-terra", "responses");
    const res = await adapter.complete({ instructions: "STATIC RULES. dynamic state", cacheablePrefixChars: 13, messages: [{ role: "user", content: "q" }], reasoningEffort: "none" });
    expect(res.usage).toMatchObject({ cachedTokens: 1100 });
    const body = bodies[0]!;
    expect(body.instructions).toBeUndefined();
    expect(body.prompt_cache_options).toEqual({ mode: "explicit" });
    expect(body.reasoning).toEqual({ effort: "none" });
    expect(body.input).toEqual([
      { role: "developer", content: [{ type: "input_text", text: "STATIC RULES.", prompt_cache_breakpoint: { mode: "explicit" } }] },
      { role: "developer", content: [{ type: "input_text", text: " dynamic state" }] },
      { role: "user", content: "q" },
    ]);
  });

  it("leaves other endpoints and older models as before", async () => {
    for (const [url, model, mode] of [["https://example.com/v1", "gpt-6.1-terra", "responses"], ["https://api.openai.com/v1", "gpt-4o", "responses"], ["https://api.openai.com/v1", "gpt-6.1-terra", "chat_completions"]] as const) {
      const { adapter, bodies } = capture(url, model, mode);
      await adapter.complete({ instructions: "STATIC RULES. dynamic", cacheablePrefixChars: 13, messages: [{ role: "user", content: "q" }] }).catch(() => undefined);
      expect(bodies[0]!.prompt_cache_options).toBeUndefined();
    }
  });

  it("the old pipeline marks its application context and protocol as the cached prefix", async () => {
    const requests: ModelRequest[] = [];
    const adapter: ModelAdapter = {
      profile: DEFAULT_APP_SETTINGS.profiles[0]!,
      complete: async (r) => { requests.push(r); return { text: JSON.stringify({ tasks: [], nextStep: { action: "RESPOND", answer: "ok", sourceIds: [], currentCheckSourceIds: [], complete: true }, evaluations: [] }), model: "fake" }; },
      stream: async (r) => adapter.complete(r),
      testConnection: async () => ({ ok: true, detail: "" }),
    };
    await runCentralHubTurn({ mainAdapter: adapter, userText: "hello", history: [] }).catch(() => undefined);
    expect(requests.length).toBeGreaterThan(0);
    const r = requests[0]!;
    expect(r.instructions.slice(0, r.cacheablePrefixChars)).toBe(`${APPLICATION_CONTEXT}\n\n${PROTOCOL}\n`);
  });
});

describe("M3 SQLite store", () => {
  function fakeBridge(): AisStoreBridge & { pages: Map<string, string>; cases: Map<string, string> } {
    const pages = new Map<string, string>();
    const cases = new Map<string, string>();
    return {
      pages, cases,
      putPage: async (h, _u, t) => { if (!pages.has(h)) pages.set(h, t); },
      getPage: async (h) => pages.get(h) ?? null,
      searchPages: async (q) => [...pages.entries()].filter(([, t]) => t.includes(q)).map(([hash, t]) => ({ hash, url: "", snippet: t.slice(0, 20) })),
      listCases: async () => [...cases.values()],
      saveCase: async (id, json) => { cases.set(id, json); },
      removeCase: async (id) => { cases.delete(id); },
    };
  }

  it("is the sqlite slot, keeps cases as JSON and never writes sample cases", async () => {
    const db = fakeBridge();
    const store = new SqliteCaseStore(db);
    expect(SLOTS.find((x) => x.id === "sqlite")!.probe(reg, store)).toBe("plugged");
    const c = emptyCase("verify", NOW, reg);
    await store.save(c);
    await store.save({ ...c, id: "sample", sample: true });
    expect((await store.list()).map((x) => x.id)).toEqual([c.id]);
    await store.remove(c.id);
    expect(await store.list()).toEqual([]);
  });

  it("copies local cases and pages into SQLite once", async () => {
    const mem = new Map<string, string>();
    const storage = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => { mem.set(k, v); } };
    const local = new JsonLocalCaseStore(storage);
    await local.save(emptyCase("research", NOW, reg));
    const localPages = new MemoryPageStore();
    await localPages.put("h1", "page one");
    const db = fakeBridge();
    const first = await migrateLocalToSqlite(storage, local, localPages, ["h1", "missing"], new SqliteCaseStore(db), new SqlitePageStore(db));
    expect(first).toEqual({ cases: 1, pages: 1 });
    expect(await migrateLocalToSqlite(storage, local, localPages, ["h1"], new SqliteCaseStore(db), new SqlitePageStore(db))).toBeNull();
    expect(await new SqlitePageStore(db).search("one")).toHaveLength(1);
    expect(db.cases.size).toBe(1);
  });
});
