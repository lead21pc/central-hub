/**
 * Page texts as read, by sha-256. A quote is checked against this text, never against a new
 * fetch, so a later change to the page cannot make an old quote pass or fail. M3 moves this
 * into SQLite; until then pages live in localStorage with a size cap, oldest out first.
 */
export interface PageStore {
  put(hash: string, text: string, url?: string): Promise<void>;
  get(hash: string): Promise<string | null>;
  /** Full-text search over stored pages, where the store has an index (SQLite FTS5). */
  search?(query: string, limit?: number): Promise<PageSearchHit[]>;
}

export interface PageSearchHit {
  hash: string;
  url: string;
  /** Text around the match, matched words in [brackets]. */
  snippet: string;
}

export class MemoryPageStore implements PageStore {
  private pages = new Map<string, string>();
  async put(hash: string, text: string) { this.pages.set(hash, text); }
  async get(hash: string) { return this.pages.get(hash) ?? null; }
}

const INDEX_KEY = "ais.pages.index.v1";
const PAGE_PREFIX = "ais.page.";
/** About 3 MB of UTF-16, leaving room in a 5 MB localStorage for cases and settings. */
export const LOCAL_PAGE_BUDGET_CHARS = 1_500_000;

export class LocalPageStore implements PageStore {
  constructor(private storage: Storage, private budgetChars = LOCAL_PAGE_BUDGET_CHARS) {}

  private index(): Array<{ hash: string; chars: number }> {
    try {
      const raw = JSON.parse(this.storage.getItem(INDEX_KEY) ?? "[]");
      return Array.isArray(raw) ? raw.filter((x) => typeof x?.hash === "string" && typeof x?.chars === "number") : [];
    } catch {
      return [];
    }
  }

  async put(hash: string, text: string) {
    if (text.length > this.budgetChars) throw new Error(`Page text is ${text.length} characters, above the local store limit of ${this.budgetChars}.`);
    const idx = this.index().filter((x) => x.hash !== hash);
    let total = idx.reduce((n, x) => n + x.chars, 0) + text.length;
    while (total > this.budgetChars && idx.length) {
      const old = idx.shift()!;
      this.storage.removeItem(PAGE_PREFIX + old.hash);
      total -= old.chars;
    }
    this.storage.setItem(PAGE_PREFIX + hash, text);
    idx.push({ hash, chars: text.length });
    this.storage.setItem(INDEX_KEY, JSON.stringify(idx));
  }

  async get(hash: string) {
    return this.storage.getItem(PAGE_PREFIX + hash);
  }

  /** Hashes of the stored pages, oldest first. */
  hashes(): string[] {
    return this.index().map((x) => x.hash);
  }
}
