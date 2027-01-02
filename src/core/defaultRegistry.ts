import { NICHE_MODULES } from "../niches/modules";
import { pageReaderAdapter } from "../sources/pageReader";
import { TRANSFORMS } from "../transforms/catalog";
import { quoteInPageVerifier } from "./read/quoteVerifier";
import { Registry, type ReadPageResult, type SearchHit } from "./registry";

export interface DefaultRegistryOptions {
  /** The page reader, when the app can fetch pages (the desktop app). */
  readPage?: (url: string, signal?: AbortSignal) => Promise<ReadPageResult>;
  /** Brave web search, when the desktop app has a Brave key. */
  search?: (query: string, count: number, signal?: AbortSignal) => Promise<SearchHit[]>;
}

/** The registry the app starts with. Later milestones add their adapters and verifiers here. */
export function createDefaultRegistry(options: DefaultRegistryOptions = {}): Registry {
  const reg = new Registry();
  NICHE_MODULES.forEach((m) => reg.registerNiche(m));
  TRANSFORMS.forEach((t) => reg.registerTransform(t));
  reg.registerSourceAdapter(pageReaderAdapter(options.readPage));
  reg.registerSourceAdapter({ id: "brave", label: "Brave Search", milestone: "M3", thirdParty: "Brave Search API", ...(options.search ? { search: options.search } : {}) });
  reg.registerVerifier(quoteInPageVerifier);
  return reg;
}
