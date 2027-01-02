import type { Case, Claim, ClueMatch, Quote, ReadRecord, Verdict } from "./types";

export class EvidenceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EvidenceError";
  }
}

export interface Violation {
  entityId: string;
  rule: string;
  message: string;
}

const NEEDS_QUOTE: ReadonlySet<Verdict> = new Set(["TRUE", "FALSE", "CONFLICTED"]);

function quoteIndex(c: Pick<Case, "quotes" | "reads">) {
  const reads = new Map(c.reads.map((r) => [r.id, r]));
  const quotes = new Map(c.quotes.map((q) => [q.id, q]));
  return { reads, quotes };
}

/** A quote can support a verdict only if it came from a page that was actually read, not a snippet. */
export function quoteCanSupport(quote: Quote | undefined, read: ReadRecord | undefined): boolean {
  if (!quote || !read) return false;
  if (quote.verified === "not_found") return false;
  return read.level === "full" || read.level === "partial" || read.level === "unmeasured";
}

export function readRecordViolations(read: ReadRecord): Violation[] {
  const out: Violation[] = [];
  if (read.coveragePct === null) {
    if (read.level !== "partial") out.push({ entityId: read.id, rule: "unknown-coverage-is-partial", message: "Only a partial read may have unknown coverage." });
    return out;
  }
  if (read.coveragePct < 0 || read.coveragePct > 100) {
    out.push({ entityId: read.id, rule: "coverage-range", message: "coveragePct must be within 0..100." });
  }
  if (read.level === "full" && read.coveragePct !== 100) {
    out.push({ entityId: read.id, rule: "full-means-100", message: "A read marked full must cover 100% of the page." });
  }
  if (read.level === "partial" && read.coveragePct >= 100) {
    out.push({ entityId: read.id, rule: "partial-below-100", message: "A partial read must cover less than 100%." });
  }
  return out;
}

export function claimViolations(c: Pick<Case, "quotes" | "reads" | "sources">, claim: Claim): Violation[] {
  const { reads, quotes } = quoteIndex(c);
  const out: Violation[] = [];
  const supporting = claim.quoteIds.filter((id) => {
    const q = quotes.get(id);
    return quoteCanSupport(q, q ? reads.get(q.readRecordId) : undefined);
  });
  if (NEEDS_QUOTE.has(claim.verdict) && supporting.length === 0) {
    out.push({ entityId: claim.id, rule: "verdict-needs-quote", message: `${claim.verdict} needs at least one quote from a page that was read.` });
  }
  if (claim.verdict === "CONFLICTED" && supporting.length < 2) {
    out.push({ entityId: claim.id, rule: "conflict-needs-two", message: "CONFLICTED needs quotes on both sides." });
  }
  for (const id of claim.quoteIds) {
    if (!quotes.has(id)) out.push({ entityId: claim.id, rule: "quote-exists", message: `Quote ${id} does not exist.` });
  }
  return out;
}

export function matchViolations(c: Pick<Case, "quotes" | "reads" | "clues">, match: ClueMatch): Violation[] {
  const out: Violation[] = [];
  const clue = c.clues.find((x) => x.id === match.clueId);
  const id = `${match.candidateId}:${match.clueId}`;
  if (clue?.role === "context" && (match.state === "match" || match.state === "contradiction")) {
    out.push({ entityId: id, rule: "context-not-compared", message: "A context clue is never compared with the work's attributes." });
  }
  if (match.state === "match" || match.state === "contradiction") {
    const { reads, quotes } = quoteIndex(c);
    const ok = match.quoteIds.some((q) => {
      const quote = quotes.get(q);
      return quoteCanSupport(quote, quote ? reads.get(quote.readRecordId) : undefined);
    });
    if (!ok) out.push({ entityId: id, rule: "match-needs-quote", message: `${match.state} needs a quote from a page that was read.` });
  }
  return out;
}

/** Every rule the case breaks. An empty list means the case is consistent. */
export function validateCase(c: Case): Violation[] {
  const out: Violation[] = [];
  c.reads.forEach((r) => out.push(...readRecordViolations(r)));
  const readIds = new Set(c.reads.map((r) => r.id));
  c.quotes.forEach((q) => {
    if (!readIds.has(q.readRecordId)) out.push({ entityId: q.id, rule: "quote-has-read", message: "A quote must come from a read record." });
  });
  c.claims.forEach((cl) => out.push(...claimViolations(c, cl)));
  c.matches.forEach((m) => out.push(...matchViolations(c, m)));
  c.candidates.forEach((k) => {
    if ((k.status === "excluded" || k.status === "REJECTED_BY_USER") && !k.statusReason) {
      out.push({ entityId: k.id, rule: "status-reason", message: "An excluded or rejected candidate keeps its reason." });
    }
  });
  const quoteIds = new Set(c.quotes.map((q) => q.id));
  c.offers.forEach((o) => {
    if (o.price && !quoteIds.has(o.price.quoteId)) {
      out.push({ entityId: o.id, rule: "price-needs-quote", message: "A price is shown only with a quote from the seller page." });
    }
  });
  return out;
}

/**
 * Create a claim, refusing a verdict the evidence does not carry. Use this everywhere a claim is made;
 * a transform that cannot quote must produce INSUFFICIENT.
 */
export function makeClaim(c: Pick<Case, "quotes" | "reads" | "sources">, claim: Claim): Claim {
  const problems = claimViolations(c, claim);
  if (problems.length) throw new EvidenceError(problems.map((p) => p.message).join(" "));
  return claim;
}

/** The verdict to show. Stored data that breaks the rules is shown as INSUFFICIENT, never as TRUE or FALSE. */
export function displayVerdict(c: Case, claim: Claim): Verdict {
  return claimViolations(c, claim).length ? "INSUFFICIENT" : claim.verdict;
}

/** Number of independent origins behind a set of quotes. Same-origin copies count once. */
export function independentOrigins(c: Case, quoteIds: readonly string[]): number {
  const { reads, quotes } = quoteIndex(c);
  const sources = new Map(c.sources.map((s) => [s.id, s]));
  const groups = new Set<string>();
  for (const id of quoteIds) {
    const q = quotes.get(id);
    const r = q ? reads.get(q.readRecordId) : undefined;
    const s = r ? sources.get(r.sourceId) : undefined;
    if (s && quoteCanSupport(q, r)) groups.add(s.originGroup);
  }
  return groups.size;
}

export function quoteContext(c: Case, quoteId: string) {
  const quote = c.quotes.find((q) => q.id === quoteId);
  const read = quote ? c.reads.find((r) => r.id === quote.readRecordId) : undefined;
  const source = read ? c.sources.find((s) => s.id === read.sourceId) : undefined;
  return { quote, read, source };
}

/**
 * The verdict a claim's evidence carries, worked out in code. Quotes count only once the verifier
 * found them in the stored page. A finding read in a page speaks for or against the claim it is
 * linked to; the claim's own quotes speak for it. Both sides give CONFLICTED.
 */
export function assessClaim(c: Pick<Case, "claims" | "quotes" | "reads">, claimId: string): { verdict: Verdict; quoteIds: string[] } | null {
  const claim = c.claims.find((x) => x.id === claimId);
  if (!claim) return null;
  const quotes = new Map(c.quotes.map((q) => [q.id, q]));
  const reads = new Map(c.reads.map((r) => [r.id, r]));
  const verified = (id: string) => {
    const q = quotes.get(id);
    return !!q && q.verified === "verified" && quoteCanSupport(q, reads.get(q.readRecordId));
  };
  const linked = c.claims.filter((x) => x.stance?.claimId === claimId);
  // A claim's list also holds the quotes of its linked findings; those count on the finding's side only.
  const viaFindings = new Set(linked.flatMap((x) => x.quoteIds));
  const own = claim.quoteIds.filter((id) => !viaFindings.has(id));
  const supports = [...own, ...linked.filter((x) => x.stance!.relation === "supports").flatMap((x) => x.quoteIds)].filter(verified);
  const against = linked.filter((x) => x.stance!.relation === "contradicts").flatMap((x) => x.quoteIds).filter(verified);
  const quoteIds = [...new Set([...supports, ...against])];
  if (supports.length && against.length) return { verdict: "CONFLICTED", quoteIds };
  if (supports.length) return { verdict: "TRUE", quoteIds };
  if (against.length) return { verdict: "FALSE", quoteIds };
  return { verdict: (claim.readIds?.length ?? 0) > 0 ? "INSUFFICIENT" : claim.verdict === "UNCHECKED" ? "UNCHECKED" : "INSUFFICIENT", quoteIds: claim.quoteIds };
}
