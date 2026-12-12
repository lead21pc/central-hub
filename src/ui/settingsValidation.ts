import { isCliProfileKind } from "../adapters/factory";
import { DEFAULT_AIS_SETTINGS, DEFAULT_FALLBACK_SETTINGS } from "../hub/orchestrator";
import { normalizeAppSettings, commitSettingsSaveWithDeferredSecrets } from "../hub/persistence";
import type { AppSettings, ProviderProfile } from "../hub/types";

export type SettingsSectionId = "hub" | "models" | "ais" | "fallback" | "credentials";

export type StagedSecretChange =
  | { action: "set"; value: string }
  | { action: "delete" };

export type CredentialStoredStatus = "stored" | "missing" | "unknown";

export interface CredentialStatusEntry {
  status: CredentialStoredStatus;
  error?: string;
}

export type CredentialDisplayState =
  | "stored"
  | "missing"
  | "unknown"
  | "replacing"
  | "saving_new"
  | "deleting_on_save";

export interface SettingsFieldError {
  section: SettingsSectionId;
  fieldKey: string;
  profileId?: string;
  message: string;
}

export interface SettingsValidationResult {
  valid: boolean;
  errors: SettingsFieldError[];
  fieldErrors: Record<string, string>;
  firstErrorSection: SettingsSectionId | null;
  firstErrorFieldKey: string | null;
  normalizedDraft: AppSettings;
}

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.trim().replace(/^\[|\]$/g, "").toLowerCase();
  return lower === "localhost" || lower === "127.0.0.1" || lower === "::1";
}

function looksLikeRawSecret(value: string): boolean {
  const trimmed = value.trim();
  return /^sk-[A-Za-z0-9_-]{8,}$/i.test(trimmed) || /^bearer\s+\S+/i.test(trimmed);
}

export const SECRET_REF_PATTERN = /^[A-Za-z0-9:._-]{1,128}$/;

/**
 * Frontend validation matching native Rust `validate_secret_ref` in `storage.rs`:
 * ASCII `[A-Za-z0-9:._-]`, non-empty (when required), max 128 chars, no control chars.
 */
export function validateSecretRef(
  rawRef: string,
  opts?: { required?: boolean }
): { ok: true; normalized: string } | { ok: false; error: string } {
  if (/[\u0000-\u001F\u007F]/.test(rawRef)) {
    return { ok: false, error: "secretRef must not contain control characters." };
  }
  const trimmed = rawRef.trim();
  if (!trimmed) {
    return opts?.required
      ? { ok: false, error: "secretRef is required." }
      : { ok: true, normalized: "" };
  }
  if (looksLikeRawSecret(trimmed)) {
    return {
      ok: false,
      error: "secretRef is a reference ID (for example profile:openai); never paste an API key here.",
    };
  }
  if (trimmed.length > 128) {
    return { ok: false, error: "secretRef must be at most 128 characters." };
  }
  if (!SECRET_REF_PATTERN.test(trimmed)) {
    return {
      ok: false,
      error: "secretRef may contain only ASCII letters, digits, ':', '.', '_', and '-'.",
    };
  }
  return { ok: true, normalized: trimmed };
}

/**
 * Convenience frontend URL validation matching Central Hub's native HTTP security rules.
 * Native Rust boundary (`validate_endpoint_url` & credential binding) remains final authority.
 */
export function validateProfileBaseUrl(
  rawUrl: string
): { ok: true; normalized: string } | { ok: false; error: string } {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { ok: false, error: "Base URL is required for OpenAI-compatible profiles." };
  }
  if (/[\u0000-\u001F\u007F]/.test(trimmed)) {
    return { ok: false, error: "Base URL contains invalid control characters." };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      ok: false,
      error: "Base URL is invalid (for example https://api.openai.com/v1).",
    };
  }
  if (parsed.username || parsed.password) {
    return {
      ok: false,
      error: "Do not embed credentials in Base URL; store the API key in Credentials.",
    };
  }
  if (parsed.protocol === "http:") {
    if (!isLoopbackHost(parsed.hostname)) {
      return {
        ok: false,
        error:
          "Unencrypted HTTP is allowed only for loopback (localhost / 127.0.0.1 / [::1]); remote endpoints require HTTPS.",
      };
    }
  } else if (parsed.protocol !== "https:") {
    return { ok: false, error: "Base URL supports only https:// (or loopback http://)." };
  }
  if (!parsed.hostname.trim()) {
    return { ok: false, error: "Base URL has no valid hostname." };
  }

  // Safe normalization only: trim whitespace and strip trailing slashes on path
  const normalized = trimmed.replace(/\/+$/, "");
  return { ok: true, normalized };
}

export async function loadCredentialStatuses(
  refs: readonly string[],
  hasSecretFn: (secretRef: string) => Promise<boolean>
): Promise<Record<string, CredentialStatusEntry>> {
  const uniqueRefs = Array.from(
    new Set(refs.map((r) => r.trim()).filter((r) => r.length > 0))
  );
  const settled = await Promise.allSettled(
    uniqueRefs.map(async (ref) => ({ ref, stored: await hasSecretFn(ref) }))
  );

  const result: Record<string, CredentialStatusEntry> = {};
  settled.forEach((outcome, index) => {
    const ref = uniqueRefs[index];
    if (outcome.status === "fulfilled") {
      result[ref] = { status: outcome.value.stored ? "stored" : "missing" };
    } else {
      const errMsg =
        outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason);
      result[ref] = { status: "unknown", error: errMsg };
    }
  });
  return result;
}

export function computeCredentialDisplayState(
  storedStatus: CredentialStoredStatus,
  staged?: StagedSecretChange
): { state: CredentialDisplayState; label: string } {
  if (staged?.action === "delete") {
    return { state: "deleting_on_save", label: "Delete key on Save" };
  }
  if (staged?.action === "set") {
    if (storedStatus === "stored") {
      return { state: "replacing", label: "Replacing key (applies on Save)" };
    }
    if (storedStatus === "unknown") {
      return { state: "replacing", label: "Will store key on Save" };
    }
    return { state: "saving_new", label: "Will store new key on Save" };
  }
  switch (storedStatus) {
    case "stored":
      return { state: "stored", label: "Key stored" };
    case "missing":
      return { state: "missing", label: "Key missing" };
    case "unknown":
      return { state: "unknown", label: "Key status unavailable" };
  }
}

export function validateSettingsDraft(draft: AppSettings): SettingsValidationResult {
  const errors: SettingsFieldError[] = [];
  const fieldErrors: Record<string, string> = {};

  const pushError = (
    section: SettingsSectionId,
    fieldKey: string,
    message: string,
    profileId?: string
  ) => {
    errors.push({ section, fieldKey, message, ...(profileId ? { profileId } : {}) });
    if (!fieldErrors[fieldKey]) {
      fieldErrors[fieldKey] = message;
    }
  };

  if (draft.profiles.length === 0) {
    pushError("models", "profiles", "At least one provider profile is required.");
  }

  const seenIds = new Set<string>();
  const normalizedProfiles: ProviderProfile[] = draft.profiles.map((p) => {
    const id = p.id.trim();
    const name = p.name.trim();
    const model = p.model.trim();
    const secretRef = p.secretRef.trim();
    let baseUrl = p.baseUrl.trim();

    if (!id) {
      pushError("models", `profile:${p.id}:id`, "Profile ID is required.", p.id);
    } else if (seenIds.has(id)) {
      pushError("models", `profile:${p.id}:id`, `Duplicate profile ID '${id}'.`, p.id);
    } else {
      seenIds.add(id);
    }

    if (!name) {
      pushError(
        "models",
        `profile:${p.id}:name`,
        "Profile display name is required.",
        p.id
      );
    }

    if (!isCliProfileKind(p.kind)) {
      const urlCheck = validateProfileBaseUrl(p.baseUrl);
      if (!urlCheck.ok) {
        pushError("models", `profile:${p.id}:baseUrl`, urlCheck.error, p.id);
      } else {
        baseUrl = urlCheck.normalized;
      }

      if (!model) {
        pushError(
          "models",
          `profile:${p.id}:model`,
          "Model ID is required for OpenAI-compatible APIs.",
          p.id
        );
      }

      const secretCheck = validateSecretRef(p.secretRef, { required: false });
      if (!secretCheck.ok) {
        pushError("credentials", `profile:${p.id}:secretRef`, secretCheck.error, p.id);
      }
    }

    if (p.localBudget?.enabled && (!Number.isFinite(p.localBudget.tokenBudget) || (p.localBudget.tokenBudget ?? 0) <= 0)) {
      pushError("models", `profile:${p.id}:localBudget`, "Token budget must be a positive number.", p.id);
    }

    return {
      ...p,
      id: id || p.id,
      name: name || p.name,
      model,
      baseUrl: isCliProfileKind(p.kind) ? "" : baseUrl,
      secretRef: isCliProfileKind(p.kind) ? "" : secretRef,
    };
  });

  const profileById = new Map(normalizedProfiles.map((p) => [p.id, p]));

  if (normalizedProfiles.length > 0 && !profileById.has(draft.activeMainProfileId)) {
    pushError(
      "models",
      "activeMainProfileId",
      "Selected Main profile is missing from the profile list."
    );
  }

  const ais = { ...DEFAULT_AIS_SETTINGS, ...(draft.ais ?? {}) };
  if (ais.timeBudgetSecs != null && (!Number.isFinite(ais.timeBudgetSecs) || ais.timeBudgetSecs < 1 || ais.timeBudgetSecs > 2_147_483)) {
    pushError("ais", "ais.timeBudgetSecs", "AIS time budget must be between 1 and 2147483 seconds.");
  }
  const braveCheck = validateSecretRef(ais.braveSecretRef, { required: true });
  const braveRef = braveCheck.ok ? braveCheck.normalized : ais.braveSecretRef.trim();
  if (!braveCheck.ok) {
    pushError(
      "credentials",
      "ais.braveSecretRef",
      braveRef ? braveCheck.error : "Brave secretRef is required."
    );
  }

  const fallback = { ...DEFAULT_FALLBACK_SETTINGS, ...(draft.fallback ?? {}) };
  if (fallback.apiProfileId) {
    const fbTarget = profileById.get(fallback.apiProfileId);
    if (!fbTarget) {
      pushError(
        "fallback",
        "fallback.apiProfileId",
        "Fallback API profile is missing from the profile list."
      );
    } else if (fbTarget.kind !== "openai-compatible") {
      pushError(
        "fallback",
        "fallback.apiProfileId",
        "Fallback API profile must be OpenAI-compatible."
      );
    }
  }

  const normalizedDraft: AppSettings = {
    ...normalizeAppSettings(draft),
    profiles: normalizedProfiles,
    ais: {
      timeBudgetSecs: ais.timeBudgetSecs,
      braveSecretRef: braveRef || DEFAULT_AIS_SETTINGS.braveSecretRef,
    },
    fallback,
  };

  return {
    valid: errors.length === 0,
    errors,
    fieldErrors,
    firstErrorSection: errors[0]?.section ?? null,
    firstErrorFieldKey: errors[0]?.fieldKey ?? null,
    normalizedDraft,
  };
}

export function pruneKeyDraftInputs(
  prev: Readonly<Record<string, string>>,
  remainingStagedSecrets: Readonly<Record<string, StagedSecretChange>>
): Record<string, string> {
  const next: Record<string, string> = {};
  for (const [ref, change] of Object.entries(remainingStagedSecrets)) {
    if (change.action === "set" && typeof prev[ref] === "string") {
      next[ref] = prev[ref];
    }
  }
  return next;
}

/**
 * Commit Settings draft first (preserving M4.1 persistence safety), and ONLY after durable
 * settings save succeeds, apply staged secret updates and deferred secret deletions.
 * Retains ONLY failed credential operations in remaining state so retries never replay succeeded ones.
 */
export async function commitSettingsWithStagedSecrets(params: {
  draft: AppSettings;
  pendingDeletedSecretRefs: readonly string[];
  stagedSecrets: Readonly<Record<string, StagedSecretChange>>;
  onSave: (next: AppSettings) => Promise<void>;
  setSecretFn: (secretRef: string, value: string) => Promise<void>;
  deleteSecretFn: (secretRef: string) => Promise<void>;
}): Promise<{
  savedDraft: AppSettings;
  secretErrors: string[];
  remainingStagedSecrets: Record<string, StagedSecretChange>;
  remainingPendingDeletedSecretRefs: string[];
  succeededSecretRefs: string[];
}> {
  const validation = validateSettingsDraft(params.draft);
  if (!validation.valid) {
    throw new Error(validation.errors[0]?.message ?? "Invalid settings.");
  }

  const savedDraft = validation.normalizedDraft;
  const secretErrors: string[] = [];
  const remainingStagedSecrets: Record<string, StagedSecretChange> = {};
  const remainingPendingDeletedSecretRefs: string[] = [];
  const succeededSecretRefs: string[] = [];

  // Persist settings FIRST and apply removed-profile deferred deletions via M4.1 path.
  await commitSettingsSaveWithDeferredSecrets({
    draft: savedDraft,
    pendingDeletedSecretRefs: params.pendingDeletedSecretRefs,
    onSave: params.onSave,
    deleteSecretFn: async (ref) => {
      try {
        await params.deleteSecretFn(ref);
        succeededSecretRefs.push(ref);
      } catch (err) {
        remainingPendingDeletedSecretRefs.push(ref);
        secretErrors.push(
          `Could not delete key '${ref}': ${err instanceof Error ? err.message : String(err)}`
        );
      }
    },
  });

  // Apply explicit staged credential edits/deletions ONLY after Settings save succeeded.
  for (const [secretRef, change] of Object.entries(params.stagedSecrets)) {
    const ref = secretRef.trim();
    if (!ref) continue;
    if (change.action === "set") {
      try {
        await params.setSecretFn(ref, change.value);
        succeededSecretRefs.push(ref);
      } catch (err) {
        remainingStagedSecrets[ref] = change;
        secretErrors.push(
          `Could not store key '${ref}': ${err instanceof Error ? err.message : String(err)}`
        );
      }
    } else if (change.action === "delete") {
      try {
        await params.deleteSecretFn(ref);
        succeededSecretRefs.push(ref);
      } catch (err) {
        remainingStagedSecrets[ref] = change;
        secretErrors.push(
          `Could not delete key '${ref}': ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
  }

  return {
    savedDraft,
    secretErrors,
    remainingStagedSecrets,
    remainingPendingDeletedSecretRefs,
    succeededSecretRefs,
  };
}
