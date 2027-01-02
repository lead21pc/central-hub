/**
 * Package rules of M4: for Technical, Shopping and Food, the fields a request must give, the kinds
 * of conditions with their default strength and how code checks them, the order in which conditions
 * break ties, and the channels a search should cover. The rules are data files next to this one;
 * AT reads them to build a TaskSpec, and code reads them to check offers.
 */
import type { ConditionCheck, NicheId } from "../../core/types";
import foodJson from "./food.json";
import shoppingJson from "./shopping.json";
import technicalJson from "./technical.json";

export type CheckKind = ConditionCheck["kind"];

export interface RequiredField { id: string; label: string; question: string }
export interface ConditionKind { id: string; label: string; strength: "HARD" | "SOFT"; check: CheckKind }
export interface Channel { id: string; label: string; site?: string }

export interface PackageRules {
  id: "technical" | "shopping" | "food";
  label: string;
  niches: NicheId[];
  required: RequiredField[];
  conditionKinds: ConditionKind[];
  /** Allergen or ingredient names, each with the words that name it on a page. */
  terms: Record<string, string[]>;
  /** Condition kind ids in the order they break ties. */
  priority: string[];
  channels: Channel[];
}

const NICHES: NicheId[] = ["verify", "research", "shopping", "food", "movie", "music"];
const CHECKS: CheckKind[] = ["max_price", "excludes", "quote"];

const str = (x: unknown): x is string => typeof x === "string" && x.trim().length > 0;

/** Refuses a rules file that code could not apply, naming the first problem. */
export function validateRules(x: unknown): PackageRules {
  const r = x as Partial<PackageRules>;
  const fail = (why: string): never => { throw new Error(`Package rules ${String(r?.id)}: ${why}`); };
  if (r?.id !== "technical" && r?.id !== "shopping" && r?.id !== "food") fail("unknown id");
  if (!str(r.label)) fail("label missing");
  if (!Array.isArray(r.niches) || !r.niches.length || r.niches.some((n) => !NICHES.includes(n))) fail("niches must be known niche ids");
  if (!Array.isArray(r.required) || r.required.some((f) => !str(f?.id) || !str(f.label) || !str(f.question))) fail("each required field needs id, label and question");
  if (!Array.isArray(r.conditionKinds) || !r.conditionKinds.length) fail("conditionKinds missing");
  for (const k of r.conditionKinds!) {
    if (!str(k?.id) || !str(k.label)) fail("each condition kind needs id and label");
    if (k.strength !== "HARD" && k.strength !== "SOFT") fail(`condition kind ${k.id}: strength must be HARD or SOFT`);
    if (!CHECKS.includes(k.check)) fail(`condition kind ${k.id}: unknown check ${String(k.check)}`);
  }
  const kinds = new Set(r.conditionKinds!.map((k) => k.id));
  if (kinds.size !== r.conditionKinds!.length) fail("condition kind ids repeat");
  if (!kinds.has("other")) fail("a condition kind \"other\" is needed for conditions no rule names");
  if (typeof r.terms !== "object" || r.terms === null || Object.values(r.terms).some((v) => !Array.isArray(v) || !v.length || v.some((t) => !str(t)))) fail("terms must map a name to a list of words");
  if (!Array.isArray(r.priority) || r.priority.some((p) => !kinds.has(p))) fail("priority must list condition kind ids");
  if (!Array.isArray(r.channels) || r.channels.some((c) => !str(c?.id) || !str(c.label) || (c.site !== undefined && !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(c.site)))) fail("each channel needs id, label and an optional bare domain");
  return r as PackageRules;
}

export const PACKAGE_RULES: PackageRules[] = [technicalJson, shoppingJson, foodJson].map(validateRules);

/** The package whose rules apply to a niche. Movie and Music have none: their rules come in M5. */
export function rulesFor(niche: NicheId): PackageRules | undefined {
  return PACKAGE_RULES.find((r) => r.niches.includes(niche));
}

const fold = (s: string) => s.normalize("NFC").toLowerCase();

/**
 * The words code looks for to check an "excludes" condition: the words of every named ingredient
 * the condition mentions (e.g. "dị ứng tôm" gives tôm, tép, shrimp, prawn), plus any words the
 * request gave that no name covers.
 */
export function excludeTerms(rules: PackageRules, conditionText: string, extra: string[] = []): string[] {
  const text = fold(conditionText);
  const out = new Set<string>();
  for (const [name, words] of Object.entries(rules.terms)) {
    if (containsWord(text, fold(name))) words.forEach((w) => out.add(fold(w)));
  }
  for (const w of extra) if (str(w)) out.add(fold(w.trim()));
  return [...out];
}

/** Whether `word` stands in `text` as a whole word or phrase, so "cá" does not match "các". */
export function containsWord(text: string, word: string): boolean {
  return findWord(text, word) >= 0;
}

/** Offset of the first whole-word match of `word` in `text`, comparing case-insensitively, or -1. */
export function findWord(text: string, word: string): number {
  const hay = fold(text);
  const needle = fold(word);
  if (!needle) return -1;
  const isLetter = (ch: string | undefined) => !!ch && /[\p{L}\p{N}]/u.test(ch);
  for (let i = hay.indexOf(needle); i >= 0; i = hay.indexOf(needle, i + 1)) {
    if (!isLetter(hay[i - 1]) && !isLetter(hay[i + needle.length])) return i;
  }
  return -1;
}
