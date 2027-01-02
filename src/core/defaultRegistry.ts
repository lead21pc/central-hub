import { NICHE_MODULES } from "../niches/modules";
import { pageReaderAdapter } from "../sources/pageReader";
import { TRANSFORMS } from "../transforms/catalog";
import { quoteInPageVerifier } from "./read/quoteVerifier";
import { Registry, type ReadPageResult } from "./registry";

export interface DefaultRegistryOptions {
  /** The page reader, when the app can fetch pages (the desktop app). */
  readPage?: (url: string, signal?: AbortSignal) => Promise<ReadPageResult>;
}

/** The registry the app starts with. Later milestones add their adapters and verifiers here. */
export function createDefaultRegistry(options: DefaultRegistryOptions = {}): Registry {
  const reg = new Registry();
  NICHE_MODULES.forEach((m) => reg.registerNiche(m));
  TRANSFORMS.forEach((t) => reg.registerTransform(t));
  reg.registerSourceAdapter(pageReaderAdapter(options.readPage));
  reg.registerSourceAdapter({ id: "brave", label: "Brave Search", milestone: "M3", thirdParty: "Brave Search API" });
  reg.registerVerifier(quoteInPageVerifier);
  return reg;
}
