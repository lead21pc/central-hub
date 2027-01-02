use keyring::Entry;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs::{self, File};
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, MutexGuard};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager};
use zeroize::Zeroizing;

const KEYRING_SERVICE: &str = "com.centralhub.app";
const MAX_IMPORT_BYTES: u64 = 64 * 1024 * 1024; // 64 MB safety cap
static TMP_SEQ: AtomicU64 = AtomicU64::new(1);
/// Sequence number of the last successful save per file. Storage commands run on worker threads, so
/// this also serializes them.
static LAST_SAVED: Mutex<BTreeMap<&'static str, u64>> = Mutex::new(BTreeMap::new());

fn lock_storage() -> MutexGuard<'static, BTreeMap<&'static str, u64>> {
    LAST_SAVED.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Run `write` unless a newer save of the same file already succeeded.
fn save_in_order(
    file_name: &'static str,
    seq: u64,
    write: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    let mut last_saved = lock_storage();
    if last_saved.get(file_name).is_some_and(|last| *last >= seq) {
        return Ok(());
    }
    write()?;
    last_saved.insert(file_name, seq);
    Ok(())
}

/// Load after any running save. A page that just (re)started begins a new sequence.
fn load_in_order<T>(file_name: &'static str, load: impl FnOnce() -> T) -> T {
    let mut last_saved = lock_storage();
    last_saved.remove(file_name);
    load()
}

/// Block until a running save has finished, so closing the window does not cut it off.
pub fn wait_for_running_save() {
    drop(lock_storage());
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExpectedJsonKind {
    Object,
    Array,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PersistedLoadResult {
    pub status: String,
    pub raw: Option<String>,
    pub quarantined_path: Option<String>,
    pub detail: Option<String>,
}

pub fn strip_utf8_bom(text: &str) -> &str {
    text.strip_prefix('\u{feff}').unwrap_or(text)
}

pub fn is_valid_json_kind(text: &str, expected: ExpectedJsonKind) -> bool {
    let cleaned = strip_utf8_bom(text);
    let Ok(val) = serde_json::from_str::<Value>(cleaned) else {
        return false;
    };
    matches!(
        (val, expected),
        (Value::Object(_), ExpectedJsonKind::Object) | (Value::Array(_), ExpectedJsonKind::Array)
    )
}

fn resolve_app_data_dir_override() -> Option<PathBuf> {
    let raw = std::env::var_os("CENTRAL_HUB_APPDATA_DIR")?;
    let trimmed = raw.to_string_lossy().trim().to_string();
    if trimmed.is_empty() {
        None
    } else {
        Some(PathBuf::from(trimmed))
    }
}

pub fn has_app_data_dir_override() -> bool {
    resolve_app_data_dir_override().is_some()
}

pub(crate) fn app_data_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = match resolve_app_data_dir_override() {
        Some(custom) => custom,
        None => app
            .path()
            .app_data_dir()
            .map_err(|e| format!("Could not determine the app-data directory: {e}"))?,
    };
    fs::create_dir_all(&dir)
        .map_err(|e| format!("Could not create the app-data directory: {e}"))?;
    Ok(dir)
}

fn unique_temp_path(dest: &Path) -> PathBuf {
    let parent = dest.parent().unwrap_or_else(|| Path::new("."));
    let name = dest
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("data.json");
    let pid = std::process::id();
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    parent.join(format!(".{name}.{pid}.{nanos}.{seq}.tmp"))
}

fn is_transient_io_error(err: &std::io::Error) -> bool {
    if err.kind() == ErrorKind::PermissionDenied {
        return true;
    }
    matches!(err.raw_os_error(), Some(5 | 32 | 33))
}

fn read_to_string_with_retry(path: &Path) -> Result<String, std::io::Error> {
    let delays_ms = [40u64, 80u64];
    let mut last_err: Option<std::io::Error> = None;
    for attempt in 0..=delays_ms.len() {
        match fs::read_to_string(path) {
            Ok(s) => return Ok(s),
            Err(e) => {
                let retryable = attempt < delays_ms.len() && is_transient_io_error(&e);
                last_err = Some(e);
                if retryable {
                    thread::sleep(Duration::from_millis(delays_ms[attempt]));
                    continue;
                }
                break;
            }
        }
    }
    Err(last_err.unwrap_or_else(|| std::io::Error::other("read failed")))
}

fn write_temp_and_replace(dest: &Path, content: &str) -> Result<(), String> {
    if let Some(parent) = dest.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("Could not create the storage directory: {e}"))?;
        }
    }
    let tmp = unique_temp_path(dest);
    {
        let mut file =
            File::create(&tmp).map_err(|e| format!("Could not create temporary file '{}': {e}", tmp.display()))?;
        file.write_all(content.as_bytes())
            .map_err(|e| {
                let _ = fs::remove_file(&tmp);
                format!("Could not write the temporary file: {e}")
            })?;
        file.flush().map_err(|e| {
            let _ = fs::remove_file(&tmp);
            format!("Could not flush the temporary file: {e}")
        })?;
        file.sync_all().map_err(|e| {
            let _ = fs::remove_file(&tmp);
            format!("Could not sync the temporary file to disk: {e}")
        })?;
    }

    let delays_ms = [40u64, 80u64];
    let mut last_err: Option<std::io::Error> = None;
    for attempt in 0..=delays_ms.len() {
        match fs::rename(&tmp, dest) {
            Ok(()) => return Ok(()),
            Err(e) => {
                let retryable = attempt < delays_ms.len() && is_transient_io_error(&e);
                last_err = Some(e);
                if retryable {
                    thread::sleep(Duration::from_millis(delays_ms[attempt]));
                    continue;
                }
                break;
            }
        }
    }

    let _ = fs::remove_file(&tmp);
    Err(format!(
        "Atomic file save failed '{}': {}",
        dest.display(),
        last_err
            .map(|e| e.to_string())
            .unwrap_or_else(|| "unknown cause".to_string())
    ))
}

fn backup_path_for(dest: &Path) -> PathBuf {
    let mut os = dest.as_os_str().to_os_string();
    os.push(".bak");
    PathBuf::from(os)
}

pub fn atomic_write_with_validated_backup<V>(
    path: &Path,
    content: &str,
    validator: Option<V>,
) -> Result<(), String>
where
    V: Fn(&str) -> bool,
{
    if let Some(validate) = validator {
        if path.is_file() {
            if let Ok(existing) = read_to_string_with_retry(path) {
                if validate(&existing) {
                    let clean_existing = strip_utf8_bom(&existing);
                    let bak = backup_path_for(path);
                    let _ = write_temp_and_replace(&bak, clean_existing);
                }
            }
        }
    }
    write_temp_and_replace(path, content)
}

pub fn atomic_write_with_backup(
    path: &Path,
    content: &str,
    backup_kind: Option<ExpectedJsonKind>,
) -> Result<(), String> {
    match backup_kind {
        Some(kind) => atomic_write_with_validated_backup(
            path,
            content,
            Some(|raw: &str| is_valid_json_kind(raw, kind)),
        ),
        None => atomic_write_with_validated_backup::<fn(&str) -> bool>(path, content, None),
    }
}

fn atomic_write(path: &Path, content: &str) -> Result<(), String> {
    atomic_write_with_backup(path, content, None)
}

fn quarantine_corrupt_file(primary_path: &Path) -> Result<PathBuf, String> {
    let parent = primary_path.parent().unwrap_or_else(|| Path::new("."));
    let stem = primary_path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("data");
    let ts = now_epoch_secs();
    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let mut candidate = parent.join(format!("{stem}.corrupt.{ts}.json"));
    if candidate.exists() {
        candidate = parent.join(format!("{stem}.corrupt.{ts}.{seq}.json"));
    }

    match fs::rename(primary_path, &candidate) {
        Ok(()) => Ok(candidate),
        Err(_) => {
            fs::copy(primary_path, &candidate).map_err(|e| {
                format!(
                    "Could not quarantine corrupt file '{}' to '{}': {e}",
                    primary_path.display(),
                    candidate.display()
                )
            })?;
            let _ = fs::remove_file(primary_path);
            Ok(candidate)
        }
    }
}

pub fn load_json_with_recovery_with_validator<V, F>(
    dir: &Path,
    file_name: &str,
    validator: V,
    restore_writer: F,
) -> Result<PersistedLoadResult, String>
where
    V: Fn(&str) -> bool,
    F: Fn(&Path, &str) -> Result<(), String>,
{
    let primary_path = dir.join(file_name);
    if !primary_path.is_file() {
        return Ok(PersistedLoadResult {
            status: "missing".to_string(),
            raw: None,
            quarantined_path: None,
            detail: None,
        });
    }

    match read_to_string_with_retry(&primary_path) {
        Ok(raw) => {
            if validator(&raw) {
                return Ok(PersistedLoadResult {
                    status: "ok".to_string(),
                    raw: Some(strip_utf8_bom(&raw).to_string()),
                    quarantined_path: None,
                    detail: None,
                });
            }
            // Read succeeded and content failed JSON/shape check -> genuinely corrupt.
        }
        Err(io_err) => {
            // An I/O error (e.g. sharing violation / PermissionDenied) does NOT prove corruption.
            // Never quarantine on read I/O failure; keep primary untouched and surface the I/O error.
            if io_err.kind() != ErrorKind::InvalidData {
                return Err(format!(
                    "I/O error reading '{file_name}' (file preserved without corruption quarantine): {io_err}"
                ));
            }
        }
    }

    let quarantined = quarantine_corrupt_file(&primary_path)?;
    let quarantined_str = quarantined.to_string_lossy().to_string();

    let bak_path = backup_path_for(&primary_path);
    if bak_path.is_file() {
        if let Ok(bak_raw) = read_to_string_with_retry(&bak_path) {
            if validator(&bak_raw) {
                let clean_bak = strip_utf8_bom(&bak_raw).to_string();
                match restore_writer(&primary_path, &clean_bak) {
                    Ok(()) => {
                        return Ok(PersistedLoadResult {
                            status: "recovered_from_backup".to_string(),
                            raw: Some(clean_bak),
                            quarantined_path: Some(quarantined_str.clone()),
                            detail: Some(format!(
                                "Corrupt file '{file_name}' was quarantined at '{quarantined_str}' and durably restored from '{file_name}.bak'."
                            )),
                        });
                    }
                    Err(write_err) => {
                        return Ok(PersistedLoadResult {
                            status: "recovered_in_memory_restore_failed".to_string(),
                            raw: Some(clean_bak),
                            quarantined_path: Some(quarantined_str.clone()),
                            detail: Some(format!(
                                "Loaded valid data from '{file_name}.bak' into memory (corrupt file quarantined at '{quarantined_str}'), but restoring '{file_name}' on disk failed: {write_err}"
                            )),
                        });
                    }
                }
            }
        }
    }

    Ok(PersistedLoadResult {
        status: "quarantined_corrupt".to_string(),
        raw: None,
        quarantined_path: Some(quarantined_str.clone()),
        detail: Some(format!(
            "Corrupt file '{file_name}' was quarantined at '{quarantined_str}' (no valid backup)."
        )),
    })
}

pub fn load_json_with_recovery_with_writer<F>(
    dir: &Path,
    file_name: &str,
    expected: ExpectedJsonKind,
    restore_writer: F,
) -> Result<PersistedLoadResult, String>
where
    F: Fn(&Path, &str) -> Result<(), String>,
{
    load_json_with_recovery_with_validator(
        dir,
        file_name,
        |raw| is_valid_json_kind(raw, expected),
        restore_writer,
    )
}

pub fn load_json_with_recovery_inner(
    dir: &Path,
    file_name: &str,
    expected: ExpectedJsonKind,
) -> Result<PersistedLoadResult, String> {
    load_json_with_recovery_with_writer(dir, file_name, expected, write_temp_and_replace)
}

pub fn validate_no_plaintext_keys(json_text: &str) -> Result<(), String> {
    let val: Value = serde_json::from_str(strip_utf8_bom(json_text))
        .map_err(|e| format!("Invalid settings JSON: {e}"))?;
    fn walk(v: &Value) -> Result<(), String> {
        match v {
            Value::Object(map) => {
                for (k, child) in map {
                    let lower = k.to_ascii_lowercase();
                    if lower == "apikey"
                        || lower == "api_key"
                        || lower == "openai_api_key"
                        || lower == "brave_api_key"
                    {
                        return Err(
                            "Refused to save a plaintext API key in settings.json; use Windows Credential Manager."
                                .to_string(),
                        );
                    }
                    walk(child)?;
                }
            }
            Value::Array(arr) => {
                for item in arr {
                    walk(item)?;
                }
            }
            _ => {}
        }
        Ok(())
    }
    walk(&val)
}

fn validate_secret_ref(secret_ref: &str) -> Result<&str, String> {
    let trimmed = secret_ref.trim();
    if trimmed.is_empty() || trimmed.len() > 128 {
        return Err("Invalid secret reference name.".to_string());
    }
    if !trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, ':' | '-' | '_' | '.'))
    {
        return Err("Secret reference name contains prohibited characters.".to_string());
    }
    Ok(trimmed)
}

pub fn resolve_secret_internal(secret_ref: &str) -> Result<Option<Zeroizing<String>>, String> {
    let trimmed = secret_ref.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    let clean_ref = validate_secret_ref(trimmed)?;
    let entry = Entry::new(KEYRING_SERVICE, clean_ref)
        .map_err(|_| "Could not initialize Windows Credential Manager.".to_string())?;
    match entry.get_password() {
        Ok(val) => {
            let z = Zeroizing::new(val);
            if z.trim().is_empty() {
                Ok(None)
            } else {
                Ok(Some(z))
            }
        }
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(_) => Err("Could not read the key from Windows Credential Manager.".to_string()),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredProfileBinding {
    id: String,
    kind: String,
    base_url: String,
    secret_ref: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredSettingsBinding {
    #[serde(default)]
    profiles: Vec<StoredProfileBinding>,
}

fn urls_share_bound_prefix(base: &reqwest::Url, target: &reqwest::Url) -> bool {
    if !base.scheme().eq_ignore_ascii_case(target.scheme()) {
        return false;
    }
    let base_host = match base.host_str() {
        Some(h) => h.to_ascii_lowercase(),
        None => return false,
    };
    let target_host = match target.host_str() {
        Some(h) => h.to_ascii_lowercase(),
        None => return false,
    };
    if base_host != target_host {
        return false;
    }
    if base.port_or_known_default() != target.port_or_known_default() {
        return false;
    }
    let base_path = base.path().trim_end_matches('/');
    let target_path = target.path().trim_end_matches('/');
    if base_path.is_empty() {
        return true;
    }
    target_path == base_path || target_path.starts_with(&format!("{base_path}/"))
}

pub fn verify_profile_endpoint_binding_from_json(
    settings_json: &str,
    profile_id: Option<&str>,
    secret_ref: &str,
    target_url: &reqwest::Url,
) -> Result<(), String> {
    let clean_ref = validate_secret_ref(secret_ref)?;
    let parsed: StoredSettingsBinding = serde_json::from_str(strip_utf8_bom(settings_json))
        .map_err(|_| "Could not read profile binding from settings.json.".to_string())?;

    let matched = parsed.profiles.iter().find(|p| {
        p.kind == "openai-compatible"
            && p.secret_ref.trim() == clean_ref
            && match profile_id {
                Some(pid) if !pid.trim().is_empty() => p.id.trim() == pid.trim(),
                _ => true,
            }
    });

    let profile = matched.ok_or_else(|| {
        "Refused to send credentials: no saved profile matches (profileId, secretRef)."
            .to_string()
    })?;

    let base_url = reqwest::Url::parse(profile.base_url.trim())
        .map_err(|_| "Invalid base endpoint in the saved profile.".to_string())?;

    if !urls_share_bound_prefix(&base_url, target_url) {
        return Err(
            "Refused to send credentials: the destination URL is outside the profile's bound endpoint origin/prefix."
                .to_string(),
        );
    }

    Ok(())
}

pub fn verify_profile_endpoint_binding_in_dir(
    dir: &Path,
    profile_id: Option<&str>,
    secret_ref: &str,
    target_url: &reqwest::Url,
) -> Result<(), String> {
    let path = dir.join("settings.json");
    if !path.is_file() {
        return Err(
            "Refused to send credentials: settings.json is missing, so endpoint binding cannot be verified."
                .to_string(),
        );
    }
    let content = read_to_string_with_retry(&path)
        .map_err(|_| "Could not read settings.json to verify endpoint binding.".to_string())?;
    verify_profile_endpoint_binding_from_json(&content, profile_id, secret_ref, target_url)
}

pub fn verify_profile_endpoint_binding(
    app: &AppHandle,
    profile_id: Option<&str>,
    secret_ref: &str,
    target_url: &reqwest::Url,
) -> Result<(), String> {
    let dir = app_data_path(app)?;
    verify_profile_endpoint_binding_in_dir(&dir, profile_id, secret_ref, target_url)
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WindowState {
    pub width: u32,
    pub height: u32,
    #[serde(default)]
    pub maximized: bool,
}

fn is_valid_window_size(width: u32, height: u32) -> bool {
    (900..=7680).contains(&width) && (600..=4320).contains(&height)
}

pub fn load_window_state_inner(dir: &Path) -> Option<WindowState> {
    let path = dir.join("window_state.json");
    let raw = fs::read_to_string(path).ok()?;
    let state: WindowState = serde_json::from_str(strip_utf8_bom(&raw)).ok()?;
    if is_valid_window_size(state.width, state.height) {
        Some(state)
    } else {
        None
    }
}

pub fn save_window_state_inner(dir: &Path, state: &WindowState) -> Result<(), String> {
    if !is_valid_window_size(state.width, state.height) {
        return Err("Window dimensions are outside the valid range.".to_string());
    }
    let json_text = serde_json::to_string_pretty(state)
        .map_err(|e| format!("Could not serialize window_state: {e}"))?;
    atomic_write(&dir.join("window_state.json"), &json_text)
}

pub fn load_window_state(app: &AppHandle) -> Option<WindowState> {
    let dir = app_data_path(app).ok()?;
    load_window_state_inner(&dir)
}

pub fn save_window_state(app: &AppHandle, state: &WindowState) {
    if let Ok(dir) = app_data_path(app) {
        let _ = save_window_state_inner(&dir, state);
    }
}

#[tauri::command]
pub fn get_app_data_dir(app: AppHandle) -> Result<String, String> {
    let dir = app_data_path(&app)?;
    Ok(dir.to_string_lossy().to_string())
}

#[tauri::command(async)]
pub fn load_settings(app: AppHandle) -> Result<PersistedLoadResult, String> {
    let dir = app_data_path(&app)?;
    load_in_order("settings.json", || {
        load_json_with_recovery_inner(&dir, "settings.json", ExpectedJsonKind::Object)
    })
}

#[tauri::command(async)]
pub fn save_settings(app: AppHandle, settings_json: String, seq: u64) -> Result<(), String> {
    let clean = strip_utf8_bom(&settings_json);
    validate_no_plaintext_keys(clean)?;
    if !is_valid_json_kind(clean, ExpectedJsonKind::Object) {
        return Err("settings.json configuration must be a valid JSON object.".to_string());
    }
    let path = app_data_path(&app)?.join("settings.json");
    save_in_order("settings.json", seq, || {
        atomic_write_with_backup(&path, clean, Some(ExpectedJsonKind::Object))
    })
}

#[tauri::command(async)]
pub fn load_sessions(app: AppHandle) -> Result<PersistedLoadResult, String> {
    let dir = app_data_path(&app)?;
    load_in_order("sessions.json", || {
        load_json_with_recovery_inner(&dir, "sessions.json", ExpectedJsonKind::Array)
    })
}

/// Keep sessions.json (or the backup it was loaded from) under a name derived from its content,
/// so repeated starts do not pile up copies.
pub fn preserve_sessions_copy_in_dir(dir: &Path) -> Result<String, String> {
    let primary = dir.join("sessions.json");
    let source = if primary.is_file() {
        primary
    } else {
        backup_path_for(&primary)
    };
    let content = read_to_string_with_retry(&source).map_err(|e| e.to_string())?;
    let digest = Sha256::digest(content.as_bytes());
    let id: String = digest.iter().take(6).map(|b| format!("{b:02x}")).collect();
    let name = format!("sessions.skipped.{id}.json");
    let target = dir.join(&name);
    if !target.is_file() {
        write_temp_and_replace(&target, &content)?;
    }
    Ok(name)
}

#[tauri::command(async)]
pub fn preserve_sessions_copy(app: AppHandle) -> Result<String, String> {
    let dir = app_data_path(&app)?;
    let _guard = lock_storage();
    preserve_sessions_copy_in_dir(&dir)
}

#[tauri::command(async)]
pub fn save_sessions(app: AppHandle, sessions_json: String, seq: u64) -> Result<(), String> {
    let clean = strip_utf8_bom(&sessions_json);
    if !is_valid_json_kind(clean, ExpectedJsonKind::Array) {
        return Err("Conversation history JSON must be a valid JSON array.".to_string());
    }
    let path = app_data_path(&app)?.join("sessions.json");
    save_in_order("sessions.json", seq, || {
        atomic_write_with_backup(&path, clean, Some(ExpectedJsonKind::Array))
    })
}

fn is_non_negative_json_number(v: &Value) -> bool {
    match v {
        Value::Number(n) => {
            n.as_u64().is_some() || n.as_f64().is_some_and(|f| f.is_finite() && f >= 0.0)
        }
        _ => false,
    }
}

pub fn is_valid_usage_ledger_json(text: &str) -> bool {
    let cleaned = strip_utf8_bom(text);
    let Ok(Value::Object(obj)) = serde_json::from_str::<Value>(cleaned) else {
        return false;
    };
    if obj.get("version").and_then(|v| v.as_u64()) != Some(1) {
        return false;
    }
    if let Some(ib) = obj.get("incompleteBefore") {
        if !ib.as_str().is_some_and(|s| !s.trim().is_empty()) {
            return false;
        }
    }
    let Some(Value::Array(records)) = obj.get("records") else {
        return false;
    };
    for item in records {
        let Some(rec) = item.as_object() else {
            return false;
        };
        let Some(turn_id) = rec.get("turnId").and_then(|v| v.as_str()) else {
            return false;
        };
        let Some(profile_id) = rec.get("profileId").and_then(|v| v.as_str()) else {
            return false;
        };
        let Some(phase) = rec.get("phase").and_then(|v| v.as_str()) else {
            return false;
        };
        if !matches!(phase, "router" | "ais" | "main") {
            return false;
        }
        let Some(executor_kind) = rec.get("executorKind").and_then(|v| v.as_str()) else {
            return false;
        };
        if !matches!(executor_kind, "openai-compatible" | "cli-codex" | "cli-claude") {
            return false;
        }
        let Some(completeness) = rec.get("completeness").and_then(|v| v.as_str()) else {
            return false;
        };
        if !matches!(completeness, "complete" | "partial" | "unknown") {
            return false;
        }
        let Some(ts) = rec.get("timestamp").and_then(|v| v.as_str()) else {
            return false;
        };
        if ts.trim().is_empty() {
            return false;
        }
        let Ok(expected_id) = serde_json::to_string(&[turn_id, phase, profile_id]) else {
            return false;
        };
        if rec.get("id").and_then(|v| v.as_str()) != Some(expected_id.as_str()) {
            return false;
        }
        match rec.get("usage") {
            Some(Value::Object(u)) => {
                let Some(in_tok) = u.get("inputTokens") else {
                    return false;
                };
                let Some(out_tok) = u.get("outputTokens") else {
                    return false;
                };
                let Some(tot_tok) = u.get("totalTokens") else {
                    return false;
                };
                if !is_non_negative_json_number(in_tok)
                    || !is_non_negative_json_number(out_tok)
                    || !is_non_negative_json_number(tot_tok)
                {
                    return false;
                }
                if let Some(cached) = u.get("cachedTokens") {
                    if !is_non_negative_json_number(cached) {
                        return false;
                    }
                }
            }
            Some(_) => return false,
            None => {
                if completeness != "unknown" {
                    return false;
                }
            }
        }
    }
    true
}

pub fn load_usage_ledger_inner(dir: &Path) -> Result<PersistedLoadResult, String> {
    load_json_with_recovery_with_validator(
        dir,
        "usage.json",
        is_valid_usage_ledger_json,
        write_temp_and_replace,
    )
}

pub fn save_usage_ledger_inner(dir: &Path, ledger_json: &str) -> Result<(), String> {
    let clean = strip_utf8_bom(ledger_json);
    validate_no_plaintext_keys(clean)?;
    if !is_valid_usage_ledger_json(clean) {
        return Err("Invalid usage ledger JSON object".to_string());
    }
    atomic_write_with_validated_backup(
        &dir.join("usage.json"),
        clean,
        Some(is_valid_usage_ledger_json),
    )
}

#[tauri::command(async)]
pub fn load_usage_ledger(app: AppHandle) -> Result<PersistedLoadResult, String> {
    let dir = app_data_path(&app)?;
    load_in_order("usage.json", || load_usage_ledger_inner(&dir))
}

#[tauri::command(async)]
pub fn save_usage_ledger(app: AppHandle, ledger_json: String, seq: u64) -> Result<(), String> {
    let dir = app_data_path(&app)?;
    save_in_order("usage.json", seq, || save_usage_ledger_inner(&dir, &ledger_json))
}

fn validate_dialog_extension(path: &Path, allowed_exts: &[&str]) -> Result<String, String> {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    if allowed_exts.iter().any(|allowed| *allowed == ext) {
        Ok(ext)
    } else {
        Err(format!(
            "File extension is not allowed (supported: {}).",
            allowed_exts
                .iter()
                .map(|e| format!(".{e}"))
                .collect::<Vec<_>>()
                .join(", ")
        ))
    }
}

pub fn read_import_file_inner(path: &Path) -> Result<String, String> {
    if path.as_os_str().is_empty() {
        return Err("Import file path is empty.".to_string());
    }
    validate_dialog_extension(path, &["json"])?;
    if !path.is_file() {
        return Err("JSON backup does not exist or is not a valid file.".to_string());
    }
    let meta = fs::metadata(path).map_err(|e| format!("Could not read import file metadata: {e}"))?;
    if meta.len() > MAX_IMPORT_BYTES {
        return Err("Backup file exceeds the safe size limit (64 MB).".to_string());
    }
    let raw = fs::read_to_string(path).map_err(|e| format!("Could not read the JSON backup file: {e}"))?;
    Ok(strip_utf8_bom(&raw).to_string())
}

pub fn write_export_file_inner(path: &Path, content: &str) -> Result<(), String> {
    if path.as_os_str().is_empty() {
        return Err("Export file path is empty.".to_string());
    }
    let ext = validate_dialog_extension(path, &["json", "md"])?;
    if ext == "json" {
        validate_no_plaintext_keys(content)?;
    }
    atomic_write(path, content)
}

#[tauri::command(async)]
pub fn read_import_file(path: String) -> Result<String, String> {
    read_import_file_inner(Path::new(path.trim()))
}

#[tauri::command(async)]
pub fn write_export_file(path: String, content: String) -> Result<(), String> {
    write_export_file_inner(Path::new(path.trim()), &content)
}

#[tauri::command]
pub fn set_secret(secret_ref: String, secret_value: String) -> Result<(), String> {
    let clean_ref = validate_secret_ref(&secret_ref)?;
    let entry = Entry::new(KEYRING_SERVICE, clean_ref)
        .map_err(|_| "Could not initialize Windows Credential Manager.".to_string())?;
    let z_val = Zeroizing::new(secret_value);
    if z_val.trim().is_empty() {
        return match entry.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(_) => Err("Could not delete the key from Windows Credential Manager.".to_string()),
        };
    }
    entry
        .set_password(z_val.trim())
        .map_err(|_| "Could not store the key in Windows Credential Manager.".to_string())
}

#[tauri::command]
pub fn has_secret(secret_ref: String) -> Result<bool, String> {
    Ok(resolve_secret_internal(&secret_ref)?.is_some())
}

#[tauri::command]
pub fn delete_secret(secret_ref: String) -> Result<(), String> {
    let clean_ref = validate_secret_ref(&secret_ref)?;
    let entry = Entry::new(KEYRING_SERVICE, clean_ref)
        .map_err(|_| "Could not initialize Windows Credential Manager.".to_string())?;
    match entry.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(_) => Err("Could not delete the key from Windows Credential Manager.".to_string()),
    }
}

fn now_epoch_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

#[tauri::command]
pub fn clear_ais_cache(app: AppHandle) -> Result<(), String> {
    let dir = app_data_path(&app)?.join("ais_cache");
    clear_ais_cache_inner(&dir)
}

fn clear_ais_cache_inner(dir: &Path) -> Result<(), String> {
    if dir.exists() {
        fs::remove_dir_all(dir).map_err(|e| format!("Could not clear AIS cache: {e}"))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_plaintext_api_keys_in_settings() {
        let bad = r#"{"profiles":[{"id":"a","apiKey":"sk-test"}]}"#;
        assert!(validate_no_plaintext_keys(bad).is_err());

        let good = r#"{"profiles":[{"id":"a","secretRef":"profile:a"}]}"#;
        assert!(validate_no_plaintext_keys(good).is_ok());
    }

    #[test]
    fn enforces_endpoint_to_secret_ref_binding() {
        let settings = r#"{
            "profiles": [
                {
                    "id": "openai-default",
                    "kind": "openai-compatible",
                    "baseUrl": "https://api.openai.com/v1",
                    "secretRef": "profile:openai-default"
                }
            ]
        }"#;

        let ok_url = reqwest::Url::parse("https://api.openai.com/v1/chat/completions").unwrap();
        assert!(verify_profile_endpoint_binding_from_json(
            settings,
            Some("openai-default"),
            "profile:openai-default",
            &ok_url
        )
        .is_ok());

        let evil_host = reqwest::Url::parse("https://evil.example/v1/chat/completions").unwrap();
        assert!(verify_profile_endpoint_binding_from_json(
            settings,
            Some("openai-default"),
            "profile:openai-default",
            &evil_host
        )
        .is_err());

        let wrong_path = reqwest::Url::parse("https://api.openai.com/other/chat").unwrap();
        assert!(verify_profile_endpoint_binding_from_json(
            settings,
            Some("openai-default"),
            "profile:openai-default",
            &wrong_path
        )
        .is_err());

        let wrong_profile = reqwest::Url::parse("https://api.openai.com/v1/models").unwrap();
        assert!(verify_profile_endpoint_binding_from_json(
            settings,
            Some("other-profile"),
            "profile:openai-default",
            &wrong_profile
        )
        .is_err());
    }

    #[test]
    fn clear_ais_cache_removes_legacy_data_only_on_request() {
        let root = std::env::temp_dir().join(format!(
            "central_hub_clear_cache_test_{}_{}",
            std::process::id(), TMP_SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        let dir = root.join("ais_cache");
        fs::create_dir_all(dir.join("search")).unwrap();
        fs::create_dir_all(dir.join("pages")).unwrap();
        fs::write(dir.join("search/old.json"), r#"{"createdAtSecs":1,"data":"old"}"#).unwrap();
        fs::write(dir.join("pages/corrupt.json"), "{broken json").unwrap();
        fs::write(root.join("sessions.json"), "[]").unwrap();
        assert!(dir.join("search/old.json").exists());
        clear_ais_cache_inner(&dir).unwrap();
        assert!(!dir.exists());
        assert_eq!(fs::read_to_string(root.join("sessions.json")).unwrap(), "[]");
        clear_ais_cache_inner(&dir).unwrap();
        assert!(!dir.exists());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn handles_utf8_bom_across_load_binding_and_import() {
        let dir = std::env::temp_dir().join(format!(
            "central_hub_m41_bom_{}_{}",
            std::process::id(),
            TMP_SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&dir).unwrap();

        let bom_settings = "\u{feff}{\"profiles\":[{\"id\":\"p1\",\"kind\":\"openai-compatible\",\"baseUrl\":\"https://api.openai.com/v1\",\"secretRef\":\"profile:p1\"}]}";
        fs::write(dir.join("settings.json"), bom_settings.as_bytes()).unwrap();

        let loaded =
            load_json_with_recovery_inner(&dir, "settings.json", ExpectedJsonKind::Object).unwrap();
        assert_eq!(loaded.status, "ok");
        assert!(!loaded.raw.as_deref().unwrap().starts_with('\u{feff}'));

        let ok_url = reqwest::Url::parse("https://api.openai.com/v1/models").unwrap();
        assert!(verify_profile_endpoint_binding_from_json(
            bom_settings,
            Some("p1"),
            "profile:p1",
            &ok_url
        )
        .is_ok());

        let bom_sessions = "\u{feff}[{\"id\":\"s1\",\"title\":\"Chat\",\"createdAt\":\"2026-01-01T00:00:00Z\",\"updatedAt\":\"2026-01-01T00:00:00Z\",\"messages\":[]}]";
        let import_path = dir.join("backup.json");
        fs::write(&import_path, bom_sessions.as_bytes()).unwrap();
        let imported = read_import_file_inner(&import_path).unwrap();
        assert!(imported.starts_with('['));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn atomic_write_preserves_valid_backup_and_never_overwrites_backup_with_corrupt_primary() {
        let dir = std::env::temp_dir().join(format!(
            "central_hub_m41_atomic_{}_{}",
            std::process::id(),
            TMP_SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&dir).unwrap();
        let target = dir.join("sessions.json");
        let bak = dir.join("sessions.json.bak");

        let t1 = unique_temp_path(&target);
        let t2 = unique_temp_path(&target);
        assert_ne!(t1, t2);

        atomic_write_with_backup(&target, r#"[{"id":"v1"}]"#, Some(ExpectedJsonKind::Array))
            .unwrap();
        assert!(!bak.exists());

        atomic_write_with_backup(&target, r#"[{"id":"v2"}]"#, Some(ExpectedJsonKind::Array))
            .unwrap();
        assert_eq!(fs::read_to_string(&bak).unwrap(), r#"[{"id":"v1"}]"#);
        assert_eq!(fs::read_to_string(&target).unwrap(), r#"[{"id":"v2"}]"#);

        // Corrupt primary manually, then write v3 -> .bak MUST remain v1 (not overwritten by corrupt bytes)
        fs::write(&target, "{corrupt-not-json").unwrap();
        atomic_write_with_backup(&target, r#"[{"id":"v3"}]"#, Some(ExpectedJsonKind::Array))
            .unwrap();
        assert_eq!(fs::read_to_string(&bak).unwrap(), r#"[{"id":"v1"}]"#);
        assert_eq!(fs::read_to_string(&target).unwrap(), r#"[{"id":"v3"}]"#);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn older_save_never_replaces_a_newer_one_but_still_runs_after_a_failure() {
        let log = std::cell::RefCell::new(Vec::new());
        let save = |seq: u64, ok: bool| {
            save_in_order("ordering-test.json", seq, || {
                log.borrow_mut().push(seq);
                if ok { Ok(()) } else { Err("disk full".to_string()) }
            })
        };
        assert!(save(12, false).is_err());
        assert!(save(10, true).is_ok(), "older data is better than none after a failure");
        assert!(save(13, true).is_ok());
        assert!(save(11, true).is_ok(), "superseded save reports success");
        assert_eq!(*log.borrow(), vec![12, 10, 13]);

        // A reloaded page may start with lower numbers.
        load_in_order("ordering-test.json", || ());
        assert!(save(1, true).is_ok());
        assert_eq!(log.borrow().last(), Some(&1));
    }

    #[test]
    fn preserved_sessions_copy_survives_later_saves_and_is_not_duplicated() {
        let dir = std::env::temp_dir().join(format!(
            "central_hub_preserve_{}_{}",
            std::process::id(),
            TMP_SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&dir).unwrap();
        let original = r#"[{"id":"damaged"}]"#;
        fs::write(dir.join("sessions.json"), original).unwrap();

        let name = preserve_sessions_copy_in_dir(&dir).unwrap();
        assert_eq!(preserve_sessions_copy_in_dir(&dir).unwrap(), name);
        for content in ["[1]", "[2]"] {
            atomic_write_with_backup(&dir.join("sessions.json"), content, Some(ExpectedJsonKind::Array))
                .unwrap();
        }
        assert_eq!(fs::read_to_string(dir.join(&name)).unwrap(), original);
        let copies = fs::read_dir(&dir)
            .unwrap()
            .filter(|e| e.as_ref().unwrap().file_name().to_string_lossy().contains("skipped"))
            .count();
        assert_eq!(copies, 1);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn recovery_quarantines_corrupt_primary_and_restores_from_valid_backup_or_safe_default() {
        let dir = std::env::temp_dir().join(format!(
            "central_hub_m41_rec_{}_{}",
            std::process::id(),
            TMP_SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&dir).unwrap();

        // Case 1: corrupt primary + valid .bak -> recovered_from_backup + corrupt file quarantined
        fs::write(dir.join("sessions.json"), "<<<corrupt>>>").unwrap();
        fs::write(dir.join("sessions.json.bak"), r#"[{"id":"restored"}]"#).unwrap();

        let rec =
            load_json_with_recovery_inner(&dir, "sessions.json", ExpectedJsonKind::Array).unwrap();
        assert_eq!(rec.status, "recovered_from_backup");
        assert_eq!(rec.raw.as_deref(), Some(r#"[{"id":"restored"}]"#));
        let q_path = PathBuf::from(rec.quarantined_path.unwrap());
        assert!(q_path.is_file());
        assert_eq!(fs::read_to_string(&q_path).unwrap(), "<<<corrupt>>>");
        assert_eq!(
            fs::read_to_string(dir.join("sessions.json")).unwrap(),
            r#"[{"id":"restored"}]"#
        );

        // Case 2: corrupt primary + no .bak -> quarantined_corrupt + raw None
        fs::write(dir.join("settings.json"), "not-an-object").unwrap();
        let rec2 =
            load_json_with_recovery_inner(&dir, "settings.json", ExpectedJsonKind::Object).unwrap();
        assert_eq!(rec2.status, "quarantined_corrupt");
        assert!(rec2.raw.is_none());
        let q_path2 = PathBuf::from(rec2.quarantined_path.unwrap());
        assert!(q_path2.is_file());
        assert!(!dir.join("settings.json").exists());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn export_and_import_enforce_extension_and_no_plaintext_secret_boundaries() {
        let dir = std::env::temp_dir().join(format!(
            "central_hub_m41_io_{}_{}",
            std::process::id(),
            TMP_SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&dir).unwrap();

        assert!(write_export_file_inner(&dir.join("bad.exe"), "{}").is_err());
        assert!(read_import_file_inner(&dir.join("bad.txt")).is_err());
        assert!(write_export_file_inner(
            &dir.join("leak.json"),
            r#"{"apiKey":"should-not-export"}"#
        )
        .is_err());

        let oversized = dir.join("oversized.json");
        File::create(&oversized).unwrap().set_len(64 * 1024 * 1024 + 1).unwrap();
        assert_eq!(read_import_file_inner(&oversized).unwrap_err(),
            "Backup file exceeds the safe size limit (64 MB).");

        let ok_json = dir.join("export.json");
        write_export_file_inner(&ok_json, r#"{"schemaVersion":1,"sessions":[]}"#).unwrap();
        assert!(!dir.join("export.json.bak").exists());
        assert_eq!(
            read_import_file_inner(&ok_json).unwrap(),
            r#"{"schemaVersion":1,"sessions":[]}"#
        );

        let ok_md = dir.join("chat.md");
        write_export_file_inner(&ok_md, "# Exported Chat\n").unwrap();
        assert_eq!(fs::read_to_string(&ok_md).unwrap(), "# Exported Chat\n");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn surfaces_final_write_error_and_cleans_up_temp_files() {
        let dir = std::env::temp_dir().join(format!(
            "central_hub_m41_werr_{}_{}",
            std::process::id(),
            TMP_SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&dir).unwrap();

        // Create a directory where the target file should be so fs::rename deterministically fails
        let colliding_dir_target = dir.join("sessions.json");
        fs::create_dir_all(&colliding_dir_target).unwrap();

        let err = atomic_write_with_backup(
            &colliding_dir_target,
            r#"[{"id":"fail"}]"#,
            Some(ExpectedJsonKind::Array),
        )
        .unwrap_err();
        assert!(err.contains("Atomic file save failed"));

        // Verify zero leaked .tmp files remain in parent directory
        let leaked_tmps: Vec<_> = fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| {
                e.file_name()
                    .to_string_lossy()
                    .ends_with(".tmp")
            })
            .collect();
        assert!(leaked_tmps.is_empty());

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn windows_transient_and_sustained_file_lock_integration() {
        use std::os::windows::fs::OpenOptionsExt;
        use std::sync::Arc;

        let dir = std::env::temp_dir().join(format!(
            "central_hub_m41_winlock_{}_{}",
            std::process::id(),
            TMP_SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&dir).unwrap();
        let target = dir.join("sessions.json");

        atomic_write_with_backup(&target, r#"[{"id":"init"}]"#, Some(ExpectedJsonKind::Array))
            .unwrap();

        // 1. Transient exclusive lock (released after 45ms) -> bounded retry succeeds
        let lock_path = target.clone();
        let ready = Arc::new(std::sync::Barrier::new(2));
        let ready_clone = Arc::clone(&ready);
        let locker = thread::spawn(move || {
            let _locked = fs::OpenOptions::new()
                .read(true)
                .write(true)
                .share_mode(0)
                .open(&lock_path)
                .unwrap();
            ready_clone.wait();
            thread::sleep(Duration::from_millis(45));
        });
        ready.wait();
        atomic_write_with_backup(&target, r#"[{"id":"after_transient"}]"#, Some(ExpectedJsonKind::Array))
            .unwrap();
        locker.join().unwrap();
        assert_eq!(fs::read_to_string(&target).unwrap(), r#"[{"id":"after_transient"}]"#);
        assert_eq!(
            fs::read_to_string(dir.join("sessions.json.bak")).unwrap(),
            r#"[{"id":"init"}]"#
        );

        // 2. Sustained exclusive lock -> surfaces error cleanly without corrupting primary or leaking .tmp
        let sustained_handle = fs::OpenOptions::new()
            .read(true)
            .write(true)
            .share_mode(0)
            .open(&target)
            .unwrap();

        let lock_err = atomic_write_with_backup(
            &target,
            r#"[{"id":"blocked_write"}]"#,
            Some(ExpectedJsonKind::Array),
        )
        .unwrap_err();
        assert!(lock_err.contains("Atomic file save failed"));

        drop(sustained_handle);
        assert_eq!(fs::read_to_string(&target).unwrap(), r#"[{"id":"after_transient"}]"#);

        let leaked_tmps: Vec<_> = fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().ends_with(".tmp"))
            .collect();
        assert!(leaked_tmps.is_empty());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn window_state_roundtrip_and_bounds_validation() {
        let dir = std::env::temp_dir().join(format!(
            "central_hub_m41_winstate_{}_{}",
            std::process::id(),
            TMP_SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&dir).unwrap();

        let state = WindowState {
            width: 1440,
            height: 920,
            maximized: true,
        };
        save_window_state_inner(&dir, &state).unwrap();
        assert_eq!(load_window_state_inner(&dir), Some(state));

        assert!(save_window_state_inner(
            &dir,
            &WindowState {
                width: 200,
                height: 150,
                maximized: false,
            }
        )
        .is_err());

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn windows_transient_read_lock_loads_without_quarantine() {
        use std::os::windows::fs::OpenOptionsExt;
        use std::sync::Arc;

        let dir = std::env::temp_dir().join(format!(
            "central_hub_m41_trread_{}_{}",
            std::process::id(),
            TMP_SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&dir).unwrap();
        let primary = dir.join("sessions.json");
        let payload = r#"[{"id":"valid_transient"}]"#;
        fs::write(&primary, payload).unwrap();

        let lock_path = primary.clone();
        let ready = Arc::new(std::sync::Barrier::new(2));
        let ready_clone = Arc::clone(&ready);
        let locker = thread::spawn(move || {
            let _locked = fs::OpenOptions::new()
                .read(true)
                .write(true)
                .share_mode(0)
                .open(&lock_path)
                .unwrap();
            ready_clone.wait();
            thread::sleep(Duration::from_millis(45));
        });
        ready.wait();

        let loaded =
            load_json_with_recovery_inner(&dir, "sessions.json", ExpectedJsonKind::Array).unwrap();
        locker.join().unwrap();

        assert_eq!(loaded.status, "ok");
        assert_eq!(loaded.raw.as_deref(), Some(payload));
        assert!(loaded.quarantined_path.is_none());
        assert_eq!(fs::read_to_string(&primary).unwrap(), payload);

        let corrupt_files: Vec<_> = fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().contains(".corrupt."))
            .collect();
        assert!(corrupt_files.is_empty());

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn windows_sustained_read_lock_returns_io_error_without_quarantine() {
        use std::os::windows::fs::OpenOptionsExt;

        let dir = std::env::temp_dir().join(format!(
            "central_hub_m41_susread_{}_{}",
            std::process::id(),
            TMP_SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&dir).unwrap();
        let primary = dir.join("sessions.json");
        let payload = r#"[{"id":"valid_sustained"}]"#;
        fs::write(&primary, payload).unwrap();

        let sustained_handle = fs::OpenOptions::new()
            .read(true)
            .write(true)
            .share_mode(0)
            .open(&primary)
            .unwrap();

        let err = load_json_with_recovery_inner(&dir, "sessions.json", ExpectedJsonKind::Array)
            .unwrap_err();
        assert!(err.contains("I/O error reading 'sessions.json'"));

        drop(sustained_handle);

        // Primary MUST remain untouched and zero *.corrupt.* files may exist
        assert_eq!(fs::read_to_string(&primary).unwrap(), payload);
        let corrupt_files: Vec<_> = fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().contains(".corrupt."))
            .collect();
        assert!(corrupt_files.is_empty());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn backup_restore_write_failure_does_not_claim_durable_recovery() {
        let dir = std::env::temp_dir().join(format!(
            "central_hub_m41_bakfail_{}_{}",
            std::process::id(),
            TMP_SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&dir).unwrap();

        let bak_payload = r#"[{"id":"from_valid_bak"}]"#;
        fs::write(dir.join("sessions.json"), "<<<corrupt-primary>>>").unwrap();
        fs::write(dir.join("sessions.json.bak"), bak_payload).unwrap();

        let res = load_json_with_recovery_with_writer(
            &dir,
            "sessions.json",
            ExpectedJsonKind::Array,
            |_dest, _content| Err("Simulated destination read-only failure".to_string()),
        )
        .unwrap();

        assert_ne!(res.status, "recovered_from_backup");
        assert_eq!(res.status, "recovered_in_memory_restore_failed");
        assert_eq!(res.raw.as_deref(), Some(bak_payload));
        assert!(res
            .detail
            .as_deref()
            .unwrap_or("")
            .contains("Simulated destination read-only failure"));

        let q_path = PathBuf::from(res.quarantined_path.unwrap());
        assert!(q_path.is_file());
        assert_eq!(fs::read_to_string(&q_path).unwrap(), "<<<corrupt-primary>>>");
        assert!(!dir.join("sessions.json").exists());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn m4b_usage_ledger_quarantines_malformed_schema_json_and_recovers_from_backup_or_missing() {
        let dir = std::env::temp_dir().join(format!(
            "central_hub_m4b_usage_{}_{}",
            std::process::id(),
            TMP_SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&dir).unwrap();

        let valid_ledger = r#"{"version":1,"records":[{"id":"[\"t1\",\"main\",\"p1\"]","turnId":"t1","timestamp":"2026-12-12T00:00:00Z","profileId":"p1","executorKind":"openai-compatible","phase":"main","completeness":"complete","usage":{"inputTokens":10,"outputTokens":5,"totalTokens":15}}]}"#;
        let malformed_schema = r#"{"version":1,"records":[{"broken":true}]}"#;

        // 1. Malformed schema primary + valid backup -> quarantined + restored from backup
        fs::write(dir.join("usage.json"), malformed_schema).unwrap();
        fs::write(dir.join("usage.json.bak"), valid_ledger).unwrap();
        let rec = load_usage_ledger_inner(&dir).unwrap();
        assert_eq!(rec.status, "recovered_from_backup");
        assert_eq!(rec.raw.as_deref(), Some(valid_ledger));
        assert!(PathBuf::from(rec.quarantined_path.unwrap()).is_file());
        assert_eq!(fs::read_to_string(dir.join("usage.json")).unwrap(), valid_ledger);

        // 2. Malformed schema primary + no valid backup -> quarantined, retry returns missing (no infinite loop)
        fs::remove_file(dir.join("usage.json.bak")).unwrap();
        fs::write(dir.join("usage.json"), r#"{"version":99,"records":[]}"#).unwrap();
        let rec2 = load_usage_ledger_inner(&dir).unwrap();
        assert_eq!(rec2.status, "quarantined_corrupt");
        assert!(rec2.raw.is_none());
        assert!(!dir.join("usage.json").exists());
        assert_eq!(load_usage_ledger_inner(&dir).unwrap().status, "missing");

        // 3. save_usage_ledger_inner rejects malformed schema and preserves valid backup
        assert!(save_usage_ledger_inner(&dir, malformed_schema).is_err());
        save_usage_ledger_inner(&dir, valid_ledger).unwrap();
        assert_eq!(load_usage_ledger_inner(&dir).unwrap().status, "ok");

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn m3b_a_transient_settings_lock_retries_and_verifies_binding() {
        use std::os::windows::fs::OpenOptionsExt;
        use std::sync::Arc;

        let dir = std::env::temp_dir().join(format!(
            "central_hub_m3b_tr_{}_{}",
            std::process::id(),
            TMP_SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&dir).unwrap();
        let settings_path = dir.join("settings.json");
        let payload = r#"{"profiles":[{"id":"p1","kind":"openai-compatible","baseUrl":"https://api.openai.com/v1","secretRef":"profile:p1"}]}"#;
        fs::write(&settings_path, payload).unwrap();

        let target = reqwest::Url::parse("https://api.openai.com/v1/chat/completions").unwrap();
        let lock_path = settings_path.clone();
        let ready = Arc::new(std::sync::Barrier::new(2));
        let ready_clone = Arc::clone(&ready);
        let locker = thread::spawn(move || {
            let _locked = fs::OpenOptions::new()
                .read(true)
                .write(true)
                .share_mode(0)
                .open(&lock_path)
                .unwrap();
            ready_clone.wait();
            thread::sleep(Duration::from_millis(45));
        });
        ready.wait();

        let res = verify_profile_endpoint_binding_in_dir(&dir, Some("p1"), "profile:p1", &target);
        locker.join().unwrap();
        assert!(res.is_ok(), "Expected transient lock retry to succeed, got: {res:?}");

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn m3b_b_permanent_settings_read_failure_surfaces_error() {
        use std::os::windows::fs::OpenOptionsExt;
        use std::time::Instant;

        let dir = std::env::temp_dir().join(format!(
            "central_hub_m3b_perm_{}_{}",
            std::process::id(),
            TMP_SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&dir).unwrap();
        let target = reqwest::Url::parse("https://api.openai.com/v1/chat/completions").unwrap();

        // Missing file -> fails immediately without infinite retry
        let missing_err =
            verify_profile_endpoint_binding_in_dir(&dir, Some("p1"), "profile:p1", &target)
                .unwrap_err();
        assert!(missing_err.contains("settings.json is missing"), "{missing_err}");

        let settings_path = dir.join("settings.json");
        let payload = r#"{"profiles":[{"id":"p1","kind":"openai-compatible","baseUrl":"https://api.openai.com/v1","secretRef":"profile:p1"}]}"#;
        fs::write(&settings_path, payload).unwrap();

        let sustained = fs::OpenOptions::new()
            .read(true)
            .write(true)
            .share_mode(0)
            .open(&settings_path)
            .unwrap();

        let started = Instant::now();
        let err =
            verify_profile_endpoint_binding_in_dir(&dir, Some("p1"), "profile:p1", &target)
                .unwrap_err();
        assert!(
            err.contains("Could not read settings.json to verify endpoint binding."),
            "{err}"
        );
        assert!(started.elapsed() < Duration::from_secs(2));

        drop(sustained);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn m3b_c_valid_settings_binding_behavior_unchanged() {
        let dir = std::env::temp_dir().join(format!(
            "central_hub_m3b_ok_{}_{}",
            std::process::id(),
            TMP_SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&dir).unwrap();
        let payload = r#"{"profiles":[{"id":"p1","kind":"openai-compatible","baseUrl":"https://api.openai.com/v1","secretRef":"profile:p1"}]}"#;
        fs::write(dir.join("settings.json"), payload).unwrap();

        let valid = reqwest::Url::parse("https://api.openai.com/v1/responses").unwrap();
        assert!(verify_profile_endpoint_binding_in_dir(&dir, Some("p1"), "profile:p1", &valid).is_ok());

        let wrong_origin = reqwest::Url::parse("https://evil.example/v1/responses").unwrap();
        assert!(
            verify_profile_endpoint_binding_in_dir(&dir, Some("p1"), "profile:p1", &wrong_origin)
                .is_err()
        );

        let _ = fs::remove_dir_all(&dir);
    }
}
