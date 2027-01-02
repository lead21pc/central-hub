import type { PageSearchHit, PageStore } from "../read/pageStore";
import type { Case } from "../types";
import type { CaseStore, JsonLocalCaseStore } from "./caseStore";

/** The calls the native SQLite store answers. */
export interface AisStoreBridge {
  putPage(hash: string, url: string, text: string): Promise<void>;
  getPage(hash: string): Promise<string | null>;
  searchPages(query: string, limit?: number): Promise<PageSearchHit[]>;
  listCases(): Promise<string[]>;
  saveCase(id: string, json: string): Promise<void>;
  removeCase(id: string): Promise<void>;
}

/** Cases in the SQLite file in the app-data folder. Sample cases are never written. */
export class SqliteCaseStore implements CaseStore {
  readonly kind = "sqlite" as const;
  constructor(private db: AisStoreBridge) {}
  async list(): Promise<Case[]> {
    const rows = await this.db.listCases();
    return rows.flatMap((json) => {
      try {
        const c = JSON.parse(json) as Case;
        return c && typeof c.id === "string" ? [c] : [];
      } catch { return []; }
    });
  }
  async save(c: Case) { if (!c.sample) await this.db.saveCase(c.id, JSON.stringify(c)); }
  async remove(id: string) { await this.db.removeCase(id); }
}

/** Page texts in SQLite by sha-256, indexed with FTS5. The native side checks each hash against its text. */
export class SqlitePageStore implements PageStore {
  constructor(private db: AisStoreBridge) {}
  async put(hash: string, text: string, url = "") { await this.db.putPage(hash, url, text); }
  async get(hash: string) { return this.db.getPage(hash); }
  async search(query: string, limit = 20) { return this.db.searchPages(query, limit); }
}

export const SQLITE_MIGRATED_KEY = "ais.sqlite.migrated.v1";

/**
 * Copy cases and pages saved in local storage (M1, M2) into SQLite, once. Local storage is left as
 * it was, so nothing is lost if the copy fails part-way; a failed copy is tried again next start.
 */
export async function migrateLocalToSqlite(
  storage: Pick<Storage, "getItem" | "setItem">,
  local: JsonLocalCaseStore,
  localPages: PageStore,
  pageHashes: string[],
  cases: SqliteCaseStore,
  pages: SqlitePageStore,
): Promise<{ cases: number; pages: number } | null> {
  if (storage.getItem(SQLITE_MIGRATED_KEY)) return null;
  let nPages = 0;
  for (const hash of pageHashes) {
    const text = await localPages.get(hash);
    if (text) { await pages.put(hash, text); nPages++; }
  }
  const saved = await local.list();
  for (const c of saved) await cases.save(c);
  storage.setItem(SQLITE_MIGRATED_KEY, new Date().toISOString());
  return { cases: saved.length, pages: nPages };
}
