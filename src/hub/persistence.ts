import { normalizeBudget } from "./usageLedger";
import type { AisSettings, FallbackSettings } from "../ais/types";
import { DEFAULT_AIS_SETTINGS, DEFAULT_FALLBACK_SETTINGS } from "./orchestrator";
import {
  isCurrentTurnTrace,
  type ApiMode,
  type AppSettings,
  type ChatMessage,
  type ChatSession,
  type ProviderKind,
  type ProviderProfile,
  type TurnTrace,
} from "./types";

export const DEFAULT_SESSION_TITLE = "New conversation";
export const SESSIONS_BACKUP_SCHEMA_VERSION = 1;

export interface PersistedLoadEnvelope {
  status:
    | "missing"
    | "ok"
    | "recovered_from_backup"
    | "recovered_in_memory_restore_failed"
    | "quarantined_corrupt";
  raw?: string | null;
  quarantinedPath?: string | null;
  detail?: string | null;
}

export interface SessionsBackupEnvelope {
  schemaVersion: number;
  exportedAt: string;
  sessions: ChatSession[];
}

export interface ImportMergeSummary {
  imported: number;
  skipped: number;
  renamedCollision: number;
  invalid: number;
}

export const DEFAULT_APP_SETTINGS: AppSettings = {
  uiLanguage: "en",
  activeMainProfileId: "openai-default",
  profiles: [
    {
      id: "openai-default",
      name: "OpenAI-compatible",
      kind: "openai-compatible",
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-4.1-mini",
      apiMode: "chat_completions",
      secretRef: "profile:openai-default",
      supportsTemperature: false,
      supportsJsonMode: true,
      streaming: true,
    },
    {
      id: "ollama-local",
      name: "Ollama (Local)",
      kind: "openai-compatible",
      baseUrl: "http://127.0.0.1:11434/v1",
      model: "qwen2.5:14b",
      apiMode: "chat_completions",
      secretRef: "",
      supportsTemperature: true,
      supportsJsonMode: true,
      streaming: true,
    },
  ],
};

const SUPPORTED_PROVIDER_KINDS = new Set<ProviderKind>([
  "openai-compatible",
  "cli-codex",
  "cli-claude",
]);

const FORBIDDEN_SECRET_KEYS = new Set([
  "apikey",
  "api_key",
  "openai_api_key",
  "brave_api_key",
]);

export function stripUtf8Bom(text: string): string {
  return text.startsWith("\uFEFF") ? text.slice(1) : text;
}

export function createNewSession(nowIso?: string, language: "en" | "vi" = "en"): ChatSession {
  const now = nowIso ?? new Date().toISOString();
  return {
    id: `chat_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    title: language === "vi" ? "Cuộc trò chuyện mới" : DEFAULT_SESSION_TITLE,
    createdAt: now,
    updatedAt: now,
    messages: [],
  };
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function isUsableTimestamp(v: unknown): v is string {
  return typeof v === "string" && v.trim().length > 0 && !Number.isNaN(Date.parse(v));
}

function containsForbiddenSecretKeys(v: unknown): boolean {
  if (Array.isArray(v)) {
    return v.some(containsForbiddenSecretKeys);
  }
  if (isPlainObject(v)) {
    for (const [k, child] of Object.entries(v)) {
      if (FORBIDDEN_SECRET_KEYS.has(k.toLowerCase())) {
        return true;
      }
      if (containsForbiddenSecretKeys(child)) {
        return true;
      }
    }
  }
  return false;
}

function normalizeProviderProfile(raw: unknown): ProviderProfile | null {
  if (!isPlainObject(raw)) return null;
  if (typeof raw.id !== "string" || !raw.id.trim()) return null;
  if (typeof raw.kind !== "string" || !SUPPORTED_PROVIDER_KINDS.has(raw.kind as ProviderKind)) {
    return null;
  }

  const id = raw.id.trim();
  const kind = raw.kind as ProviderKind;
  const name =
    typeof raw.name === "string" && raw.name.trim().length > 0 ? raw.name.trim() : id;
  const baseUrl = typeof raw.baseUrl === "string" ? raw.baseUrl : "";
  const model = typeof raw.model === "string" ? raw.model : "";
  const apiMode: ApiMode = raw.apiMode === "responses" ? "responses" : "chat_completions";
  const secretRef = typeof raw.secretRef === "string" ? raw.secretRef.trim() : "";
  const supportsTemperature =
    typeof raw.supportsTemperature === "boolean" ? raw.supportsTemperature : false;
  const supportsJsonMode =
    typeof raw.supportsJsonMode === "boolean" ? raw.supportsJsonMode : true;
  const streaming = typeof raw.streaming === "boolean" ? raw.streaming : true;

  return {
    id,
    name,
    kind,
    baseUrl,
    model,
    apiMode,
    secretRef,
    supportsTemperature,
    supportsJsonMode,
    streaming,
    ...(raw.localBudget ? { localBudget: normalizeBudget(raw.localBudget) } : {}),
  };
}

function normalizeAisSettings(raw: unknown): AisSettings | undefined {
  if (!isPlainObject(raw)) return undefined;
  const braveSecretRef =
    typeof raw.braveSecretRef === "string" && raw.braveSecretRef.trim().length > 0
      ? raw.braveSecretRef.trim()
      : DEFAULT_AIS_SETTINGS.braveSecretRef;

  return {
    timeBudgetSecs: typeof raw.timeBudgetSecs === "number" && Number.isFinite(raw.timeBudgetSecs) && raw.timeBudgetSecs > 0 ? raw.timeBudgetSecs : null,
    braveSecretRef,
  };
}

function normalizeFallbackSettings(raw: unknown): FallbackSettings | undefined {
  if (!isPlainObject(raw)) return undefined;
  const enabled =
    typeof raw.enabled === "boolean" ? raw.enabled : DEFAULT_FALLBACK_SETTINGS.enabled;
  const apiProfileId =
    typeof raw.apiProfileId === "string" && raw.apiProfileId.trim().length > 0
      ? raw.apiProfileId.trim()
      : null;
  return { enabled, apiProfileId };
}

export function normalizeAppSettings(raw: unknown): AppSettings {
  const obj = isPlainObject(raw) ? raw : {};

  const seenIds = new Set<string>();
  const validProfiles: ProviderProfile[] = [];
  if (Array.isArray(obj.profiles)) {
    for (const item of obj.profiles) {
      const norm = normalizeProviderProfile(item);
      if (norm && !seenIds.has(norm.id)) {
        seenIds.add(norm.id);
        validProfiles.push(norm);
      }
    }
  }

  const finalProfiles =
    validProfiles.length > 0
      ? validProfiles
      : DEFAULT_APP_SETTINGS.profiles.map((p) => ({ ...p }));

  const activeMainProfileId =
    typeof obj.activeMainProfileId === "string" &&
    finalProfiles.some((p) => p.id === obj.activeMainProfileId)
      ? obj.activeMainProfileId
      : finalProfiles[0].id;

  const ais = normalizeAisSettings(obj.ais);
  const fallback = normalizeFallbackSettings(obj.fallback);

  return {
    uiLanguage: obj.uiLanguage === "vi" ? "vi" : "en",
    activeMainProfileId,
    profiles: finalProfiles,
    ...(ais ? { ais } : {}),
    ...(fallback ? { fallback } : {}),
  };
}

function isAcceptableTurnTrace(raw: unknown): raw is TurnTrace {
  if (!isPlainObject(raw)) return false;
  if (typeof raw.elapsedMs !== "number" || !Number.isFinite(raw.elapsedMs)) return false;
  const current = Array.isArray(raw.tasks);
  if (
    (!current && typeof raw.routerProfileName !== "string") ||
    typeof raw.mainProfileName !== "string"
  ) {
    return false;
  }
  if (
    (!current && (
      !Array.isArray(raw.selectedPackages) ||
      !Array.isArray(raw.selectedLeaves) ||
      !Array.isArray(raw.loadedFiles)
    )) ||
    !Array.isArray(raw.warnings) ||
    !Array.isArray(raw.blockers)
  ) {
    return false;
  }
  if (!isPlainObject(raw.ais)) return false;
  const ais = raw.ais;
  if (typeof ais.status !== "string" || typeof ais.executor !== "string") return false;
  if (
    !Array.isArray(ais.queries) ||
    !Array.isArray(ais.sources) ||
    !Array.isArray(ais.decisiveGaps)
  ) {
    return false;
  }
  return true;
}

export function normalizeChatMessage(raw: unknown): ChatMessage | null {
  if (!isPlainObject(raw)) return null;
  if (typeof raw.id !== "string" || !raw.id.trim()) return null;
  if (raw.role !== "user" && raw.role !== "assistant") return null;
  if (typeof raw.content !== "string") return null;
  if (!isUsableTimestamp(raw.createdAt)) return null;

  const msg: ChatMessage = {
    id: raw.id.trim(),
    role: raw.role,
    content: raw.content,
    createdAt: raw.createdAt.trim(),
  };

  if (isAcceptableTurnTrace(raw.trace)) {
    msg.trace = raw.trace;
  }
  if (typeof raw.error === "string" && raw.error.length > 0) {
    msg.error = raw.error;
  }
  if (typeof raw.retryText === "string" && raw.retryText.length > 0) {
    msg.retryText = raw.retryText;
  }
  if (
    raw.executionState === "not_executed" ||
    raw.executionState === "execution_started" ||
    raw.executionState === "executed_success" ||
    raw.executionState === "executed_failed" ||
    raw.executionState === "execution_unknown"
  ) {
    msg.executionState = raw.executionState;
  }
  return msg;
}

/** Rebuild an unusable ID or timestamp; the text itself must be intact. */
function repairChatMessage(raw: unknown, id: string, createdAt: string): ChatMessage | null {
  if (!isPlainObject(raw)) return null;
  return normalizeChatMessage({
    ...raw,
    id: typeof raw.id === "string" && raw.id.trim() ? raw.id : id,
    createdAt: isUsableTimestamp(raw.createdAt) ? raw.createdAt : createdAt,
  });
}

/** Without `salvage` one unusable message rejects the session; with it, only that message is lost. */
export function normalizeChatSession(
  raw: unknown,
  salvage?: { droppedMessages: number }
): ChatSession | null {
  if (!isPlainObject(raw)) return null;
  if (typeof raw.id !== "string" || !raw.id.trim()) return null;
  if (typeof raw.title !== "string") return null;
  if (!isUsableTimestamp(raw.createdAt) || !isUsableTimestamp(raw.updatedAt)) return null;
  if (!Array.isArray(raw.messages)) return null;

  const normalizedMessages: ChatMessage[] = [];
  for (const [index, m] of raw.messages.entries()) {
    let nm = normalizeChatMessage(m);
    if (!nm && salvage) {
      nm = repairChatMessage(
        m,
        `${raw.id.trim()}_recovered_${index}`,
        normalizedMessages.at(-1)?.createdAt ?? raw.createdAt
      );
      if (!nm) {
        salvage.droppedMessages += 1;
        continue;
      }
    }
    if (!nm) return null;
    normalizedMessages.push(nm);
  }

  const trimmedTitle = raw.title.trim();
  return {
    id: raw.id.trim(),
    title: trimmedTitle.length > 0 ? trimmedTitle : DEFAULT_SESSION_TITLE,
    createdAt: raw.createdAt.trim(),
    updatedAt: raw.updatedAt.trim(),
    messages: normalizedMessages,
    // Preserve even malformed policy metadata so execution can warn and use
    // FULL instead of silently repairing a boundary during a load/save cycle.
    ...(raw.historyContextMode !== undefined ? { historyContextMode: raw.historyContextMode as ChatSession["historyContextMode"] } : {}),
    ...(raw.contextBoundaryAfterMessageId !== undefined ? { contextBoundaryAfterMessageId: raw.contextBoundaryAfterMessageId as string } : {}),
  };
}

export function sortSessionsByUpdatedAtDesc(sessions: readonly ChatSession[]): ChatSession[] {
  return [...sessions].sort((a, b) => {
    const tb = Date.parse(b.updatedAt);
    const ta = Date.parse(a.updatedAt);
    const nb = Number.isNaN(tb) ? 0 : tb;
    const na = Number.isNaN(ta) ? 0 : ta;
    if (nb !== na) return nb - na;
    return 0;
  });
}

export function normalizeChatSessions(raw: unknown): {
  sessions: ChatSession[];
  droppedCount: number;
  droppedMessages: number;
} {
  const salvage = { droppedMessages: 0 };
  if (!Array.isArray(raw)) {
    return { sessions: [], droppedCount: 0, ...salvage };
  }
  const seenIds = new Set<string>();
  const valid: ChatSession[] = [];
  let droppedCount = 0;

  for (const item of raw) {
    const ns = normalizeChatSession(item, salvage);
    if (!ns || seenIds.has(ns.id)) {
      droppedCount += 1;
      continue;
    }
    seenIds.add(ns.id);
    valid.push(ns);
  }

  return {
    sessions: sortSessionsByUpdatedAtDesc(valid),
    droppedCount,
    ...salvage,
  };
}

export interface InitialAppLoadResult {
  settings: AppSettings;
  sessions: ChatSession[];
  activeSessionId: string;
  recoveryNotices: string[];
  unpersistedRestore: {
    settings: boolean;
    sessions: boolean;
    errorMessage: string | null;
  };
  /** sessions.json exists or may exist but was never read, so it must not be overwritten blindly. */
  sessionsUnread: boolean;
  /** Same for settings.json. */
  settingsUnread: boolean;
}

export async function loadInitialAppState(deps: {
  loadSettingsEnvelope: () => Promise<PersistedLoadEnvelope>;
  loadSessionsEnvelope: () => Promise<PersistedLoadEnvelope>;
  /** Copies sessions.json aside and returns the copy's file name. */
  preserveSessionsCopy?: () => Promise<string>;
}): Promise<InitialAppLoadResult> {
  const [settingsSettled, sessionsSettled] = await Promise.allSettled([
    deps.loadSettingsEnvelope(),
    deps.loadSessionsEnvelope(),
  ]);

  const recoveryNotices: string[] = [];
  const unpersistedRestore = {
    settings: false,
    sessions: false,
    errorMessage: null as string | null,
  };

  let settings: AppSettings;
  if (settingsSettled.status === "fulfilled") {
    const env = settingsSettled.value;
    if (env.status === "missing") {
      settings = normalizeAppSettings({});
    } else if (
      env.status === "ok" ||
      env.status === "recovered_from_backup" ||
      env.status === "recovered_in_memory_restore_failed"
    ) {
      try {
        const parsed = JSON.parse(stripUtf8Bom(env.raw ?? "{}")) as unknown;
        settings = normalizeAppSettings(parsed);
        if (env.status === "recovered_from_backup") {
          recoveryNotices.push(
            "Restored settings from settings.json.bak (corrupt file quarantined)."
          );
        } else if (env.status === "recovered_in_memory_restore_failed") {
          const detail =
            env.detail ||
            "Loaded settings.json.bak into memory but could not restore settings.json on disk.";
          recoveryNotices.push(detail);
          unpersistedRestore.settings = true;
          unpersistedRestore.errorMessage = detail;
        }
      } catch {
        settings = normalizeAppSettings({});
        recoveryNotices.push(
          "Could not parse settings.json; using safe defaults."
        );
      }
    } else {
      settings = normalizeAppSettings({});
      recoveryNotices.push(
        "settings.json was corrupt and quarantined; using safe defaults."
      );
    }
  } else {
    const msg =
      settingsSettled.reason instanceof Error
        ? settingsSettled.reason.message
        : String(settingsSettled.reason);
    settings = normalizeAppSettings({});
    const notice = describeSettingsReadError(msg);
    recoveryNotices.push(notice);
    unpersistedRestore.settings = true;
    unpersistedRestore.errorMessage = notice;
  }

  let sessions: ChatSession[] = [];
  if (sessionsSettled.status === "fulfilled") {
    const env = sessionsSettled.value;
    if (env.status === "missing") {
      sessions = [createNewSession(undefined, settings.uiLanguage ?? "en")];
    } else if (
      env.status === "ok" ||
      env.status === "recovered_from_backup" ||
      env.status === "recovered_in_memory_restore_failed"
    ) {
      try {
        const parsed = JSON.parse(stripUtf8Bom(env.raw ?? "[]")) as unknown;
        if (!Array.isArray(parsed)) {
          throw new Error("sessions.json is not an array");
        }
        const norm = normalizeChatSessions(parsed);
        if (env.status === "recovered_from_backup") {
          recoveryNotices.push(
            "Restored sessions from sessions.json.bak (corrupt file quarantined)."
          );
        } else if (env.status === "recovered_in_memory_restore_failed") {
          const detail =
            env.detail ||
            "Loaded sessions.json.bak into memory but could not restore sessions.json on disk.";
          recoveryNotices.push(detail);
          unpersistedRestore.sessions = true;
          unpersistedRestore.errorMessage = unpersistedRestore.errorMessage
            ? `${unpersistedRestore.errorMessage} | ${detail}`
            : detail;
        }
        if (norm.droppedCount > 0) {
          recoveryNotices.push(
            `Skipped ${norm.droppedCount} invalid conversations while loading sessions.json.`
          );
        }
        if (norm.droppedMessages > 0) {
          recoveryNotices.push(
            `Skipped ${norm.droppedMessages} invalid messages while loading sessions.json.`
          );
        }
        if (norm.droppedCount + norm.droppedMessages > 0 && deps.preserveSessionsCopy) {
          // The next save writes only what was loaded, so keep the original for manual recovery.
          try {
            recoveryNotices.push(`The original history was kept as ${await deps.preserveSessionsCopy()}.`);
          } catch (err) {
            recoveryNotices.push(
              `Could not keep a copy of the original history (${err instanceof Error ? err.message : String(err)}).`
            );
          }
        }
        sessions = norm.sessions.length > 0 ? norm.sessions : [createNewSession(undefined, settings.uiLanguage ?? "en")];
      } catch {
        sessions = [createNewSession(undefined, settings.uiLanguage ?? "en")];
        recoveryNotices.push(
          "sessions.json content was corrupt; starting with empty history."
        );
      }
    } else {
      sessions = [createNewSession(undefined, settings.uiLanguage ?? "en")];
      recoveryNotices.push(
        "sessions.json was corrupt and quarantined; starting with empty history."
      );
    }
  } else {
    const msg =
      sessionsSettled.reason instanceof Error
        ? sessionsSettled.reason.message
        : String(sessionsSettled.reason);
    sessions = [createNewSession(undefined, settings.uiLanguage ?? "en")];
    const notice = describeSessionsReadError(msg);
    recoveryNotices.push(notice);
    // Marking this dirty exposes the existing Retry action, which reads the file again and merges it.
    unpersistedRestore.sessions = true;
    unpersistedRestore.errorMessage = unpersistedRestore.errorMessage
      ? `${unpersistedRestore.errorMessage} | ${notice}`
      : notice;
  }

  return {
    settings,
    sessions,
    activeSessionId: sessions[0].id,
    recoveryNotices,
    unpersistedRestore,
    sessionsUnread: sessionsSettled.status === "rejected",
    settingsUnread: settingsSettled.status === "rejected",
  };
}

/**
 * Writer that never replaces a persisted file the app has not read. While the stored value is
 * unread, a save first reads it and merges it with the in-memory state; if the read fails again
 * the save fails too, leaving the file and its backup untouched.
 */
export class UnreadFileGuard<T> {
  private unread = true;

  constructor(
    private readonly deps: {
      load: () => Promise<PersistedLoadEnvelope>;
      describeReadError: (detail: string) => string;
      /** Combine the in-memory state with the parsed file and make the result current. */
      adoptStored: (stored: unknown) => void;
      current: () => T;
      save: (value: T) => Promise<void>;
    }
  ) {}

  setUnread(unread: boolean): void {
    this.unread = unread;
  }

  async ensureRead(): Promise<void> {
    if (!this.unread) return;
    let stored: unknown;
    try {
      const env = await this.deps.load();
      stored = env.raw ? JSON.parse(stripUtf8Bom(env.raw)) : undefined;
    } catch (err) {
      throw new Error(this.deps.describeReadError(err instanceof Error ? err.message : String(err)));
    }
    // Another save may have merged while this one was reading.
    if (!this.unread) return;
    this.unread = false;
    if (stored !== undefined) this.deps.adoptStored(stored);
  }

  readonly write = async (next: T): Promise<void> => {
    if (!this.unread) {
      await this.deps.save(next);
      return;
    }
    await this.ensureRead();
    // `next` predates the merge, so write the merged state instead.
    await this.deps.save(this.deps.current());
  };
}

const describeSessionsReadError = (detail: string) =>
  `Could not read sessions.json (${detail}). The file was left unchanged; retry to load your history.`;
const describeSettingsReadError = (detail: string) =>
  `Could not read settings.json (${detail}). The file was left unchanged; retry to load your settings.`;

export function createSessionsGuard(deps: {
  load: () => Promise<PersistedLoadEnvelope>;
  preserveSessionsCopy?: () => Promise<string>;
  save: (sessions: ChatSession[]) => Promise<void>;
  current: () => ChatSession[];
  adopt: (merged: ChatSession[]) => void;
}): UnreadFileGuard<ChatSession[]> {
  return new UnreadFileGuard({
    ...deps,
    load: async () => {
      const env = await deps.load();
      if (env.raw && deps.preserveSessionsCopy) {
        const norm = normalizeChatSessions(JSON.parse(stripUtf8Bom(env.raw)));
        if (norm.droppedCount + norm.droppedMessages > 0) await deps.preserveSessionsCopy();
      }
      return env;
    },
    describeReadError: describeSessionsReadError,
    // Keeps both versions on an ID conflict, e.g. after importing an older backup meanwhile.
    adoptStored: (stored) =>
      deps.adopt(mergeSessions(deps.current(), normalizeChatSessions(stored).sessions).sessions),
  });
}

export function createSettingsGuard(deps: {
  load: () => Promise<PersistedLoadEnvelope>;
  save: (settings: AppSettings) => Promise<void>;
  /** Settings the app started from, so that only the user's changes are applied to the file. */
  base: () => AppSettings;
  current: () => AppSettings;
  adopt: (merged: AppSettings) => void;
}): UnreadFileGuard<AppSettings> {
  return new UnreadFileGuard({
    ...deps,
    describeReadError: describeSettingsReadError,
    adoptStored: (stored) =>
      deps.adopt(mergeSettingsChanges(deps.base(), deps.current(), normalizeAppSettings(stored))),
  });
}

function mergeChange(base: unknown, next: unknown, target: unknown): unknown {
  if (isPlainObject(base) && isPlainObject(next) && isPlainObject(target)) {
    const out: Record<string, unknown> = { ...target };
    for (const key of new Set([...Object.keys(base), ...Object.keys(next)])) {
      const value = mergeChange(base[key], next[key], target[key]);
      if (value === undefined) delete out[key];
      else out[key] = value;
    }
    return out;
  }
  return JSON.stringify(base) === JSON.stringify(next) ? target : next;
}

/** Apply what changed between `base` and `next` onto `target`, matching profiles by ID. */
export function mergeSettingsChanges(
  base: AppSettings,
  next: AppSettings,
  target: AppSettings
): AppSettings {
  // The settings form fills in these defaults; that alone is not a user change.
  const comparable = ({ profiles: _profiles, ...rest }: AppSettings) => ({
    ...rest,
    ais: { ...DEFAULT_AIS_SETTINGS, ...rest.ais },
    fallback: { ...DEFAULT_FALLBACK_SETTINGS, ...rest.fallback },
  });
  const { profiles: targetProfiles, ...targetRest } = target;
  const merged = mergeChange(comparable(base), comparable(next), targetRest) as Omit<AppSettings, "profiles">;

  const baseById = new Map(base.profiles.map((p) => [p.id, p]));
  const nextById = new Map(next.profiles.map((p) => [p.id, p]));
  const targetById = new Map(targetProfiles.map((p) => [p.id, p]));
  const profiles = [...new Set([...targetById.keys(), ...nextById.keys()])]
    .map((id) =>
      baseById.has(id) || nextById.has(id)
        ? mergeChange(baseById.get(id), nextById.get(id), targetById.get(id))
        : targetById.get(id)
    )
    .filter((p): p is ProviderProfile => p !== undefined);
  const finalProfiles = profiles.length > 0 ? profiles : next.profiles;

  // A choice may point at a placeholder profile that the target never had; keep the target's then.
  const exists = (id: string | null | undefined) => finalProfiles.some((p) => p.id === id);
  if (merged.fallback?.apiProfileId && !exists(merged.fallback.apiProfileId)) {
    const stored = target.fallback?.apiProfileId ?? null;
    merged.fallback = { ...merged.fallback, apiProfileId: exists(stored) ? stored : null };
  }
  return {
    ...merged,
    profiles: finalProfiles,
    activeMainProfileId:
      [merged.activeMainProfileId, target.activeMainProfileId].find(exists) ?? finalProfiles[0].id,
  };
}

export function filterSessionsByTitle(
  sessions: readonly ChatSession[],
  query: string
): ChatSession[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...sessions];
  return sessions.filter((s) => s.title.toLowerCase().includes(q));
}

export function renameSessionInList(
  sessions: readonly ChatSession[],
  sessionId: string,
  rawDraft: string,
  nowIso?: string
): { ok: true; sessions: ChatSession[] } | { ok: false; error: string; sessions: ChatSession[] } {
  const trimmed = rawDraft.trim();
  if (!trimmed) {
    return {
      ok: false,
      error: "Conversation title is required.",
      sessions: [...sessions],
    };
  }
  const now = nowIso ?? new Date().toISOString();
  let found = false;
  const updated = sessions.map((s) => {
    if (s.id !== sessionId) return s;
    found = true;
    return {
      ...s,
      title: trimmed,
      updatedAt: now,
    };
  });
  if (!found) {
    return {
      ok: false,
      error: "Conversation to rename was not found.",
      sessions: [...sessions],
    };
  }
  return {
    ok: true,
    sessions: sortSessionsByUpdatedAtDesc(updated),
  };
}

export function deleteSessionFromList(
  sessions: readonly ChatSession[],
  targetId: string,
  currentActiveId: string,
  nowIso?: string,
  language: "en" | "vi" = "en"
): { sessions: ChatSession[]; activeSessionId: string } {
  const remaining = sessions.filter((s) => s.id !== targetId);
  if (remaining.length === 0) {
    const fresh = createNewSession(nowIso, language);
    return {
      sessions: [fresh],
      activeSessionId: fresh.id,
    };
  }
  const sorted = sortSessionsByUpdatedAtDesc(remaining);
  const nextActive =
    currentActiveId === targetId || !sorted.some((s) => s.id === currentActiveId)
      ? sorted[0].id
      : currentActiveId;
  return {
    sessions: sorted,
    activeSessionId: nextActive,
  };
}

export function computeSessionTitleOnFirstMessage(params: {
  session: ChatSession;
  userText: string;
  wasManuallyRenamed: boolean;
}): string {
  const { session, userText, wasManuallyRenamed } = params;
  if (
    session.messages.length > 0 ||
    wasManuallyRenamed ||
    ![DEFAULT_SESSION_TITLE, "Cuộc trò chuyện mới"].includes(session.title)
  ) {
    return session.title;
  }
  const trimmed = userText.trim();
  if (!trimmed) return session.title;
  return trimmed.slice(0, 42) + (trimmed.length > 42 ? "…" : "");
}

function canonicalJson(val: unknown): string {
  if (val === null || typeof val !== "object") {
    return JSON.stringify(val);
  }
  if (Array.isArray(val)) {
    return `[${val.map(canonicalJson).join(",")}]`;
  }
  const obj = val as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}

function compactTraceForPersistence(trace: TurnTrace): TurnTrace {
  if (!isCurrentTurnTrace(trace)) {
    return trace;
  }

  let nextActualReads = trace.ais.actualReads;
  let aisChanged = false;
  if (
    Array.isArray(trace.ais.actualReads) &&
    trace.ais.actualReads.some((entry) => entry.content !== undefined)
  ) {
    nextActualReads = trace.ais.actualReads.map(({ content: _omitted, ...meta }) => meta);
    aisChanged = true;
  }

  let nextAttempts = trace.informationAttempts;
  let attemptsChanged = false;
  if (
    Array.isArray(trace.informationAttempts) &&
    trace.informationAttempts.some(
      (a) =>
        a.action === "READ" &&
        isPlainObject(a.observation) &&
        typeof a.observation.body === "string"
    )
  ) {
    attemptsChanged = true;
    nextAttempts = trace.informationAttempts.map((a) => {
      if (
        a.action === "READ" &&
        isPlainObject(a.observation) &&
        typeof a.observation.body === "string"
      ) {
        const obs = a.observation;
        const bodyText = obs.body as string;
        return {
          ...a,
          observation: {
            ...(typeof obs.finalUrl === "string" ? { finalUrl: obs.finalUrl } : {}),
            ...(typeof obs.status === "number" ? { status: obs.status } : {}),
            ...(typeof obs.contentType === "string" ? { contentType: obs.contentType } : {}),
            ...(typeof obs.truncated === "boolean" ? { truncated: obs.truncated } : {}),
            bodyBytes: new TextEncoder().encode(bodyText).byteLength,
          },
        };
      }
      return a;
    });
  }

  if (!aisChanged && !attemptsChanged) {
    return trace;
  }

  return {
    ...trace,
    ...(aisChanged ? { ais: { ...trace.ais, actualReads: nextActualReads } } : {}),
    ...(attemptsChanged ? { informationAttempts: nextAttempts } : {}),
  };
}

export function compactSessionForPersistence(session: ChatSession): ChatSession {
  let changed = false;
  const messages = session.messages.map((m) => {
    if (!m.trace) return m;
    const compactTrace = compactTraceForPersistence(m.trace);
    if (compactTrace === m.trace) return m;
    changed = true;
    return { ...m, trace: compactTrace };
  });
  return changed ? { ...session, messages } : session;
}

function sanitizeSessionForExport(session: ChatSession): ChatSession {
  return {
    id: session.id,
    title: session.title,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    ...(session.historyContextMode !== undefined ? { historyContextMode: session.historyContextMode } : {}),
    ...(session.contextBoundaryAfterMessageId !== undefined ? { contextBoundaryAfterMessageId: session.contextBoundaryAfterMessageId } : {}),
    messages: session.messages.map((m) => ({
      id: m.id,
      role: m.role,
      content: m.content,
      createdAt: m.createdAt,
      ...(m.trace ? { trace: compactTraceForPersistence(m.trace) } : {}),
      ...(m.error ? { error: m.error } : {}),
      ...(m.retryText ? { retryText: m.retryText } : {}),
      ...(m.executionState ? { executionState: m.executionState } : {}),
    })),
  };
}

export function areSessionsEquivalent(a: ChatSession, b: ChatSession): boolean {
  return canonicalJson(sanitizeSessionForExport(a)) === canonicalJson(sanitizeSessionForExport(b));
}

export function exportSessionsToJson(
  sessions: readonly ChatSession[],
  exportedAtIso?: string
): string {
  const payload: SessionsBackupEnvelope = {
    schemaVersion: SESSIONS_BACKUP_SCHEMA_VERSION,
    exportedAt: exportedAtIso ?? new Date().toISOString(),
    sessions: sessions.map(sanitizeSessionForExport),
  };
  return JSON.stringify(payload, null, 2);
}

export function exportSessionToMarkdown(
  session: ChatSession,
  exportedAtIso?: string
): string {
  const exportedAt = exportedAtIso ?? new Date().toISOString();
  const lines: string[] = [
    `# ${session.title}`,
    "",
    `- Exported at: ${exportedAt}`,
    `- Created at: ${session.createdAt}`,
    `- Last updated: ${session.updatedAt}`,
    "",
    "---",
    "",
  ];

  if (session.messages.length === 0) {
    lines.push("*(Conversation has no messages)*", "");
    return lines.join("\n");
  }

  for (const m of session.messages) {
    const roleHeading = m.role === "user" ? "User" : "Assistant";
    lines.push(`## ${roleHeading} (${m.createdAt})`, "", m.content, "");
  }

  return lines.join("\n");
}

export function parseAndMergeImportedSessions(
  existingSessions: readonly ChatSession[],
  rawJsonText: string
): { sessions: ChatSession[]; summary: ImportMergeSummary } {
  const cleaned = stripUtf8Bom(rawJsonText);
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    throw new Error("Imported file is not valid JSON.");
  }

  if (containsForbiddenSecretKeys(parsed)) {
    throw new Error("Refused to import a file containing secret key fields (apiKey).");
  }

  let rawItems: unknown[];
  if (Array.isArray(parsed)) {
    rawItems = parsed;
  } else if (isPlainObject(parsed)) {
    if (parsed.schemaVersion !== SESSIONS_BACKUP_SCHEMA_VERSION) {
      throw new Error(
        `Invalid or unsupported schemaVersion (requires schemaVersion=${SESSIONS_BACKUP_SCHEMA_VERSION}).`
      );
    }
    if (!Array.isArray(parsed.sessions)) {
      throw new Error("JSON backup is missing a valid 'sessions' array.");
    }
    rawItems = parsed.sessions;
  } else {
    throw new Error("Invalid JSON backup root structure.");
  }

  const validIncoming: ChatSession[] = [];
  let invalid = 0;
  for (const item of rawItems) {
    const norm = normalizeChatSession(item);
    if (!norm) {
      invalid += 1;
      continue;
    }
    validIncoming.push(norm);
  }

  if (rawItems.length > 0 && validIncoming.length === 0) {
    throw new Error("Backup contains no valid conversations.");
  }

  const { sessions, summary } = mergeSessions(existingSessions, validIncoming);
  return { sessions, summary: { ...summary, invalid } };
}

function mergeSessions(
  existingSessions: readonly ChatSession[],
  validIncoming: readonly ChatSession[]
): { sessions: ChatSession[]; summary: Omit<ImportMergeSummary, "invalid"> } {
  const merged: ChatSession[] = existingSessions.map(sanitizeSessionForExport);
  const byId = new Map<string, ChatSession>(merged.map((s) => [s.id, s]));

  let imported = 0;
  let skipped = 0;
  let renamedCollision = 0;
  let seq = 1;

  for (const incoming of validIncoming) {
    const existing = byId.get(incoming.id);
    if (!existing) {
      merged.push(incoming);
      byId.set(incoming.id, incoming);
      imported += 1;
      continue;
    }

    if (areSessionsEquivalent(existing, incoming)) {
      skipped += 1;
      continue;
    }

    let nextId = "";
    do {
      const suffix = `${Date.now().toString(36)}${(seq++).toString(36)}`;
      nextId = `${incoming.id}-imported-${suffix}`;
    } while (byId.has(nextId));

    const renamed: ChatSession = {
      ...incoming,
      id: nextId,
    };
    merged.push(renamed);
    byId.set(nextId, renamed);
    imported += 1;
    renamedCollision += 1;
  }

  return {
    sessions: sortSessionsByUpdatedAtDesc(merged),
    summary: {
      imported,
      skipped,
      renamedCollision,
    },
  };
}

export function stageProfileRemovalInDraft(params: {
  draft: AppSettings;
  pendingDeletedSecretRefs: readonly string[];
  targetProfile: ProviderProfile;
}): {
  draft: AppSettings;
  selectedProfileId: string;
  pendingDeletedSecretRefs: string[];
} {
  const { draft, pendingDeletedSecretRefs, targetProfile } = params;
  if (draft.profiles.length <= 1) {
    return {
      draft,
      selectedProfileId: draft.profiles[0]?.id ?? "",
      pendingDeletedSecretRefs: [...pendingDeletedSecretRefs],
    };
  }

  const remaining = draft.profiles.filter((p) => p.id !== targetProfile.id);
  const nextDeleted = [...pendingDeletedSecretRefs];
  const ref = targetProfile.secretRef.trim();
  if (ref && !nextDeleted.includes(ref)) {
    nextDeleted.push(ref);
  }

  const nextDraft: AppSettings = {
    ...draft,
    profiles: remaining,
    activeMainProfileId:
      draft.activeMainProfileId === targetProfile.id
        ? remaining[0].id
        : draft.activeMainProfileId,
  };

  return {
    draft: nextDraft,
    selectedProfileId: remaining[0].id,
    pendingDeletedSecretRefs: nextDeleted,
  };
}

export async function commitSettingsSaveWithDeferredSecrets(params: {
  draft: AppSettings;
  pendingDeletedSecretRefs: readonly string[];
  onSave: (next: AppSettings) => Promise<void>;
  deleteSecretFn: (secretRef: string) => Promise<void>;
}): Promise<void> {
  // Persist settings FIRST; if save fails, throw before deleting any secret!
  await params.onSave(params.draft);

  const activeRefs = new Set(
    params.draft.profiles.map((p) => p.secretRef.trim()).filter((r) => r.length > 0)
  );
  for (const ref of params.pendingDeletedSecretRefs) {
    const trimmed = ref.trim();
    if (trimmed && !activeRefs.has(trimmed)) {
      await params.deleteSecretFn(trimmed).catch(() => {});
    }
  }
}

export class PersistenceSaveTracker {
  private sessionsInMemory: ChatSession[];
  private settingsInMemory: AppSettings;
  private sessionsDirty = false;
  private settingsDirty = false;
  private sessionsSeq = 0;
  private settingsSeq = 0;
  private sessionsError: string | null = null;
  private settingsError: string | null = null;

  constructor(initialSessions: ChatSession[], initialSettings: AppSettings) {
    this.sessionsInMemory = initialSessions;
    this.settingsInMemory = initialSettings;
  }

  get state(): {
    sessions: ChatSession[];
    settings: AppSettings;
    hasUnpersistedChanges: boolean;
    errorMessage: string | null;
  } {
    const errors = [this.sessionsError, this.settingsError].filter(
      (msg): msg is string => Boolean(msg)
    );
    return {
      sessions: this.sessionsInMemory,
      settings: this.settingsInMemory,
      hasUnpersistedChanges: this.sessionsDirty || this.settingsDirty,
      errorMessage: errors.length > 0 ? [...new Set(errors)].join(" | ") : null,
    };
  }

  syncLoaded(
    sessions: ChatSession[],
    settings: AppSettings,
    initialDirty?: { sessions?: boolean; settings?: boolean; errorMessage?: string | null }
  ): void {
    this.sessionsInMemory = sessions;
    this.settingsInMemory = settings;
    this.sessionsSeq += 1;
    this.settingsSeq += 1;
    this.sessionsDirty = Boolean(initialDirty?.sessions);
    this.settingsDirty = Boolean(initialDirty?.settings);
    const defaultMsg = initialDirty?.errorMessage ?? "Recovered backup data has not been saved to disk.";
    this.sessionsError = this.sessionsDirty ? defaultMsg : null;
    this.settingsError = this.settingsDirty ? defaultMsg : null;
  }

  /** Replace the sessions a pending save or retry refers to, without changing its dirty state. */
  adoptSessions(sessions: ChatSession[]): void {
    this.sessionsInMemory = sessions;
  }

  /** Same as adoptSessions, for settings. */
  adoptSettings(settings: AppSettings): void {
    this.settingsInMemory = settings;
  }

  async saveSessionsTracked(
    next: ChatSession[],
    writer: (sessions: ChatSession[]) => Promise<void>
  ): Promise<boolean> {
    const seq = ++this.sessionsSeq;
    this.sessionsInMemory = next;
    this.sessionsDirty = true;
    try {
      await writer(next);
      if (seq === this.sessionsSeq) {
        this.sessionsDirty = false;
        this.sessionsError = null;
      }
      return true;
    } catch (err) {
      if (seq === this.sessionsSeq) {
        this.sessionsError = err instanceof Error ? err.message : String(err);
      }
      return false;
    }
  }

  async saveSettingsTracked(
    next: AppSettings,
    writer: (settings: AppSettings) => Promise<void>
  ): Promise<boolean> {
    const seq = ++this.settingsSeq;
    this.settingsInMemory = next;
    this.settingsDirty = true;
    try {
      await writer(next);
      if (seq === this.settingsSeq) {
        this.settingsDirty = false;
        this.settingsError = null;
      }
      return true;
    } catch (err) {
      if (seq === this.settingsSeq) {
        this.settingsError = err instanceof Error ? err.message : String(err);
      }
      return false;
    }
  }

  markSettingsSavedExternally(next: AppSettings): void {
    this.settingsSeq += 1;
    this.settingsInMemory = next;
    this.settingsDirty = false;
    this.settingsError = null;
  }

  async retryPending(writers: {
    saveSessions: (sessions: ChatSession[]) => Promise<void>;
    saveSettings: (settings: AppSettings) => Promise<void>;
  }): Promise<boolean> {
    if (this.sessionsDirty) {
      const seq = ++this.sessionsSeq;
      try {
        await writers.saveSessions(this.sessionsInMemory);
        if (seq === this.sessionsSeq) {
          this.sessionsDirty = false;
          this.sessionsError = null;
        }
      } catch (err) {
        if (seq === this.sessionsSeq) {
          this.sessionsError = err instanceof Error ? err.message : String(err);
        }
      }
    }
    if (this.settingsDirty) {
      const seq = ++this.settingsSeq;
      try {
        await writers.saveSettings(this.settingsInMemory);
        if (seq === this.settingsSeq) {
          this.settingsDirty = false;
          this.settingsError = null;
        }
      } catch (err) {
        if (seq === this.settingsSeq) {
          this.settingsError = err instanceof Error ? err.message : String(err);
        }
      }
    }
    return !this.sessionsDirty && !this.settingsDirty;
  }
}
