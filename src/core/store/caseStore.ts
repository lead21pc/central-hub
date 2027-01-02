import type { Case } from "../types";

/**
 * Where cases live. M1 keeps them as JSON in the webview's local storage; M3 replaces this with
 * SQLite (pages stored by hash, FTS5) behind the same interface.
 */
export interface CaseStore {
  readonly kind: "memory" | "json-local" | "sqlite";
  list(): Promise<Case[]>;
  save(c: Case): Promise<void>;
  remove(id: string): Promise<void>;
}

export class MemoryCaseStore implements CaseStore {
  readonly kind = "memory" as const;
  private cases = new Map<string, Case>();
  constructor(initial: Case[] = []) { initial.forEach((c) => this.cases.set(c.id, c)); }
  async list() { return [...this.cases.values()]; }
  async save(c: Case) { this.cases.set(c.id, c); }
  async remove(id: string) { this.cases.delete(id); }
}

export interface KeyValue {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export const CASE_STORE_KEY = "ais.cases.v1";

/** JSON in local storage. Sample cases are never written; they are rebuilt from fixtures at start. */
export class JsonLocalCaseStore implements CaseStore {
  readonly kind = "json-local" as const;
  constructor(private kv: KeyValue, private key = CASE_STORE_KEY) {}
  private read(): Case[] {
    try {
      const raw = this.kv.getItem(this.key);
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? (parsed as Case[]) : [];
    } catch {
      return [];
    }
  }
  private write(cases: Case[]) { this.kv.setItem(this.key, JSON.stringify(cases.filter((c) => !c.sample))); }
  async list() { return this.read(); }
  async save(c: Case) {
    if (c.sample) return;
    const all = this.read().filter((x) => x.id !== c.id);
    this.write([...all, c]);
  }
  async remove(id: string) { this.write(this.read().filter((x) => x.id !== id)); }
}
