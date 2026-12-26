use crate::cancel_registry::{
    format_post_dispatch_cancel, format_pre_dispatch_cancel, ActiveRequests,
};
use crate::process_tree::ProcessTreeGuard;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, State};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;
use tokio::sync::watch;

async fn wait_for_cancel(rx: &mut watch::Receiver<bool>) {
    if *rx.borrow() {
        return;
    }
    while rx.changed().await.is_ok() {
        if *rx.borrow() {
            return;
        }
    }
    std::future::pending::<()>().await;
}

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

const ALLOWED_CLI_TOOLS: &[&str] = &["codex", "claude"];
const MAX_CLI_STDERR_BYTES: usize = 256 * 1024;
const STDERR_DRAIN_TIMEOUT: Duration = Duration::from_secs(2);

fn spawn_bounded_stderr_reader(
    mut stderr_pipe: tokio::process::ChildStderr,
) -> tokio::task::JoinHandle<String> {
    tokio::spawn(async move {
        let mut retained = Vec::new();
        let mut truncated = false;
        let mut chunk = [0u8; 4096];
        loop {
            match stderr_pipe.read(&mut chunk).await {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    if retained.len() < MAX_CLI_STDERR_BYTES {
                        let remaining = MAX_CLI_STDERR_BYTES - retained.len();
                        let take = n.min(remaining);
                        retained.extend_from_slice(&chunk[..take]);
                        if take < n {
                            truncated = true;
                        }
                    } else {
                        truncated = true;
                    }
                }
            }
        }
        let mut text = String::from_utf8_lossy(&retained).to_string();
        if truncated {
            text.push_str("\n...[stderr truncated]");
        }
        text
    })
}

async fn collect_stderr_bounded(mut handle: tokio::task::JoinHandle<String>) -> String {
    match tokio::time::timeout(STDERR_DRAIN_TIMEOUT, &mut handle).await {
        Ok(Ok(stderr)) => stderr,
        Ok(Err(_)) => String::new(),
        Err(_) => {
            handle.abort();
            String::new()
        }
    }
}

const STRIPPED_API_ENV_VARS: &[&str] = &[
    "OPENAI_API_KEY",
    "CODEX_API_KEY",
    "ANTHROPIC_API_KEY",
];

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CliCheckResult {
    pub available: bool,
    pub path: String,
    pub version: String,
    pub error: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CliProcessRequest {
    pub tool: String,
    pub args: Vec<String>,
    pub stdin_text: String,
    pub system_prompt_file_content: Option<String>,
    pub system_prompt_env_var: Option<String>,
    pub strip_api_keys: Option<bool>,
    pub timeout_secs: Option<u64>,
}

// Mirrors ClaudeCliAdapter.buildArgs. Values remain opaque argv elements, even
// when their contents look like flags; only flag positions are parsed.
fn validate_claude_process_request(req: &CliProcessRequest) -> Result<(), String> {
    if !req.tool.trim().eq_ignore_ascii_case("claude") {
        return Err("Unsupported tool: cli_run_process only supports Claude.".into());
    }
    if req.system_prompt_file_content.as_ref().is_some_and(|v| !v.is_empty())
        || req.system_prompt_env_var.as_ref().is_some_and(|v| !v.is_empty())
    {
        return Err("Legacy environment override rejected.".into());
    }

    const REQUIRED: &[&str] = &[
        "-p", "--output-format", "--verbose", "--tools",
        "--disable-slash-commands", "--strict-mcp-config",
        "--no-session-persistence", "--system-prompt",
    ];
    let mut seen = std::collections::HashSet::new();
    let mut index = 0;
    while index < req.args.len() {
        let flag = req.args[index].as_str();
        let takes_value = match flag {
            "--output-format" | "--tools" | "--system-prompt" | "--model" | "--json-schema" => true,
            "-p" | "--verbose" | "--disable-slash-commands" | "--strict-mcp-config"
            | "--no-session-persistence" | "--include-partial-messages" => false,
            // Do not echo unknown tokens: a positional argument can be sensitive.
            _ => return Err("Unsupported flag or positional argument in Claude argv.".into()),
        };
        if !seen.insert(flag) {
            return Err(format!("Duplicate flag: {flag}."));
        }
        index += 1;
        if takes_value {
            let value = req.args.get(index)
                .ok_or_else(|| format!("Missing value: {flag}."))?;
            if (flag == "--output-format" && value != "stream-json")
                || (flag == "--tools" && !value.is_empty())
            {
                return Err(format!("Invalid fixed value: {flag}."));
            }
            index += 1;
        }
    }
    for flag in REQUIRED {
        if !seen.contains(flag) {
            return Err(format!("Missing required flag: {flag}."));
        }
    }
    Ok(())
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CliProcessResult {
    pub exit_code: i32,
    pub stderr: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexTurnRequest {
    pub model: Option<String>,
    pub instructions: String,
    pub user_text: String,
    pub output_schema: Option<Value>,
    pub enable_web_search: Option<bool>,
    pub timeout_secs: Option<u64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexUsage {
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub total_tokens: u64,
    pub cached_tokens: Option<u64>,
}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct CodexWebTrace {
    pub observed_search_queries: Vec<String>,
    pub observed_search_urls: Vec<String>,
    pub observed_read_urls: Vec<String>,
}

fn push_unique(vec: &mut Vec<String>, val: &str) {
    let trimmed = val.trim();
    if !trimmed.is_empty() && !vec.iter().any(|x| x == trimmed) {
        vec.push(trimmed.to_string());
    }
}

/// Strictly separate Codex app-server search events from actual page-read events.
/// Only explicit page-read actions ("openPage" / "open_page" / "findInPage" / "find_in_page")
/// populate observed_read_urls; search actions and returned result/source lists populate
/// observed_search_queries / observed_search_urls ONLY.
pub fn collect_codex_web_search_item(item: &Value, trace: &mut CodexWebTrace) {
    let item_type = item.get("type").and_then(|v| v.as_str()).unwrap_or("");
    if item_type != "webSearch" && item_type != "web_search_call" {
        return;
    }

    let action_type = item
        .pointer("/action/type")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_ascii_lowercase();

    let is_explicit_read = matches!(
        action_type.as_str(),
        "open_page" | "openpage" | "find_in_page" | "findinpage"
    );

    if !is_explicit_read {
        if let Some(q) = item
            .get("query")
            .or_else(|| item.pointer("/action/query"))
            .and_then(|v| v.as_str())
        {
            push_unique(&mut trace.observed_search_queries, q);
        }
        if let Some(queries) = item.pointer("/action/queries").and_then(|v| v.as_array()) {
            for qv in queries {
                if let Some(q) = qv.as_str() {
                    push_unique(&mut trace.observed_search_queries, q);
                }
            }
        }
    }

    for list_ptr in ["/action/sources", "/results"] {
        if let Some(sources) = item.pointer(list_ptr).and_then(|v| v.as_array()) {
            for s in sources {
                if let Some(u) = s
                    .get("url")
                    .and_then(|v| v.as_str())
                    .filter(|u| u.starts_with("http"))
                {
                    push_unique(&mut trace.observed_search_urls, u);
                }
            }
        }
    }

    let direct_url = item
        .pointer("/action/url")
        .or_else(|| item.get("url"))
        .and_then(|v| v.as_str())
        .filter(|s| s.starts_with("http"));

    if let Some(url) = direct_url {
        if is_explicit_read {
            push_unique(&mut trace.observed_read_urls, url);
        } else {
            // Never promote search or unclassified URLs to source reads
            push_unique(&mut trace.observed_search_urls, url);
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexTurnResult {
    pub text: String,
    pub usage: Option<CodexUsage>,
    pub web_search_queries: Vec<String>,
    pub observed_search_queries: Vec<String>,
    pub observed_search_urls: Vec<String>,
    pub observed_read_urls: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct CliStreamLineEvent {
    stream_id: String,
    line: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct CliStreamDeltaEvent {
    stream_id: String,
    delta: String,
}

static CLI_TEMP_DIR_SEQ: AtomicU64 = AtomicU64::new(1);

struct TempDirGuard {
    path: PathBuf,
}

impl TempDirGuard {
    fn create(prefix: &str) -> Result<Self, String> {
        let base = std::env::temp_dir();
        fs::create_dir_all(&base)
            .map_err(|e| format!("Could not prepare temporary base directory: {e}"))?;
        let pid = std::process::id();
        for _ in 0..16 {
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            let seq = CLI_TEMP_DIR_SEQ.fetch_add(1, Ordering::Relaxed);
            let dir = base.join(format!("central-hub-{prefix}-{pid}-{nanos}-{seq}"));
            match fs::create_dir(&dir) {
                Ok(()) => return Ok(Self { path: dir }),
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(e) => {
                    return Err(format!(
                        "Could not create an isolated temporary CLI directory: {e}"
                    ))
                }
            }
        }
        Err("Could not allocate a unique temporary CLI directory after retries.".to_string())
    }

    fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

pub fn validate_allowed_tool(tool: &str) -> Result<&'static str, String> {
    let lower = tool.trim().to_ascii_lowercase();
    for &allowed in ALLOWED_CLI_TOOLS {
        if lower == allowed {
            return Ok(allowed);
        }
    }
    Err(format!(
        "CLI '{tool}' is not allowed (supported: codex, claude only)."
    ))
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ResolvedCliLaunch {
    program: PathBuf,
    prefix_args: Vec<String>,
}

#[cfg(target_os = "windows")]
fn resolve_node_exe(shim_dir: &Path, search_dirs: &[PathBuf]) -> Option<PathBuf> {
    let sibling = shim_dir.join("node.exe");
    if sibling.is_file() {
        return Some(sibling);
    }
    for dir in search_dirs {
        let candidate = dir.join("node.exe");
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

#[cfg(target_os = "windows")]
fn is_windows_executable(path: &Path) -> bool {
    use std::io::Read;
    let mut magic = [0u8; 2];
    fs::File::open(path)
        .and_then(|mut file| file.read_exact(&mut magic))
        .is_ok()
        && &magic == b"MZ"
}

#[cfg(target_os = "windows")]
fn resolve_npm_shim_target(
    tool: &str,
    shim_dir: &Path,
    search_dirs: &[PathBuf],
) -> Option<ResolvedCliLaunch> {
    match tool {
        "codex" => {
            #[cfg(target_arch = "aarch64")]
            let (platform_pkg, triple) = ("@openai/codex-win32-arm64", "aarch64-pc-windows-msvc");
            #[cfg(not(target_arch = "aarch64"))]
            let (platform_pkg, triple) = ("@openai/codex-win32-x64", "x86_64-pc-windows-msvc");

            let native_candidates = [
                shim_dir
                    .join("node_modules")
                    .join("@openai")
                    .join("codex")
                    .join("node_modules")
                    .join(platform_pkg)
                    .join("vendor")
                    .join(triple)
                    .join("bin")
                    .join("codex.exe"),
                shim_dir
                    .join("node_modules")
                    .join(platform_pkg)
                    .join("vendor")
                    .join(triple)
                    .join("bin")
                    .join("codex.exe"),
                shim_dir
                    .join("node_modules")
                    .join("@openai")
                    .join("codex")
                    .join("vendor")
                    .join(triple)
                    .join("bin")
                    .join("codex.exe"),
            ];
            for candidate in native_candidates {
                if candidate.is_file() {
                    return Some(ResolvedCliLaunch {
                        program: candidate,
                        prefix_args: Vec::new(),
                    });
                }
            }

            let js_entry = shim_dir
                .join("node_modules")
                .join("@openai")
                .join("codex")
                .join("bin")
                .join("codex.js");
            if js_entry.is_file() {
                if let Some(node) = resolve_node_exe(shim_dir, search_dirs) {
                    return Some(ResolvedCliLaunch {
                        program: node,
                        prefix_args: vec![js_entry.to_string_lossy().to_string()],
                    });
                }
            }
            None
        }
        "claude" => {
            let scope_dir = shim_dir.join("node_modules").join("@anthropic-ai");
            let package_dir = scope_dir.join("claude-code");

            #[cfg(target_arch = "aarch64")]
            let platform_pkg = "claude-code-win32-arm64";
            #[cfg(not(target_arch = "aarch64"))]
            let platform_pkg = "claude-code-win32-x64";

            // The postinstall script copies the native binary over bin/claude.exe. When npm skips
            // install scripts, that file stays a text placeholder and only the platform package
            // holds the real executable.
            let native_candidates = [
                package_dir.join("bin").join("claude.exe"),
                package_dir
                    .join("node_modules")
                    .join("@anthropic-ai")
                    .join(platform_pkg)
                    .join("claude.exe"),
                scope_dir.join(platform_pkg).join("claude.exe"),
            ];
            for candidate in native_candidates {
                if is_windows_executable(&candidate) {
                    return Some(ResolvedCliLaunch {
                        program: candidate,
                        prefix_args: Vec::new(),
                    });
                }
            }

            // Older releases shipped a JavaScript entry point.
            let js_entry = package_dir.join("cli.js");
            if js_entry.is_file() {
                if let Some(node) = resolve_node_exe(shim_dir, search_dirs) {
                    return Some(ResolvedCliLaunch {
                        program: node,
                        prefix_args: vec![js_entry.to_string_lossy().to_string()],
                    });
                }
            }
            None
        }
        _ => None,
    }
}

#[cfg(target_os = "windows")]
fn resolve_cli_launch_in_dirs(
    tool: &str,
    search_dirs: &[PathBuf],
) -> Result<ResolvedCliLaunch, String> {
    let mut saw_unsafe_batch: Option<PathBuf> = None;

    for dir in search_dirs {
        let exe_candidate = dir.join(format!("{tool}.exe"));
        if exe_candidate.is_file() {
            return Ok(ResolvedCliLaunch {
                program: exe_candidate,
                prefix_args: Vec::new(),
            });
        }

        for ext in ["cmd", "bat"] {
            let batch_candidate = dir.join(format!("{tool}.{ext}"));
            if batch_candidate.is_file() {
                if let Some(target) = resolve_npm_shim_target(tool, dir, search_dirs) {
                    return Ok(target);
                }
                if saw_unsafe_batch.is_none() {
                    saw_unsafe_batch = Some(batch_candidate);
                }
            }
        }
    }

    if let Some(batch_path) = saw_unsafe_batch {
        return Err(format!(
            "Refused to launch batch shim '{}' through cmd.exe to prevent command injection; no directly executable binary was found for '{tool}'.",
            batch_path.display()
        ));
    }

    Err(format!("'{tool}' was not found in the system PATH."))
}

#[cfg(not(target_os = "windows"))]
fn resolve_cli_launch_in_dirs(
    tool: &str,
    search_dirs: &[PathBuf],
) -> Result<ResolvedCliLaunch, String> {
    for dir in search_dirs {
        let candidate = dir.join(tool);
        if candidate.is_file() {
            return Ok(ResolvedCliLaunch {
                program: candidate,
                prefix_args: Vec::new(),
            });
        }
    }
    Err(format!("'{tool}' was not found in the system PATH."))
}

fn resolve_cli_launch(tool: &str) -> Result<ResolvedCliLaunch, String> {
    let Some(path_env) = std::env::var_os("PATH") else {
        return Err(format!("'{tool}' was not found in the system PATH."));
    };
    let dirs: Vec<PathBuf> = std::env::split_paths(&path_env).collect();
    resolve_cli_launch_in_dirs(tool, &dirs)
}

#[cfg(target_os = "windows")]
const WINDOWS_SAFE_CMDLINE_UTF16_LIMIT: usize = 30_000;

#[cfg(target_os = "windows")]
fn windows_arg_utf16_len(arg: &std::ffi::OsStr) -> usize {
    let text = arg.to_string_lossy();
    let needs_quotes = text.is_empty() || text.chars().any(|c| matches!(c, ' ' | '\t' | '"'));
    let mut units = if needs_quotes { 2usize } else { 0usize };
    let mut backslashes = 0usize;
    for ch in text.chars() {
        if ch == '\\' {
            backslashes += 1;
        } else if ch == '"' {
            units += backslashes * 2 + 2;
            backslashes = 0;
        } else {
            units += backslashes + ch.len_utf16();
            backslashes = 0;
        }
    }
    units += if needs_quotes { backslashes * 2 } else { backslashes };
    units
}

#[cfg(target_os = "windows")]
fn estimate_windows_cmdline_utf16_len(exe: &Path, args: &[String]) -> usize {
    let mut total = windows_arg_utf16_len(exe.as_os_str());
    for arg in args {
        total += 1 + windows_arg_utf16_len(std::ffi::OsStr::new(arg));
    }
    total
}

#[cfg(target_os = "windows")]
fn validate_windows_cmdline_length(exe: &Path, args: &[String]) -> Result<(), String> {
    let estimated = estimate_windows_cmdline_utf16_len(exe, args);
    if estimated > WINDOWS_SAFE_CMDLINE_UTF16_LIMIT {
        return Err(format!(
            "Refused to launch CLI process: Windows command line length ({estimated} UTF-16 units) exceeds safe limit ({WINDOWS_SAFE_CMDLINE_UTF16_LIMIT})."
        ));
    }
    Ok(())
}

fn build_tokio_command(exe: &Path, args: &[String]) -> Result<Command, String> {
    #[cfg(target_os = "windows")]
    {
        let is_batch = exe
            .extension()
            .and_then(|s| s.to_str())
            .map(|ext| ext.eq_ignore_ascii_case("cmd") || ext.eq_ignore_ascii_case("bat"))
            .unwrap_or(false);
        if is_batch {
            return Err(
                "Refused to launch a batch file (.cmd/.bat) directly through a shell to prevent command injection."
                    .to_string(),
            );
        }
        validate_windows_cmdline_length(exe, args)?;
    }

    let mut cmd = Command::new(exe);
    cmd.args(args);

    #[cfg(target_os = "windows")]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    cmd.env_clear();
    // PATH resolves runtime libraries/tools; SystemRoot is required by the Windows runtime.
    // Windows account/profile discovery preserves subscription login without home env overrides.
    #[cfg(target_os = "windows")]
    let allowed_env = ["PATH", "SystemRoot"];
    #[cfg(not(target_os = "windows"))]
    let allowed_env = ["PATH", "HOME"];
    for name in allowed_env {
        if let Some(value) = std::env::var_os(name).filter(|value| !value.is_empty()) {
            cmd.env(name, value);
        }
    }
    cmd.kill_on_drop(true);
    Ok(cmd)
}

fn build_launch_command(launch: &ResolvedCliLaunch, args: &[String]) -> Result<Command, String> {
    let mut full_args = Vec::with_capacity(launch.prefix_args.len() + args.len());
    full_args.extend(launch.prefix_args.iter().cloned());
    full_args.extend(args.iter().cloned());
    build_tokio_command(&launch.program, &full_args)
}

fn apply_isolated_temp_env(cmd: &mut Command, temp_dir: &Path) {
    cmd.env("TEMP", temp_dir);
    cmd.env("TMP", temp_dir);
}

fn apply_codex_home_env(cmd: &mut Command, explicit_codex_home: Option<&Path>) {
    if let Some(dir) = explicit_codex_home {
        cmd.env("CODEX_HOME", dir);
    }
}

#[tauri::command]
pub async fn check_cli_tool(tool: String) -> Result<CliCheckResult, String> {
    let allowed = validate_allowed_tool(&tool)?;
    let launch = match resolve_cli_launch(allowed) {
        Ok(l) => l,
        Err(msg) => {
            return Ok(CliCheckResult {
                available: false,
                path: String::new(),
                version: String::new(),
                error: Some(msg),
            });
        }
    };

    let temp_dir = TempDirGuard::create(&format!("{allowed}-check"))?;
    let args = vec!["--version".to_string()];
    let mut cmd = build_launch_command(&launch, &args)?;
    apply_isolated_temp_env(&mut cmd, temp_dir.path());
    if allowed == "codex" {
        let codex_cfg = resolve_current_codex_config_source();
        apply_codex_home_env(&mut cmd, codex_cfg.explicit_codex_home.as_deref());
    }
    cmd.stdout(Stdio::piped()).stderr(Stdio::piped());

    let output = tokio::time::timeout(Duration::from_secs(12), cmd.output())
        .await
        .map_err(|_| format!("Version check for '{allowed}' timed out."))?
        .map_err(|e| format!("Could not run '{allowed} --version': {e}"))?;

    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    let first_line = if !stdout.is_empty() {
        stdout.lines().next().unwrap_or("").to_string()
    } else {
        stderr.lines().next().unwrap_or("").to_string()
    };

    Ok(CliCheckResult {
        available: output.status.success(),
        path: launch.program.to_string_lossy().to_string(),
        version: first_line,
        error: if output.status.success() {
            None
        } else {
            Some(if stderr.is_empty() {
                format!("Exit code {}", output.status.code().unwrap_or(-1))
            } else {
                stderr
            })
        },
    })
}

#[tauri::command]
pub async fn cli_run_process(
    app: AppHandle,
    active_requests: State<'_, ActiveRequests>,
    stream_id: String,
    req: CliProcessRequest,
) -> Result<CliProcessResult, String> {
    run_cli_process_with_launch(Some(app), active_requests.inner(), stream_id, req, None).await
}

async fn run_cli_process_with_launch(
    app: Option<AppHandle>,
    active_requests: &ActiveRequests,
    stream_id: String,
    req: CliProcessRequest,
    launch_override: Option<ResolvedCliLaunch>,
) -> Result<CliProcessResult, String> {
    let req_guard = active_requests.register(stream_id.clone());
    let mut cancel_rx = req_guard.receiver();

    if *cancel_rx.borrow() {
        return Err(format_pre_dispatch_cancel(
            "Stopped before launching the CLI process.",
        ));
    }

    validate_claude_process_request(&req)?;
    let allowed = validate_allowed_tool(&req.tool)?;
    let launch = match launch_override {
        Some(l) => l,
        None => resolve_cli_launch(allowed)?,
    };

    let temp_dir = TempDirGuard::create(allowed)?;
    let mut cmd = build_launch_command(&launch, &req.args)?;
    apply_isolated_temp_env(&mut cmd, temp_dir.path());
    cmd.current_dir(temp_dir.path())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    if req.strip_api_keys.unwrap_or(true) {
        for var in STRIPPED_API_ENV_VARS {
            cmd.env_remove(var);
        }
    }

    if *cancel_rx.borrow() {
        return Err(format_pre_dispatch_cancel(
            "Stopped before launching the CLI process.",
        ));
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Could not launch CLI '{allowed}': {e}"))?;
    let mut tree_guard = ProcessTreeGuard::attach(&child);

    if *cancel_rx.borrow() {
        let warn = tree_guard.terminate_tree(&mut child).await;
        return Err(format_post_dispatch_cancel(&format!(
            "Stopped CLI process '{allowed}' immediately after launch; the provider may continue processing.{}",
            warn.map(|w| format!(" Process cleanup warning: {w}")).unwrap_or_default()
        )));
    }

    if let Some(mut stdin) = child.stdin.take() {
        let input_bytes = req.stdin_text.into_bytes();
        tokio::spawn(async move {
            let _ = stdin.write_all(&input_bytes).await;
            let _ = stdin.shutdown().await;
        });
    }

    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "Could not open CLI stdout.".to_string())?;
    let stderr_pipe = child
        .stderr
        .take()
        .ok_or_else(|| "Could not open CLI stderr.".to_string())?;

    let stderr_task = spawn_bounded_stderr_reader(stderr_pipe);

    let timeout = Duration::from_secs(req.timeout_secs.unwrap_or(180).clamp(15, 600));
    let timeout_sleep = tokio::time::sleep(timeout);
    tokio::pin!(timeout_sleep);

    let mut lines = BufReader::new(stdout).lines();
    let read_outcome: Result<(), Result<String, ()>> = loop {
        tokio::select! {
            biased;
            _ = wait_for_cancel(&mut cancel_rx) => {
                break Err(Err(()));
            }
            _ = &mut timeout_sleep => {
                break Err(Ok(format!("CLI '{allowed}' timed out ({}s).", timeout.as_secs())));
            }
            line_res = lines.next_line() => {
                match line_res {
                    Ok(Some(line)) => {
                        if !*cancel_rx.borrow() {
                            if let Some(app) = &app {
                                let _ = app.emit(
                                    "cli-stream-line",
                                    CliStreamLineEvent {
                                        stream_id: stream_id.clone(),
                                        line,
                                    },
                                );
                            }
                        }
                    }
                    Ok(None) => break Ok(()),
                    Err(e) => break Err(Ok(format!("Could not read stdout from CLI '{allowed}': {e}"))),
                }
            }
        }
    };

    match read_outcome {
        Ok(()) => {
            let status_res = tokio::select! {
                biased;
                res = child.wait() => Ok(res),
                _ = wait_for_cancel(&mut cancel_rx) => Err(None),
                _ = &mut timeout_sleep => Err(Some(format!("CLI '{allowed}' timed out ({}s).", timeout.as_secs()))),
            };
            match status_res {
                Ok(Ok(status)) => {
                    let _ = tree_guard.terminate_tree(&mut child).await;
                    let stderr = collect_stderr_bounded(stderr_task).await;
                    Ok(CliProcessResult {
                        exit_code: status.code().unwrap_or(-1),
                        stderr,
                    })
                }
                Ok(Err(e)) => {
                    stderr_task.abort();
                    let _ = tree_guard.terminate_tree(&mut child).await;
                    Err(format!("Could not wait for CLI process '{allowed}': {e}"))
                }
                Err(None) => {
                    stderr_task.abort();
                    let warn = tree_guard.terminate_tree(&mut child).await;
                    Err(format_post_dispatch_cancel(&format!(
                        "Stopped CLI process '{allowed}' by user request; the provider may continue processing.{}",
                        warn.map(|w| format!(" Process cleanup warning: {w}")).unwrap_or_default()
                    )))
                }
                Err(Some(timeout_msg)) => {
                    stderr_task.abort();
                    let _ = tree_guard.terminate_tree(&mut child).await;
                    Err(timeout_msg)
                }
            }
        }
        Err(Err(())) => {
            stderr_task.abort();
            let warn = tree_guard.terminate_tree(&mut child).await;
            Err(format_post_dispatch_cancel(&format!(
                "Stopped CLI process '{allowed}' by user request; the provider may continue processing.{}",
                warn.map(|w| format!(" Process cleanup warning: {w}")).unwrap_or_default()
            )))
        }
        Err(Ok(err_msg)) => {
            stderr_task.abort();
            let _ = tree_guard.terminate_tree(&mut child).await;
            Err(err_msg)
        }
    }
}

async fn write_jsonrpc<W: AsyncWriteExt + Unpin>(stdin: &mut W, msg: &Value) -> Result<(), String> {
    let mut line = serde_json::to_string(msg).map_err(|e| format!("Could not encode JSON-RPC: {e}"))?;
    line.push('\n');
    stdin
        .write_all(line.as_bytes())
        .await
        .map_err(|e| format!("Could not send JSON-RPC to codex app-server: {e}"))?;
    stdin
        .flush()
        .await
        .map_err(|e| format!("Could not flush codex app-server stdin: {e}"))?;
    Ok(())
}

async fn read_jsonrpc_message<R: AsyncBufReadExt + Unpin>(
    lines: &mut tokio::io::Lines<R>,
) -> Result<Value, String> {
    while let Some(line) = lines
        .next_line()
        .await
        .map_err(|e| format!("Could not read the codex app-server response: {e}"))?
    {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Ok(val) = serde_json::from_str::<Value>(trimmed) {
            return Ok(val);
        }
    }
    Err("codex app-server closed the connection before completing the turn.".to_string())
}

async fn wait_jsonrpc_response<R: AsyncBufReadExt + Unpin>(
    lines: &mut tokio::io::Lines<R>,
    expected_id: u64,
) -> Result<Value, String> {
    loop {
        let msg = read_jsonrpc_message(lines).await?;
        if msg.get("id").and_then(|v| v.as_u64()) == Some(expected_id) {
            if let Some(err) = msg.get("error") {
                return Err(format!("codex app-server reported an error: {err}"));
            }
            return Ok(msg.get("result").cloned().unwrap_or(Value::Null));
        }
    }
}

fn parse_codex_usage(val: &Value) -> Option<CodexUsage> {
    let obj = val.as_object()?;
    let input = obj
        .get("inputTokens")
        .or_else(|| obj.get("input_tokens"))
        .and_then(|v| v.as_u64())?;
    let output = obj
        .get("outputTokens")
        .or_else(|| obj.get("output_tokens"))
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    let total = obj
        .get("totalTokens")
        .or_else(|| obj.get("total_tokens"))
        .and_then(|v| v.as_u64())
        .unwrap_or(input + output);
    let cached = obj
        .get("cachedInputTokens")
        .or_else(|| obj.get("cached_input_tokens"))
        .and_then(|v| v.as_u64())
        .filter(|&c| c > 0);
    Some(CodexUsage {
        input_tokens: input,
        output_tokens: output,
        total_tokens: total,
        cached_tokens: cached,
    })
}

fn parse_toml_key_segment(input: &str) -> Option<(String, &str)> {
    let s = input.trim_start_matches([' ', '\t']);
    if let Some(rest) = s.strip_prefix('"') {
        let mut out = String::new();
        let mut chars = rest.char_indices();
        while let Some((idx, ch)) = chars.next() {
            match ch {
                '"' => return Some((out, &rest[idx + 1..])),
                '\\' => {
                    let (_, esc) = chars.next()?;
                    match esc {
                        '"' => out.push('"'),
                        '\\' => out.push('\\'),
                        _ => return None,
                    }
                }
                c if c.is_control() => return None,
                c => out.push(c),
            }
        }
        None
    } else if let Some(rest) = s.strip_prefix('\'') {
        for (idx, ch) in rest.char_indices() {
            if ch == '\'' {
                return Some((rest[..idx].to_string(), &rest[idx + 1..]));
            }
            if ch.is_control() {
                return None;
            }
        }
        None
    } else {
        let end = s
            .char_indices()
            .find(|&(_, c)| !(c.is_ascii_alphanumeric() || matches!(c, '_' | '-')))
            .map(|(i, _)| i)
            .unwrap_or(s.len());
        if end == 0 {
            None
        } else {
            Some((s[..end].to_string(), &s[end..]))
        }
    }
}

fn parse_toml_table_header_keys(raw_line: &str) -> Option<Vec<String>> {
    let trimmed = raw_line.trim_start_matches([' ', '\t']);
    if trimmed.starts_with("[[") {
        return None;
    }
    let mut rest = trimmed.strip_prefix('[')?;
    let mut keys = Vec::new();
    loop {
        let (key, after_key) = parse_toml_key_segment(rest)?;
        keys.push(key);
        let after_ws = after_key.trim_start_matches([' ', '\t']);
        if let Some(after_dot) = after_ws.strip_prefix('.') {
            rest = after_dot;
            continue;
        }
        let trailing = after_ws.strip_prefix(']')?.trim_start_matches([' ', '\t']);
        if trailing.is_empty() || trailing.starts_with('#') {
            return Some(keys);
        }
        return None;
    }
}

fn extract_codex_mcp_server_names(toml_text: &str) -> Vec<String> {
    let text = toml_text.strip_prefix('\u{FEFF}').unwrap_or(toml_text);
    let mut names = Vec::new();
    for raw in text.lines() {
        let Some(keys) = parse_toml_table_header_keys(raw) else {
            continue;
        };
        if keys.len() >= 2 && keys[0] == "mcp_servers" {
            let server_name = &keys[1];
            if !server_name.is_empty()
                && !server_name.chars().any(char::is_control)
                && !names.iter().any(|n| n == server_name)
            {
                names.push(server_name.clone());
            }
        }
    }
    names
}

fn format_codex_mcp_disable_override(name: &str) -> String {
    if !name.is_empty()
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-'))
    {
        format!("mcp_servers.{name}.enabled=false")
    } else {
        let escaped = name.replace('\\', "\\\\").replace('"', "\\\"");
        format!("mcp_servers.\"{escaped}\".enabled=false")
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct CodexConfigSource {
    explicit_codex_home: Option<PathBuf>,
    config_dir: Option<PathBuf>,
}

fn non_empty_path(val: Option<std::ffi::OsString>) -> Option<PathBuf> {
    val.and_then(|v| {
        if v.to_string_lossy().trim().is_empty() {
            None
        } else {
            Some(PathBuf::from(v))
        }
    })
}

fn resolve_codex_config_source(
    codex_home_env: Option<std::ffi::OsString>,
    user_home_env: Option<std::ffi::OsString>,
) -> CodexConfigSource {
    let explicit_codex_home = non_empty_path(codex_home_env);
    let config_dir = explicit_codex_home
        .clone()
        .or_else(|| non_empty_path(user_home_env).map(|h| h.join(".codex")));
    CodexConfigSource {
        explicit_codex_home,
        config_dir,
    }
}

fn resolve_current_codex_config_source() -> CodexConfigSource {
    resolve_codex_config_source(
        std::env::var_os("CODEX_HOME"),
        std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")),
    )
}

fn discover_codex_mcp_servers_in_dir(config_dir: Option<&Path>) -> Vec<String> {
    let Some(home) = config_dir else {
        return Vec::new();
    };
    let cfg_path = home.join("config.toml");
    let Ok(text) = fs::read_to_string(cfg_path) else {
        return Vec::new();
    };
    extract_codex_mcp_server_names(&text)
}

fn build_codex_turn_command_with_config(
    launch: &ResolvedCliLaunch,
    enable_ws: bool,
    temp_dir: &Path,
    codex_cfg: &CodexConfigSource,
) -> Result<(Vec<String>, Command), String> {
    let web_search_mode = if enable_ws {
        "web_search=\"live\"".to_string()
    } else {
        "web_search=\"disabled\"".to_string()
    };

    let mut args = vec![
        "app-server".to_string(),
        "--stdio".to_string(),
        "-c".to_string(),
        "analytics.enabled=false".to_string(),
        "-c".to_string(),
        web_search_mode,
        "-c".to_string(),
        "project_doc_max_bytes=0".to_string(),
        "-c".to_string(),
        "memories.use_memories=false".to_string(),
        "-c".to_string(),
        "memories.generate_memories=false".to_string(),
        "--enable".to_string(),
        "skip_host_skill_discovery".to_string(),
    ];

    for feature in [
        "plugins",
        "memories",
        "apps",
        "browser_use",
        "browser_use_external",
        "browser_use_full_cdp_access",
        "in_app_browser",
        "computer_use",
        "multi_agent",
        "shell_tool",
        "unified_exec",
        "sleep_tool",
        "image_generation",
        "view_image",
        "hooks",
        "skill_search",
        "tool_suggest",
        "worktrees",
    ] {
        args.push("--disable".to_string());
        args.push(feature.to_string());
    }

    // Keep code_mode_host enabled only when Codex live web_search is requested for AIS;
    // Codex CLI requires code_mode_host to execute its built-in web search tool.
    if !enable_ws {
        args.push("--disable".to_string());
        args.push("code_mode_host".to_string());
    }

    for mcp_name in discover_codex_mcp_servers_in_dir(codex_cfg.config_dir.as_deref()) {
        args.push("-c".to_string());
        args.push(format_codex_mcp_disable_override(&mcp_name));
    }

    let mut cmd = build_launch_command(launch, &args)?;
    apply_isolated_temp_env(&mut cmd, temp_dir);
    apply_codex_home_env(&mut cmd, codex_cfg.explicit_codex_home.as_deref());
    cmd.current_dir(temp_dir)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    for var in STRIPPED_API_ENV_VARS {
        cmd.env_remove(var);
    }

    Ok((args, cmd))
}

#[tauri::command]
pub async fn cli_codex_turn(
    app: AppHandle,
    active_requests: State<'_, ActiveRequests>,
    stream_id: String,
    req: CodexTurnRequest,
) -> Result<CodexTurnResult, String> {
    run_codex_turn(Some(app), active_requests.inner(), stream_id, req).await
}

async fn run_codex_turn(
    app: Option<AppHandle>,
    active_requests: &ActiveRequests,
    stream_id: String,
    req: CodexTurnRequest,
) -> Result<CodexTurnResult, String> {
    let req_guard = active_requests.register(stream_id.clone());
    let mut cancel_rx = req_guard.receiver();

    if *cancel_rx.borrow() {
        return Err(format_pre_dispatch_cancel(
            "Stopped before launching Codex CLI.",
        ));
    }

    let launch = resolve_cli_launch("codex")?;
    let temp_dir = TempDirGuard::create("codex")?;
    let enable_ws = req.enable_web_search.unwrap_or(false);
    let codex_cfg = resolve_current_codex_config_source();
    let (_args, mut cmd) =
        build_codex_turn_command_with_config(&launch, enable_ws, temp_dir.path(), &codex_cfg)?;

    if *cancel_rx.borrow() {
        return Err(format_pre_dispatch_cancel(
            "Stopped before launching Codex CLI.",
        ));
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Could not launch codex app-server: {e}"))?;
    let mut tree_guard = ProcessTreeGuard::attach(&child);

    if *cancel_rx.borrow() {
        let warn = tree_guard.terminate_tree(&mut child).await;
        return Err(format_post_dispatch_cancel(&format!(
            "Stopped the Codex CLI process immediately after launch.{}",
            warn.map(|w| format!(" Process cleanup warning: {w}")).unwrap_or_default()
        )));
    }

    let mut stdin = child
        .stdin
        .take()
        .ok_or_else(|| "Could not open codex app-server stdin.".to_string())?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "Could not open codex app-server stdout.".to_string())?;
    let stderr_pipe = child
        .stderr
        .take()
        .ok_or_else(|| "Could not open codex app-server stderr.".to_string())?;

    let stderr_task = spawn_bounded_stderr_reader(stderr_pipe);

    let timeout = Duration::from_secs(req.timeout_secs.unwrap_or(180).clamp(15, 600));
    let work_dir_str = temp_dir.path().to_string_lossy().to_string();
    let cancel_check = req_guard.receiver();

    let run_fut = async move {
        let mut lines = BufReader::new(stdout).lines();

        write_jsonrpc(
            &mut stdin,
            &json!({
                "id": 1,
                "method": "initialize",
                "params": {
                    "clientInfo": {
                        "name": "central-hub-app",
                        "version": "0.1.0"
                    },
                    "capabilities": { "experimentalApi": true }
                }
            }),
        )
        .await?;
        wait_jsonrpc_response(&mut lines, 1).await?;

        write_jsonrpc(&mut stdin, &json!({ "method": "initialized", "params": {} })).await?;

        let mut thread_params = json!({
            "cwd": work_dir_str,
            "sandbox": "read-only",
            "approvalPolicy": "never",
            "ephemeral": true,
            "baseInstructions": req.instructions,
            "dynamicTools": [],
            "environments": [],
            "runtimeWorkspaceRoots": [],
            "allowProviderModelFallback": false
        });
        if let Some(model) = req.model.as_deref().map(str::trim).filter(|m| !m.is_empty()) {
            thread_params["model"] = Value::String(model.to_string());
        }

        write_jsonrpc(
            &mut stdin,
            &json!({ "id": 2, "method": "thread/start", "params": thread_params }),
        )
        .await?;
        let thread_result = wait_jsonrpc_response(&mut lines, 2).await?;
        let thread_id = thread_result
            .pointer("/thread/id")
            .and_then(|v| v.as_str())
            .ok_or_else(|| "codex app-server did not return thread.id.".to_string())?
            .to_string();

        let mut turn_params = json!({
            "threadId": thread_id,
            "input": [{ "type": "text", "text": req.user_text }]
        });
        if let Some(schema) = req.output_schema {
            turn_params["outputSchema"] = schema;
        }

        write_jsonrpc(
            &mut stdin,
            &json!({ "id": 3, "method": "turn/start", "params": turn_params }),
        )
        .await?;
        wait_jsonrpc_response(&mut lines, 3).await?;

        let mut final_parts: Vec<String> = Vec::new();
        let mut streamed_text = String::new();
        let mut usage: Option<CodexUsage> = None;
        let mut web_trace = CodexWebTrace::default();

        loop {
            let msg = read_jsonrpc_message(&mut lines).await?;
            let method = msg.get("method").and_then(|v| v.as_str()).unwrap_or("");
            let params = msg.get("params").unwrap_or(&Value::Null);

            match method {
                "agentMessage/delta" | "item/agentMessage/delta" => {
                    if let Some(delta) = params
                        .get("delta")
                        .and_then(|v| v.as_str())
                        .filter(|s| !s.is_empty())
                    {
                        streamed_text.push_str(delta);
                        if !*cancel_check.borrow() {
                            if let Some(app) = &app {
                                let _ = app.emit(
                                    "cli-stream-delta",
                                    CliStreamDeltaEvent {
                                        stream_id: stream_id.clone(),
                                        delta: delta.to_string(),
                                    },
                                );
                            }
                        }
                    }
                }
                "item/completed" => {
                    if let Some(item) = params.get("item") {
                        let item_type = item.get("type").and_then(|v| v.as_str()).unwrap_or("");
                        if item_type == "agentMessage" {
                            if let Some(text) = item
                                .get("text")
                                .and_then(|v| v.as_str())
                                .filter(|s| !s.trim().is_empty())
                            {
                                final_parts.push(text.to_string());
                            }
                        } else if item_type == "webSearch" || item_type == "web_search_call" {
                            collect_codex_web_search_item(item, &mut web_trace);
                        }
                    }
                }
                "thread/tokenUsage/updated" => {
                    if let Some(u) = params
                        .pointer("/tokenUsage/last")
                        .or_else(|| params.pointer("/tokenUsage/total"))
                        .and_then(parse_codex_usage)
                    {
                        usage = Some(u);
                    }
                }
                "turn/completed" => {
                    if params.get("threadId").and_then(|v| v.as_str()) == Some(thread_id.as_str()) {
                        let status = params
                            .pointer("/turn/status")
                            .and_then(|v| v.as_str())
                            .unwrap_or("completed");
                        if status != "completed" {
                            let err_detail = params
                                .pointer("/turn/error/message")
                                .and_then(|v| v.as_str())
                                .unwrap_or("");
                            return Err(format!(
                                "Codex CLI ended with status '{status}'{}",
                                if err_detail.is_empty() {
                                    String::new()
                                } else {
                                    format!(": {err_detail}")
                                }
                            ));
                        }
                        break;
                    }
                }
                _ => {}
            }
        }

        let final_text = if !final_parts.is_empty() {
            final_parts.join("\n").trim().to_string()
        } else {
            streamed_text.trim().to_string()
        };

        Ok::<(String, Option<CodexUsage>, CodexWebTrace), String>((final_text, usage, web_trace))
    };

    let outcome = tokio::select! {
        // Deterministic terminal race: if trusted `turn/completed` finishes right as cancel arrives,
        // `run_fut` completes first and wins; otherwise cancellation terminates the owned tree.
        res = run_fut => Some(Ok(res)),
        _ = wait_for_cancel(&mut cancel_rx) => None,
        _ = tokio::time::sleep(timeout) => Some(Err(format!("Codex CLI timed out ({}s).", timeout.as_secs()))),
    };

    match outcome {
        Some(Ok(Ok((final_text, usage, web_trace)))) => {
            let _ = tree_guard.terminate_tree(&mut child).await;
            if final_text.is_empty() {
                let stderr = collect_stderr_bounded(stderr_task).await;
                return Err(format!(
                    "Codex CLI returned no assistant content.{}",
                    if stderr.trim().is_empty() {
                        String::new()
                    } else {
                        format!(" Stderr details: {}", stderr.trim())
                    }
                ));
            }
            stderr_task.abort();
            Ok(CodexTurnResult {
                text: final_text,
                usage,
                web_search_queries: web_trace.observed_search_queries.clone(),
                observed_search_queries: web_trace.observed_search_queries,
                observed_search_urls: web_trace.observed_search_urls,
                observed_read_urls: web_trace.observed_read_urls,
            })
        }
        Some(Ok(Err(err))) => {
            stderr_task.abort();
            let _ = tree_guard.terminate_tree(&mut child).await;
            Err(err)
        }
        Some(Err(timeout_err)) => {
            stderr_task.abort();
            let _ = tree_guard.terminate_tree(&mut child).await;
            Err(timeout_err)
        }
        None => {
            stderr_task.abort();
            let warn = tree_guard.terminate_tree(&mut child).await;
            Err(format_post_dispatch_cancel(&format!(
                "Stopped the Codex CLI process by user request; the provider may continue processing.{}",
                warn.map(|w| format!(" Process cleanup warning: {w}")).unwrap_or_default()
            )))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn claude_request() -> CliProcessRequest {
        CliProcessRequest {
            tool: "claude".into(),
            args: ["-p", "--output-format", "stream-json", "--verbose", "--tools", "",
                "--disable-slash-commands", "--strict-mcp-config", "--no-session-persistence",
                "--system-prompt", "fixture instructions"].into_iter().map(String::from).collect(),
            stdin_text: "fixture history".into(),
            system_prompt_file_content: None,
            system_prompt_env_var: None,
            strip_api_keys: Some(true),
            timeout_secs: Some(240),
        }
    }

    #[test]
    fn claude_contract_accepts_production_variants_and_opaque_values() {
        let optional = [
            vec!["--model", "model-name"],
            vec!["--json-schema", r#"{"description":"--tools \"quoted\"\n"}"#],
            vec!["--include-partial-messages"],
        ];
        for mask in 0..8 {
            for prompt in ["fixture instructions", "--tools", "--model 'quote' \"double\"\nnext line & | $()"] {
                let mut req = claude_request();
                *req.args.last_mut().unwrap() = prompt.into();
                for (bit, variant) in optional.iter().enumerate() {
                    if mask & (1 << bit) != 0 {
                        req.args.extend(variant.iter().map(|s| s.to_string()));
                    }
                }
                let original = req.args.clone();
                validate_claude_process_request(&req).unwrap();
                assert_eq!(req.args, original);
            }
        }
        // Grammar is independent of flag ordering.
        let mut req = claude_request();
        req.args.rotate_left(3);
        req.system_prompt_file_content = Some(String::new());
        req.system_prompt_env_var = Some(String::new());
        validate_claude_process_request(&req).unwrap();
    }

    #[test]
    fn claude_contract_rejects_missing_required_flags_and_fixed_value_overrides() {
        for (flag, arity) in [("-p", 0), ("--output-format", 1), ("--verbose", 0),
            ("--tools", 1), ("--disable-slash-commands", 0), ("--strict-mcp-config", 0),
            ("--no-session-persistence", 0), ("--system-prompt", 1)] {
            let mut req = claude_request();
            let index = req.args.iter().position(|s| s == flag).unwrap();
            req.args.drain(index..=index + arity);
            assert!(validate_claude_process_request(&req).unwrap_err().contains("Missing required flag"), "{flag}");
        }
        for flag in ["--output-format", "--tools"] {
            let mut req = claude_request();
            let index = req.args.iter().position(|s| s == flag).unwrap();
            req.args[index + 1] = "override".into();
            assert!(validate_claude_process_request(&req).unwrap_err().contains("Invalid fixed value"));
        }
    }

    #[test]
    fn claude_contract_rejects_duplicates_unknown_modes_positionals_and_missing_values() {
        for variant in [vec!["-p"], vec!["--output-format", "stream-json"], vec!["--verbose"],
            vec!["--tools", ""], vec!["--disable-slash-commands"], vec!["--strict-mcp-config"],
            vec!["--no-session-persistence"], vec!["--system-prompt", "other"],
            vec!["--model", "model"], vec!["--json-schema", "{}"], vec!["--include-partial-messages"]] {
            let mut req = claude_request();
            req.args.extend(variant.iter().map(|s| s.to_string()));
            if matches!(variant[0], "--model" | "--json-schema" | "--include-partial-messages") {
                req.args.extend(variant.iter().map(|s| s.to_string()));
            }
            assert!(validate_claude_process_request(&req).unwrap_err().contains("Duplicate flag"));
        }
        for token in ["--unknown", "--resume", "--interactive", "--permission-mode", "private positional content"] {
            let mut req = claude_request();
            req.args.push(token.into());
            let err = validate_claude_process_request(&req).unwrap_err();
            assert!(err.contains("Unsupported flag or positional argument"));
            assert!(!err.contains(token));
        }
        for flag in ["--model", "--json-schema", "--system-prompt", "--tools", "--output-format"] {
            let mut req = claude_request();
            if let Some(index) = req.args.iter().position(|s| s == flag) {
                req.args.drain(index..=index + 1);
            }
            req.args.push(flag.into());
            assert!(validate_claude_process_request(&req).unwrap_err().contains("Missing value"));
        }
    }

    #[test]
    fn claude_contract_rejects_generic_codex_and_legacy_environment_overrides() {
        let mut req = claude_request();
        req.tool = "codex".into();
        assert!(validate_claude_process_request(&req).unwrap_err().contains("Unsupported tool"));
        for field in ["systemPromptFileContent", "systemPromptEnvVar"] {
            let mut payload = serde_json::json!({"tool":"claude", "args":claude_request().args, "stdinText":"history"});
            payload[field] = json!("sensitive value");
            let req: CliProcessRequest = serde_json::from_value(payload).unwrap();
            assert_eq!(validate_claude_process_request(&req).unwrap_err(), "Legacy environment override rejected.");
        }
    }

    #[test]
    fn missing_cli_executables_remain_errors_for_both_tools() {
        let temp = TempDirGuard::create("missing-cli").unwrap();
        for tool in ["claude", "codex"] {
            assert_eq!(resolve_cli_launch_in_dirs(tool, &[temp.path().to_path_buf()])
                .unwrap_err(), format!("'{tool}' was not found in the system PATH."));
        }
    }

    #[cfg(target_os = "windows")]
    #[tokio::test]
    async fn validated_claude_argv_reaches_launcher_unchanged_in_temp_cwd() {
        let temp = TempDirGuard::create("claude-contract-launch").unwrap();
        let script = temp.path().join("fixture.js");
        fs::write(&script, "process.stdout.write(JSON.stringify({args:process.argv.slice(2),cwd:process.cwd()}));").unwrap();
        let dirs: Vec<PathBuf> = std::env::split_paths(&std::env::var_os("PATH").unwrap()).collect();
        let launch = ResolvedCliLaunch {
            program: resolve_node_exe(temp.path(), &dirs).unwrap(),
            prefix_args: vec![script.to_string_lossy().into_owned()],
        };
        let mut req = claude_request();
        *req.args.last_mut().unwrap() = "--tools \"quote\"\nnext & | $()".into();
        req.args.extend(["--json-schema".into(), r#"{"description":"--tools \"quote\""}"#.into()]);
        validate_claude_process_request(&req).unwrap();
        let output = build_launch_command(&launch, &req.args).unwrap()
            .current_dir(temp.path()).output().await.unwrap();
        assert!(output.status.success());
        let observed: Value = serde_json::from_slice(&output.stdout).unwrap();
        assert_eq!(observed["args"], json!(req.args));
        assert_eq!(PathBuf::from(observed["cwd"].as_str().unwrap()), temp.path());
    }

    #[cfg(target_os = "windows")]
    #[tokio::test]
    async fn isolated_builder_blocks_parent_sentinel_and_has_no_console() {
        let sentinel = "CENTRAL_HUB_TEST_SECRET_SENTINEL";
        let previous = std::env::var_os(sentinel);
        std::env::set_var(sentinel, "fixture-must-not-reach-child");
        let script = r#"
if (Test-Path Env:CENTRAL_HUB_TEST_SECRET_SENTINEL) { exit 11 }
foreach ($name in @('PATH', 'SystemRoot')) {
  if (-not [Environment]::GetEnvironmentVariable($name)) { exit 12 }
}
Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class ConsoleProbe { [DllImport("kernel32.dll")] public static extern IntPtr GetConsoleWindow(); }'
if ([ConsoleProbe]::GetConsoleWindow() -ne [IntPtr]::Zero) { exit 13 }
Write-Output 'isolated-no-console'
"#;
        let args = vec!["-NoProfile".into(), "-NonInteractive".into(), "-Command".into(), script.into()];
        let mut command = build_tokio_command(Path::new("powershell.exe"), &args).unwrap();
        // Keep the parent sentinel present through spawn; restoring it earlier would
        // let a builder with full inheritance pass this test accidentally.
        let output = command.output().await;
        if let Some(value) = previous { std::env::set_var(sentinel, value); }
        else { std::env::remove_var(sentinel); }
        let output = output.unwrap();
        assert!(output.status.success(), "isolated environment/console fixture failed: {:?}", output.status.code());
        assert!(String::from_utf8_lossy(&output.stdout).contains("isolated-no-console"));
    }

    #[cfg(target_os = "windows")]
    #[tokio::test]
    async fn rejects_unresolved_batch_shim_without_shell_side_effect() {
        let temp = TempDirGuard::create("reject-batch").unwrap();
        let sentinel = temp.path().join("sentinel.txt");
        let shim = temp.path().join("claude.cmd");
        fs::write(&shim, "@echo off\r\necho unsafe-ran\r\n").unwrap();

        let malicious_args = vec![
            format!("safe & echo PWNED > \"{}\"", sentinel.display()),
            "| calc".to_string(),
        ];
        let direct_res = build_tokio_command(&shim, &malicious_args);
        assert!(direct_res.is_err(), "direct .cmd/.bat execution must be rejected");

        let resolve_res = resolve_cli_launch_in_dirs("claude", &[temp.path().to_path_buf()]);
        assert!(
            resolve_res.is_err(),
            "unknown .cmd shim without direct binary target must be rejected"
        );
        assert!(
            !sentinel.exists(),
            "sentinel file must never be created when batch execution is refused"
        );
    }

    #[cfg(target_os = "windows")]
    #[tokio::test]
    async fn windows_metacharacter_args_preserved_as_data_without_shell_side_effect() {
        let temp = TempDirGuard::create("cli-metachar").unwrap();
        let sentinel = temp.path().join("sentinel.txt");
        let sentinel_str = sentinel.to_string_lossy().to_string();

        // Simulate both codex.cmd and claude.cmd npm shims with JS entrypoints; no cmd.exe must run.
        let codex_shim = temp.path().join("codex.cmd");
        let codex_js = temp
            .path()
            .join("node_modules")
            .join("@openai")
            .join("codex")
            .join("bin")
            .join("codex.js");
        fs::create_dir_all(codex_js.parent().unwrap()).unwrap();
        fs::write(&codex_shim, "@echo off\r\necho SHOULD_NOT_RUN\r\n").unwrap();

        let claude_shim = temp.path().join("claude.cmd");
        let claude_js = temp
            .path()
            .join("node_modules")
            .join("@anthropic-ai")
            .join("claude-code")
            .join("cli.js");
        fs::create_dir_all(claude_js.parent().unwrap()).unwrap();
        fs::write(&claude_shim, "@echo off\r\necho SHOULD_NOT_RUN\r\n").unwrap();

        let dump_script = "process.stdout.write(JSON.stringify(process.argv.slice(2)));";
        fs::write(&codex_js, dump_script).unwrap();
        fs::write(&claude_js, dump_script).unwrap();

        let mut search_dirs = vec![temp.path().to_path_buf()];
        if let Some(path_env) = std::env::var_os("PATH") {
            search_dirs.extend(std::env::split_paths(&path_env));
        }

        let codex_launch = resolve_cli_launch_in_dirs("codex", &search_dirs)
            .expect("codex npm shim should resolve directly to node + codex.js");
        let claude_launch = resolve_cli_launch_in_dirs("claude", &search_dirs)
            .expect("claude npm shim should resolve directly to node + cli.js");

        assert_ne!(
            codex_launch.program.extension().and_then(|e| e.to_str()),
            Some("cmd")
        );
        assert_ne!(
            claude_launch.program.extension().and_then(|e| e.to_str()),
            Some("cmd")
        );

        let hostile_args = vec![
            "--system-prompt".to_string(),
            format!(
                "line1 & echo PWNED > \"{sentinel_str}\" | more < nul ^ %COMSPEC% !PATH! (group) \"quoted\"\nline2"
            ),
            "--json-schema".to_string(),
            format!("{{\"cmd\":\"a & echo x > {sentinel_str} | b ^ c\"}}"),
        ];

        let env_sentinel = "CENTRAL_HUB_TEST_SECRET_SENTINEL";
        let prev = std::env::var_os(env_sentinel);
        std::env::set_var(env_sentinel, "must-not-leak");

        let codex_out = build_launch_command(&codex_launch, &hostile_args)
            .unwrap()
            .current_dir(temp.path())
            .output()
            .await
            .unwrap();
        let claude_out = build_launch_command(&claude_launch, &hostile_args)
            .unwrap()
            .current_dir(temp.path())
            .output()
            .await
            .unwrap();

        if let Some(v) = prev {
            std::env::set_var(env_sentinel, v);
        } else {
            std::env::remove_var(env_sentinel);
        }

        assert!(codex_out.status.success(), "codex non-shell launch failed");
        assert!(claude_out.status.success(), "claude non-shell launch failed");
        assert!(!sentinel.exists(), "sentinel.txt must NOT be created by shell metacharacters");

        let codex_argv: Vec<String> = serde_json::from_slice(&codex_out.stdout).unwrap();
        let claude_argv: Vec<String> = serde_json::from_slice(&claude_out.stdout).unwrap();
        assert_eq!(codex_argv, hostile_args);
        assert_eq!(claude_argv, hostile_args);
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn resolves_codex_native_exe_behind_npm_shim_layout() {
        let temp = TempDirGuard::create("codex-native-shim").unwrap();
        let shim = temp.path().join("codex.cmd");
        fs::write(&shim, "@echo off\r\n").unwrap();

        #[cfg(target_arch = "aarch64")]
        let (pkg, triple) = ("@openai/codex-win32-arm64", "aarch64-pc-windows-msvc");
        #[cfg(not(target_arch = "aarch64"))]
        let (pkg, triple) = ("@openai/codex-win32-x64", "x86_64-pc-windows-msvc");

        let native_exe = temp
            .path()
            .join("node_modules")
            .join("@openai")
            .join("codex")
            .join("node_modules")
            .join(pkg)
            .join("vendor")
            .join(triple)
            .join("bin")
            .join("codex.exe");
        fs::create_dir_all(native_exe.parent().unwrap()).unwrap();
        fs::write(&native_exe, b"MZ").unwrap();

        let launch = resolve_cli_launch_in_dirs("codex", &[temp.path().to_path_buf()]).unwrap();
        assert_eq!(launch.program, native_exe);
        assert!(launch.prefix_args.is_empty());
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn resolves_claude_native_exe_behind_npm_shim_layout() {
        #[cfg(target_arch = "aarch64")]
        let platform_pkg = "claude-code-win32-arm64";
        #[cfg(not(target_arch = "aarch64"))]
        let platform_pkg = "claude-code-win32-x64";

        let temp = TempDirGuard::create("claude-native-shim").unwrap();
        let dirs = [temp.path().to_path_buf()];
        fs::write(temp.path().join("claude.cmd"), "@echo off\r\n").unwrap();
        let scope = temp.path().join("node_modules").join("@anthropic-ai");
        let package = scope.join("claude-code");
        let write_exe = |path: &Path, content: &[u8]| {
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, content).unwrap();
        };

        // Install scripts skipped: bin/claude.exe is only a text placeholder.
        let bin_exe = package.join("bin").join("claude.exe");
        write_exe(&bin_exe, b"echo \"Error: claude native binary not installed.\" >&2\n");
        assert!(resolve_cli_launch_in_dirs("claude", &dirs).is_err());

        let sibling_exe = scope.join(platform_pkg).join("claude.exe");
        write_exe(&sibling_exe, b"MZ");
        let launch = resolve_cli_launch_in_dirs("claude", &dirs).unwrap();
        assert_eq!(launch.program, sibling_exe);

        let nested_exe = package
            .join("node_modules")
            .join("@anthropic-ai")
            .join(platform_pkg)
            .join("claude.exe");
        write_exe(&nested_exe, b"MZ");
        let launch = resolve_cli_launch_in_dirs("claude", &dirs).unwrap();
        assert_eq!(launch.program, nested_exe);

        // Normal install: postinstall replaced the placeholder with the real binary.
        write_exe(&bin_exe, b"MZ");
        let launch = resolve_cli_launch_in_dirs("claude", &dirs).unwrap();
        assert_eq!(launch.program, bin_exe);
        assert!(launch.prefix_args.is_empty());
    }

    #[cfg(target_os = "windows")]
    #[tokio::test]
    async fn claude_fixture_stream_timeout_and_stop_cleanup() {
        let temp = TempDirGuard::create("claude-fixture-tree").unwrap();
        let claude_shim = temp.path().join("claude.cmd");
        let claude_js = temp
            .path()
            .join("node_modules")
            .join("@anthropic-ai")
            .join("claude-code")
            .join("cli.js");
        fs::create_dir_all(claude_js.parent().unwrap()).unwrap();
        fs::write(&claude_shim, "@echo off\r\n").unwrap();

        let pid_file = temp.path().join("descendant.pid");
        let script = r#"
const fs = require("fs");
const { spawn } = require("child_process");
const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
fs.writeFileSync(process.argv[2], String(child.pid));
console.log(JSON.stringify({ type: "stream_event", argSeen: process.argv[3] }));
setInterval(() => {}, 1000);
"#;
        fs::write(&claude_js, script).unwrap();

        let mut search_dirs = vec![temp.path().to_path_buf()];
        if let Some(path_env) = std::env::var_os("PATH") {
            search_dirs.extend(std::env::split_paths(&path_env));
        }
        let launch = resolve_cli_launch_in_dirs("claude", &search_dirs).unwrap();

        let sentinel = temp.path().join("sentinel.txt");
        let args = vec![
            pid_file.to_string_lossy().to_string(),
            format!("--system-prompt & echo PWNED > \"{}\"", sentinel.display()),
        ];
        let mut cmd = build_launch_command(&launch, &args).unwrap();
        cmd.current_dir(temp.path())
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());

        let mut child = cmd.spawn().unwrap();
        let mut tree_guard = ProcessTreeGuard::attach(&child);
        let parent_pid = child.id().unwrap();
        let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();

        let first_line = tokio::time::timeout(Duration::from_secs(5), lines.next_line())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        let parsed: Value = serde_json::from_str(&first_line).unwrap();
        assert_eq!(parsed["argSeen"], args[1]);
        assert!(!sentinel.exists());

        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        let descendant_pid = loop {
            if let Ok(raw) = fs::read_to_string(&pid_file) {
                if let Ok(p) = raw.trim().parse::<u32>() {
                    if p > 0 {
                        break p;
                    }
                }
            }
            assert!(tokio::time::Instant::now() < deadline, "timed out waiting for descendant pid");
            tokio::time::sleep(Duration::from_millis(25)).await;
        };

        assert!(crate::process_tree::is_pid_alive(parent_pid));
        assert!(crate::process_tree::is_pid_alive(descendant_pid));

        let warn = tree_guard.terminate_tree(&mut child).await;
        assert!(warn.is_none(), "expected clean Stop cleanup, got: {warn:?}");

        let cleanup_deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        while (crate::process_tree::is_pid_alive(parent_pid)
            || crate::process_tree::is_pid_alive(descendant_pid))
            && tokio::time::Instant::now() < cleanup_deadline
        {
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        assert!(!crate::process_tree::is_pid_alive(parent_pid));
        assert!(!crate::process_tree::is_pid_alive(descendant_pid));
    }

    #[cfg(target_os = "windows")]
    #[tokio::test]
    #[ignore = "Live subscription smoke; explicitly authorized only"]
    async fn live_isolated_codex_subscription_turn() {
        let version = check_cli_tool("codex".into()).await.unwrap();
        assert!(version.available, "Codex version check failed");
        let result = run_codex_turn(None, &ActiveRequests::new(), "m61b-smoke:codex:live".into(), CodexTurnRequest {
            model: None, instructions: "Reply with exactly M61B_OK. Do not call tools.".into(),
            user_text: "Connection smoke test. Reply M61B_OK.".into(), output_schema: None,
            enable_web_search: Some(false), timeout_secs: Some(120),
        }).await.expect("isolated subscription turn failed");
        assert_eq!(result.text.trim(), "M61B_OK");
        println!("ISOLATED_CODEX version=PASS subscription_turn=PASS usage_observed={}", result.usage.is_some());
    }

    // Opt-in bridge for the TypeScript core smoke: exercises the actual native CLI
    // transport, with no new product command and no credential setup or disclosure.
    #[cfg(target_os = "windows")]
    #[tokio::test]
    #[ignore = "Bounded core smoke; requires explicit live authorization and a temporary request file"]
    async fn live_information_core_request() {
        let input = PathBuf::from(std::env::var("CENTRAL_HUB_SMOKE_REQUEST").expect("temporary request path"));
        let request_path = input.canonicalize().expect("request file");
        let temp_root = std::env::temp_dir().canonicalize().expect("temporary root");
        assert!(request_path.starts_with(temp_root), "smoke input must be temporary");
        let req: CodexTurnRequest = serde_json::from_slice(&fs::read(&request_path).unwrap()).unwrap();
        assert_eq!(req.enable_web_search, Some(false), "model must not execute autonomous tools");
        let result = run_codex_turn(None, &ActiveRequests::new(), "information-smoke".into(), req).await;
        let output = match result {
            Ok(value) => json!({"ok": true, "value": value}),
            Err(error) => json!({"ok": false, "error": error}),
        };
        fs::write(request_path.with_extension("result.json"), serde_json::to_vec(&output).unwrap()).unwrap();
    }

    #[cfg(target_os = "windows")]
    #[tokio::test]
    #[ignore = "Environment minimization probe; account type only, no inference or credentials logged"]
    async fn live_minimum_environment_account_probe() {
        let launch = resolve_cli_launch("codex").unwrap();
        let temp = TempDirGuard::create("minimum-env-account").unwrap();
        let mut command =
            build_launch_command(&launch, &["app-server".into(), "--stdio".into()]).unwrap();
        command.env_remove("USERPROFILE").current_dir(temp.path())
            .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
        let mut child = command.spawn().unwrap();
        let mut tree = ProcessTreeGuard::attach(&child);
        let mut stdin = child.stdin.take().unwrap();
        let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
        let probe = async {
            write_jsonrpc(&mut stdin, &json!({"id":1,"method":"initialize","params":{"clientInfo":{"name":"m61b-env-probe","version":"1"}}})).await?;
            wait_jsonrpc_response(&mut lines, 1).await?;
            write_jsonrpc(&mut stdin, &json!({"method":"initialized","params":{}})).await?;
            write_jsonrpc(&mut stdin, &json!({"id":2,"method":"account/read","params":{"refreshToken":false}})).await?;
            wait_jsonrpc_response(&mut lines, 2).await
        };
        let result = tokio::time::timeout(Duration::from_secs(20), probe).await;
        assert!(tree.terminate_tree(&mut child).await.is_none());
        let response = result.expect("minimum env probe timeout").expect("minimum env probe failed");
        assert_eq!(response.pointer("/account/type").and_then(Value::as_str), Some("chatgpt"));
        println!("MINIMUM_ENV PATH+SystemRoot subscription_account=PASS");
    }

    #[test]
    fn enforces_cli_tool_allowlist() {
        assert_eq!(validate_allowed_tool("codex").unwrap(), "codex");
        assert_eq!(validate_allowed_tool("CLAUDE").unwrap(), "claude");
        assert!(validate_allowed_tool("gemini").is_err());
        assert!(validate_allowed_tool("powershell").is_err());
        assert!(validate_allowed_tool("cmd").is_err());
    }

    #[test]
    fn temp_dir_guard_cleans_up_on_drop() {
        let path = {
            let guard = TempDirGuard::create("unit").unwrap();
            assert!(guard.path().is_dir());
            guard.path().to_path_buf()
        };
        assert!(!path.exists());
    }

    #[test]
    fn m7a_temp_dir_guard_creates_unique_isolated_dirs_rapidly_and_concurrently() {
        let mut guards = Vec::new();
        for _ in 0..32 {
            guards.push(TempDirGuard::create("m7a-seq").unwrap());
        }

        let mut handles = Vec::new();
        for _ in 0..8 {
            handles.push(std::thread::spawn(|| {
                let mut local = Vec::new();
                for _ in 0..8 {
                    local.push(TempDirGuard::create("m7a-conc").unwrap());
                }
                local
            }));
        }
        for h in handles {
            guards.extend(h.join().unwrap());
        }

        let total = guards.len();
        assert_eq!(total, 96);
        let unique: std::collections::HashSet<PathBuf> =
            guards.iter().map(|g| g.path().to_path_buf()).collect();
        assert_eq!(
            unique.len(),
            total,
            "TempDirGuard::create produced duplicate paths across rapid/concurrent calls"
        );
        for g in &guards {
            assert!(g.path().is_dir());
        }

        let rest = guards.split_off(48);
        let dropped_paths: Vec<PathBuf> = guards.iter().map(|g| g.path().to_path_buf()).collect();
        drop(guards);
        for p in &dropped_paths {
            assert!(!p.exists(), "dropped guard path should be cleaned up: {p:?}");
        }
        for g in &rest {
            assert!(g.path().is_dir(), "live guard path was removed by sibling drop: {:?}", g.path());
        }
        let rest_paths: Vec<PathBuf> = rest.iter().map(|g| g.path().to_path_buf()).collect();
        drop(rest);
        for p in &rest_paths {
            assert!(!p.exists());
        }
    }

    #[test]
    fn extracts_codex_mcp_server_names_from_toml() {
        let sample = r#"
[mcp_servers.node_repl]
command = "node"
[mcp_servers.node_repl.env]
FOO = "1"
[mcp_servers.central-hub]
command = "python"
"#;
        assert_eq!(
            extract_codex_mcp_server_names(sample),
            vec!["node_repl".to_string(), "central-hub".to_string()]
        );
    }

    #[test]
    fn separates_codex_search_hits_from_explicit_page_reads() {
        let mut trace = CodexWebTrace::default();

        // 1. Search action with sources must NEVER populate observed_read_urls
        let search_item = json!({
            "type": "web_search_call",
            "action": {
                "type": "search",
                "query": "python 3.13 release date",
                "sources": [
                    { "url": "https://www.python.org/downloads/release/python-3130/" }
                ]
            }
        });
        collect_codex_web_search_item(&search_item, &mut trace);
        assert_eq!(trace.observed_search_queries, vec!["python 3.13 release date"]);
        assert_eq!(
            trace.observed_search_urls,
            vec!["https://www.python.org/downloads/release/python-3130/"]
        );
        assert!(trace.observed_read_urls.is_empty());

        // 2. Unclassified URL without open_page/find_in_page must NOT be promoted to read
        let unclassified_item = json!({
            "type": "webSearch",
            "url": "https://example.com/hit-only"
        });
        collect_codex_web_search_item(&unclassified_item, &mut trace);
        assert!(trace
            .observed_search_urls
            .contains(&"https://example.com/hit-only".to_string()));
        assert!(trace.observed_read_urls.is_empty());

        // 3. Explicit open_page / openPage (observed live on codex-cli 0.160.1) and find_in_page / findInPage populate observed_read_urls
        let open_item_camel = json!({
            "type": "webSearch",
            "query": "https://www.python.org/downloads/release/python-3130/",
            "action": {
                "type": "openPage",
                "url": "https://www.python.org/downloads/release/python-3130/"
            },
            "results": [
                { "url": "https://www.python.org/downloads/" }
            ]
        });
        let find_item_camel = json!({
            "type": "webSearch",
            "action": {
                "type": "findInPage",
                "url": "https://docs.python.org/3.13/whatsnew/3.13.html"
            }
        });
        collect_codex_web_search_item(&open_item_camel, &mut trace);
        collect_codex_web_search_item(&find_item_camel, &mut trace);
        assert_eq!(
            trace.observed_read_urls,
            vec![
                "https://www.python.org/downloads/release/python-3130/",
                "https://docs.python.org/3.13/whatsnew/3.13.html"
            ]
        );
        assert!(trace
            .observed_search_urls
            .contains(&"https://www.python.org/downloads/".to_string()));
        assert!(!trace
            .observed_read_urls
            .contains(&"https://www.python.org/downloads/".to_string()));
    }

    #[cfg(target_os = "windows")]
    #[tokio::test]
    #[ignore = "Live Codex CLI probe (run explicitly with --ignored)"]
    async fn live_codex_cli_cancellation_terminates_owned_tree_with_no_orphans() {
        let launch = resolve_cli_launch("codex").expect("codex executable must exist in PATH");
        let temp_dir = TempDirGuard::create("live-codex-probe").unwrap();
        let args = vec![
            "app-server".to_string(),
            "--stdio".to_string(),
            "-c".to_string(),
            "analytics.enabled=false".to_string(),
        ];
        let mut cmd = build_launch_command(&launch, &args).unwrap();
        cmd.current_dir(temp_dir.path())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        for var in STRIPPED_API_ENV_VARS {
            cmd.env_remove(var);
        }

        let mut child = cmd.spawn().expect("spawn codex app-server");
        let mut tree_guard = ProcessTreeGuard::attach(&child);
        let parent_pid = child.id().expect("codex parent pid");
        let mut stdin = child.stdin.take().unwrap();
        let stdout = child.stdout.take().unwrap();
        let mut lines = BufReader::new(stdout).lines();

        // Wait for real JSON-RPC `initialize` response to confirm full codex app-server tree is up
        write_jsonrpc(
            &mut stdin,
            &json!({
                "id": 1,
                "method": "initialize",
                "params": {
                    "clientInfo": { "name": "central-hub-probe", "version": "0.1.0" },
                    "capabilities": { "experimentalApi": true }
                }
            }),
        )
        .await
        .expect("send initialize");
        let _init_res = tokio::time::timeout(
            Duration::from_secs(15),
            wait_jsonrpc_response(&mut lines, 1),
        )
        .await
        .expect("initialize timeout")
        .expect("initialize response");

        // Enumerate descendant PIDs owned by `parent_pid` via PowerShell CIM before cancel
        let ps_desc = format!(
            "$all = Get-CimInstance Win32_Process; $q = [System.Collections.Queue]::new(); $q.Enqueue({parent_pid}); $out = @(); while ($q.Count -gt 0) {{ $p = $q.Dequeue(); foreach ($c in ($all | Where-Object {{ $_.ParentProcessId -eq $p }})) {{ $out += $c.ProcessId; $q.Enqueue($c.ProcessId) }} }}; $out -join ','"
        );
        let desc_out = tokio::process::Command::new("powershell")
            .args(["-NoProfile", "-Command", &ps_desc])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .await
            .expect("query descendants");
        let desc_pids: Vec<u32> = String::from_utf8_lossy(&desc_out.stdout)
            .trim()
            .split(',')
            .filter_map(|s| s.trim().parse::<u32>().ok())
            .collect();

        println!(
            "LIVE_CODEX_PROBE_BEFORE_CANCEL exe={} parent_pid={} descendant_pids={:?}",
            launch.program.display(),
            parent_pid,
            desc_pids
        );
        assert!(
            crate::process_tree::is_pid_alive(parent_pid),
            "parent PID {parent_pid} must be alive before cancel"
        );
        for &dpid in &desc_pids {
            assert!(
                crate::process_tree::is_pid_alive(dpid),
                "descendant PID {dpid} must be alive before cancel"
            );
        }

        // Trigger our exact Job Object tree termination
        drop(stdin);
        let warn = tree_guard.terminate_tree(&mut child).await;
        assert!(warn.is_none(), "expected clean Codex tree termination, got: {warn:?}");

        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        while (crate::process_tree::is_pid_alive(parent_pid)
            || desc_pids.iter().any(|&p| crate::process_tree::is_pid_alive(p)))
            && tokio::time::Instant::now() < deadline
        {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }

        assert!(
            !crate::process_tree::is_pid_alive(parent_pid),
            "parent PID {parent_pid} must be gone after cancel"
        );
        for &dpid in &desc_pids {
            assert!(
                !crate::process_tree::is_pid_alive(dpid),
                "descendant PID {dpid} must be gone after cancel (orphan detected!)"
            );
        }
        println!(
            "LIVE_CODEX_PROBE_AFTER_CANCEL parent_alive={} any_descendant_alive={}",
            crate::process_tree::is_pid_alive(parent_pid),
            desc_pids.iter().any(|&p| crate::process_tree::is_pid_alive(p))
        );
    }

    #[cfg(target_os = "windows")]
    #[tokio::test]
    async fn h2_cli_run_process_terminates_tree_before_bounded_stderr_wait() {
        let temp = TempDirGuard::create("h2-stderr-hang").unwrap();
        let pid_file = temp.path().join("descendant.pid");
        let script = temp.path().join("parent.js");
        let pid_json = serde_json::to_string(&pid_file.to_string_lossy().to_string()).unwrap();
        let script_body = format!(
            r#"const fs = require("fs");
const {{ spawn }} = require("child_process");
const child = spawn(process.execPath, ["-e", "process.stderr.write('child-started\\n'); setInterval(() => {{}}, 1000);"], {{
  stdio: ["ignore", "ignore", "inherit"],
  detached: true,
  windowsHide: true,
}});
child.unref();
fs.writeFileSync({pid_json}, String(child.pid));
process.stderr.write("parent-stderr-line\n");
process.stdout.write(JSON.stringify({{ type: "result", is_error: false, result: "ok" }}) + "\n");
setTimeout(() => process.exit(0), 200);
"#
        );
        fs::write(&script, script_body).unwrap();

        let dirs: Vec<PathBuf> = std::env::split_paths(&std::env::var_os("PATH").unwrap()).collect();
        let launch = ResolvedCliLaunch {
            program: resolve_node_exe(temp.path(), &dirs).unwrap(),
            prefix_args: vec![script.to_string_lossy().into_owned()],
        };
        let registry = ActiveRequests::new();
        let req = claude_request();
        let out = tokio::time::timeout(
            Duration::from_secs(8),
            run_cli_process_with_launch(
                None,
                &registry,
                "h2-stderr-test".into(),
                req,
                Some(launch),
            ),
        )
        .await
        .expect("cli_run_process must not hang on descendant holding stderr")
        .unwrap();

        assert_eq!(out.exit_code, 0);
        assert!(out.stderr.contains("parent-stderr-line"));
        assert_eq!(registry.active_count(), 0);

        let desc_pid: u32 = fs::read_to_string(&pid_file).unwrap().trim().parse().unwrap();
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        while crate::process_tree::is_pid_alive(desc_pid) && tokio::time::Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        assert!(
            !crate::process_tree::is_pid_alive(desc_pid),
            "descendant holding stderr must be terminated"
        );
    }

    #[cfg(target_os = "windows")]
    #[tokio::test]
    async fn h2_bounded_stderr_reader_drains_and_caps_large_stderr() {
        let temp = TempDirGuard::create("h2-stderr-cap").unwrap();
        let script = temp.path().join("flood-stderr.js");
        let total = MAX_CLI_STDERR_BYTES + 65_536;
        let script_body = format!(
            r#"process.stderr.write("E".repeat({total}), () => {{
  process.stdout.write(JSON.stringify({{ type: "result", is_error: false, result: "ok" }}) + "\n");
  process.exit(0);
}});
"#
        );
        fs::write(&script, script_body).unwrap();

        let dirs: Vec<PathBuf> = std::env::split_paths(&std::env::var_os("PATH").unwrap()).collect();
        let launch = ResolvedCliLaunch {
            program: resolve_node_exe(temp.path(), &dirs).unwrap(),
            prefix_args: vec![script.to_string_lossy().into_owned()],
        };
        let registry = ActiveRequests::new();
        let out = tokio::time::timeout(
            Duration::from_secs(8),
            run_cli_process_with_launch(
                None,
                &registry,
                "h2-stderr-cap-test".into(),
                claude_request(),
                Some(launch),
            ),
        )
        .await
        .expect("bounded stderr reader must drain without pipe deadlock")
        .unwrap();

        assert_eq!(out.exit_code, 0);
        assert!(out.stderr.ends_with("...[stderr truncated]"));
        assert!(out.stderr.len() <= MAX_CLI_STDERR_BYTES + 64);
        assert_eq!(registry.active_count(), 0);
    }

    #[cfg(target_os = "windows")]
    #[tokio::test]
    async fn h1a_rejects_oversized_windows_cmdline_and_passes_large_stdin() {
        let oversized_args = vec![
            "--system-prompt".to_string(),
            "S".repeat(WINDOWS_SAFE_CMDLINE_UTF16_LIMIT + 1024),
        ];
        let err = build_tokio_command(Path::new("node.exe"), &oversized_args).unwrap_err();
        assert!(err.contains("exceeds safe limit"));
        assert!(!err.contains("SSSS"));

        let temp = TempDirGuard::create("h1a-large-stdin").unwrap();
        let script = temp.path().join("echo-stdin-len.js");
        fs::write(
            &script,
            r#"let total = 0;
process.stdin.on("data", (d) => { total += d.length; });
process.stdin.on("end", () => {
  if (total !== 60000) { process.exit(42); }
  process.stdout.write(JSON.stringify({ type: "result", is_error: false, result: String(total) }) + "\n");
});
"#,
        )
        .unwrap();

        let dirs: Vec<PathBuf> = std::env::split_paths(&std::env::var_os("PATH").unwrap()).collect();
        let launch = ResolvedCliLaunch {
            program: resolve_node_exe(temp.path(), &dirs).unwrap(),
            prefix_args: vec![script.to_string_lossy().into_owned()],
        };
        let mut req = claude_request();
        req.stdin_text = "A".repeat(60_000);
        let registry = ActiveRequests::new();
        let out = run_cli_process_with_launch(
            None,
            &registry,
            "h1a-stdin-test".into(),
            req,
            Some(launch),
        )
        .await
        .unwrap();
        assert_eq!(out.exit_code, 0);
        assert_eq!(registry.active_count(), 0);
    }

    #[cfg(target_os = "windows")]
    #[tokio::test]
    async fn h5a_cli_run_process_sets_isolated_temp_tmp_and_blocks_unrelated_env() {
        static ENV_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
        struct EnvRestore {
            key: &'static str,
            prev: Option<std::ffi::OsString>,
        }
        impl Drop for EnvRestore {
            fn drop(&mut self) {
                if let Some(v) = &self.prev {
                    std::env::set_var(self.key, v);
                } else {
                    std::env::remove_var(self.key);
                }
            }
        }

        let temp = TempDirGuard::create("h5a-temp-isolation").unwrap();
        let script = temp.path().join("probe-env.js");
        fs::write(
            &script,
            r#"const fs = require("fs");
const os = require("os");
const path = require("path");
const cwd = process.cwd();
const tmp = process.env.TMP;
const temp = process.env.TEMP;
if (!tmp || !temp || tmp !== cwd || temp !== cwd || os.tmpdir() !== cwd) {
  process.stderr.write(`BAD_TEMP cwd=${cwd} TEMP=${temp} TMP=${tmp} os.tmpdir=${os.tmpdir()}`);
  process.exit(11);
}
if (process.env.CENTRAL_HUB_H5A_SENTINEL !== undefined) {
  process.stderr.write("SENTINEL_LEAKED");
  process.exit(12);
}
if (process.env.CODEX_HOME !== undefined) {
  process.stderr.write("CODEX_HOME_LEAKED_TO_CLAUDE");
  process.exit(13);
}
const probeFile = path.join(temp, "writable.tmp");
fs.writeFileSync(probeFile, "ok", "utf8");
if (fs.readFileSync(probeFile, "utf8") !== "ok") {
  process.exit(14);
}
process.stdout.write(JSON.stringify({ type: "result", is_error: false, result: "ok" }) + "\n");
"#,
        )
        .unwrap();

        let dirs: Vec<PathBuf> = std::env::split_paths(&std::env::var_os("PATH").unwrap()).collect();
        let launch = ResolvedCliLaunch {
            program: resolve_node_exe(temp.path(), &dirs).unwrap(),
            prefix_args: vec![script.to_string_lossy().into_owned()],
        };
        let registry = ActiveRequests::new();
        let _guard = ENV_LOCK.lock().unwrap();
        let _r1 = EnvRestore {
            key: "CENTRAL_HUB_H5A_SENTINEL",
            prev: std::env::var_os("CENTRAL_HUB_H5A_SENTINEL"),
        };
        let _r2 = EnvRestore {
            key: "CODEX_HOME",
            prev: std::env::var_os("CODEX_HOME"),
        };
        std::env::set_var("CENTRAL_HUB_H5A_SENTINEL", "secret-must-not-leak");
        std::env::set_var("CODEX_HOME", "C:\\unrelated-codex-home");

        let out = run_cli_process_with_launch(
            None,
            &registry,
            "h5a-temp-test".into(),
            claude_request(),
            Some(launch),
        )
        .await
        .unwrap();
        assert_eq!(out.exit_code, 0, "stderr: {}", out.stderr);
    }

    #[cfg(target_os = "windows")]
    #[tokio::test]
    async fn h5b_codex_home_consistency_between_discovery_and_child() {
        static ENV_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
        struct EnvRestore {
            key: &'static str,
            prev: Option<std::ffi::OsString>,
        }
        impl Drop for EnvRestore {
            fn drop(&mut self) {
                if let Some(v) = &self.prev {
                    std::env::set_var(self.key, v);
                } else {
                    std::env::remove_var(self.key);
                }
            }
        }

        let codex_home_dir = TempDirGuard::create("h5b-codex-home").unwrap();
        fs::write(
            codex_home_dir.path().join("config.toml"),
            "[mcp_servers.h5_alpha]\ncommand = \"node\"\n[mcp_servers.h5-beta]\ncommand = \"python\"\n",
        )
        .unwrap();

        let fallback_cfg = resolve_codex_config_source(
            Some("   ".into()),
            Some("C:\\Users\\FakeUser".into()),
        );
        assert_eq!(fallback_cfg.explicit_codex_home, None);
        assert_eq!(
            fallback_cfg.config_dir,
            Some(PathBuf::from("C:\\Users\\FakeUser").join(".codex"))
        );

        let codex_cfg = resolve_codex_config_source(
            Some(codex_home_dir.path().as_os_str().to_os_string()),
            Some("C:\\Users\\IgnoredUser".into()),
        );
        assert_eq!(
            codex_cfg.explicit_codex_home.as_deref(),
            Some(codex_home_dir.path())
        );

        let child_cwd = TempDirGuard::create("h5b-codex-cwd").unwrap();
        let script = child_cwd.path().join("probe-codex-env.js");
        fs::write(
            &script,
            r#"const expectedTemp = process.cwd();
const out = {
  codexHome: process.env.CODEX_HOME ?? null,
  temp: process.env.TEMP ?? null,
  tmp: process.env.TMP ?? null,
  sentinel: process.env.CENTRAL_HUB_H5B_SENTINEL ?? null,
  apiKey: process.env.OPENAI_API_KEY ?? null,
  expectedTemp,
};
process.stdout.write(JSON.stringify(out));
"#,
        )
        .unwrap();

        let dirs: Vec<PathBuf> = std::env::split_paths(&std::env::var_os("PATH").unwrap()).collect();
        let launch = ResolvedCliLaunch {
            program: resolve_node_exe(child_cwd.path(), &dirs).unwrap(),
            prefix_args: vec![script.to_string_lossy().into_owned()],
        };

        let _lock = ENV_LOCK.lock().unwrap();
        let _r1 = EnvRestore {
            key: "CENTRAL_HUB_H5B_SENTINEL",
            prev: std::env::var_os("CENTRAL_HUB_H5B_SENTINEL"),
        };
        let _r2 = EnvRestore {
            key: "OPENAI_API_KEY",
            prev: std::env::var_os("OPENAI_API_KEY"),
        };
        std::env::set_var("CENTRAL_HUB_H5B_SENTINEL", "secret-h5b");
        std::env::set_var("OPENAI_API_KEY", "sk-secret-h5b");

        let (args, mut cmd) = build_codex_turn_command_with_config(
            &launch,
            false,
            child_cwd.path(),
            &codex_cfg,
        )
        .unwrap();

        assert!(args.contains(&"mcp_servers.h5_alpha.enabled=false".to_string()));
        assert!(args.contains(&"mcp_servers.h5-beta.enabled=false".to_string()));

        let output = cmd.output().await.unwrap();
        assert!(output.status.success());
        let observed: Value = serde_json::from_slice(&output.stdout).unwrap();
        assert_eq!(
            PathBuf::from(observed["codexHome"].as_str().unwrap()),
            codex_home_dir.path()
        );
        assert_eq!(
            PathBuf::from(observed["temp"].as_str().unwrap()),
            child_cwd.path()
        );
        assert_eq!(
            PathBuf::from(observed["tmp"].as_str().unwrap()),
            child_cwd.path()
        );
        assert!(observed["sentinel"].is_null());
        assert!(observed["apiKey"].is_null());
    }

    #[test]
    fn m7b_extracts_codex_mcp_server_names_and_handles_edge_cases() {
        let toml = concat!(
            "\u{FEFF}",
            "[features]\n",
            "multi_agent = false\n",
            "[mcp_servers]\n",
            "timeout = 30\n",
            "# [mcp_servers.commented_out]\n",
            "[mcp_servers.foo]\n",
            "[mcp_servers.bar] # local server\n",
            "  [  mcp_servers . spaced_srv  ]   # trailing comment\n",
            "[mcp_servers.\"my.srv\"]\n",
            "[mcp_servers.'other.srv']\n",
            "[mcp_servers.\"my.srv\".env]\n",
            "[mcp_servers.\"foo#bar\"] # comment with # hash\n",
            "[mcp_servers.\"a\\\\b\"]\n",
            "[mcp_servers.'c\\d']\n",
            "[mcp_servers.foo]\n",
            "[mcp_servers.\"foo\"]\n",
            "[mcp_servers.foo.tools.sub]\n",
            "[model_providers.openai]\n",
            "[mcp_servers.unclosed\n",
            "[mcp_servers.\"unclosed]\n",
            "[mcp_servers.]\n",
            "[mcp_servers.\"\"]\n",
            "[mcp_servers.bad] trailing_garbage\n",
            "[mcp_servers.bad name]\n",
            "[[mcp_servers.array_table]]\n",
        );

        assert_eq!(
            extract_codex_mcp_server_names(toml),
            vec![
                "foo".to_string(),
                "bar".to_string(),
                "spaced_srv".to_string(),
                "my.srv".to_string(),
                "other.srv".to_string(),
                "foo#bar".to_string(),
                "a\\b".to_string(),
                "c\\d".to_string(),
            ]
        );
    }

    #[test]
    fn m7b_h5_codex_home_disables_commented_and_quoted_dotted_mcp_servers() {
        let codex_home_dir = TempDirGuard::create("m7b-codex-home").unwrap();
        fs::write(
            codex_home_dir.path().join("config.toml"),
            concat!(
                "[mcp_servers.plain] # comment\n",
                "command = \"node\"\n",
                "[mcp_servers.\"my.srv\"]\n",
                "command = \"python\"\n",
                "[mcp_servers.'single.srv'] # local\n",
                "command = \"deno\"\n",
                "[mcp_servers.\"quote\\\"srv\"]\n",
                "command = \"npx\"\n",
            ),
        )
        .unwrap();

        let codex_cfg = resolve_codex_config_source(
            Some(codex_home_dir.path().as_os_str().to_os_string()),
            None,
        );
        let child_cwd = TempDirGuard::create("m7b-codex-cwd").unwrap();
        let fake_bin = child_cwd.path().join("codex.exe");
        fs::write(&fake_bin, b"").unwrap();
        let launch = ResolvedCliLaunch {
            program: fake_bin,
            prefix_args: Vec::new(),
        };

        let (args, _cmd) =
            build_codex_turn_command_with_config(&launch, false, child_cwd.path(), &codex_cfg)
                .unwrap();

        assert!(args.contains(&"mcp_servers.plain.enabled=false".to_string()), "args={args:?}");
        assert!(args.contains(&"mcp_servers.\"my.srv\".enabled=false".to_string()), "args={args:?}");
        assert!(args.contains(&"mcp_servers.\"single.srv\".enabled=false".to_string()), "args={args:?}");
        assert!(args.contains(&"mcp_servers.\"quote\\\"srv\".enabled=false".to_string()), "args={args:?}");
        assert!(!args.contains(&"mcp_servers.\"my.srv\".env.enabled=false".to_string()));
    }
}
