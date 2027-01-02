import { NICHE_MODULES } from "../niches/modules";
import { TRANSFORMS } from "../transforms/catalog";
import { Registry } from "./registry";

/** The registry the app starts with. Later milestones add their adapters and verifiers here. */
export function createDefaultRegistry(): Registry {
  const reg = new Registry();
  NICHE_MODULES.forEach((m) => reg.registerNiche(m));
  TRANSFORMS.forEach((t) => reg.registerTransform(t));
  reg.registerSourceAdapter({ id: "page-reader", label: "Đọc trang", milestone: "M2" });
  reg.registerSourceAdapter({ id: "brave", label: "Brave Search", milestone: "M3", thirdParty: "Brave Search API" });
  reg.registerVerifier({ id: "quote-in-page", label: "Đoạn trích có trong trang", milestone: "M2" });
  return reg;
}
