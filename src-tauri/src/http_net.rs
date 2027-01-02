use crate::cancel_registry::{
    format_post_dispatch_cancel, format_pre_dispatch_cancel, ActiveRequests,
};
use crate::storage::{resolve_secret_internal, verify_profile_endpoint_binding};
use futures_util::StreamExt;
use reqwest::header::{
    HeaderMap, HeaderName, HeaderValue, ACCEPT, AUTHORIZATION, CONTENT_TYPE, USER_AGENT,
};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::future::Future;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, Emitter, State};
use tokio::sync::watch;
use zeroize::Zeroizing;

async fn wait_for_cancel(rx: &mut Option<watch::Receiver<bool>>) {
    match rx {
        Some(r) => {
            if *r.borrow() {
                return;
            }
            while r.changed().await.is_ok() {
                if *r.borrow() {
                    return;
                }
            }
            std::future::pending::<()>().await;
        }
        None => std::future::pending::<()>().await,
    }
}

fn is_cancelled(rx: &Option<watch::Receiver<bool>>) -> bool {
    rx.as_ref().is_some_and(|r| *r.borrow())
}

const MAX_SAFE_FETCH_BYTES: usize = 2 * 1024 * 1024; // 2 MB cap
/// Largest body the workbench page reader may ask for, so long pages and PDFs are read to the end.
const MAX_READER_FETCH_BYTES: usize = 32 * 1024 * 1024;
const BROWSER_USER_AGENT: &str =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 AIS/0.3";
const MAX_SAFE_REDIRECTS: usize = 5;
const MAX_STREAM_LINE_BYTES: usize = 4 * 1024 * 1024; // 4 MiB buffered line cap
const MAX_API_HTTP_RESPONSE_BYTES: usize = 16 * 1024 * 1024; // 16 MiB cap for JSON / Brave API bodies
const MAX_HTTP_ERROR_BODY_BYTES: usize = 64 * 1024; // 64 KiB diagnostic cap for HTTP >= 400 error bodies

fn decode_utf8_prefix_lossy(bytes: &[u8]) -> String {
    let mut end = bytes.len();
    for back in 0..=3.min(bytes.len()) {
        let candidate = bytes.len() - back;
        match std::str::from_utf8(&bytes[..candidate]) {
            Ok(s) => return s.to_string(),
            Err(e) if e.error_len().is_none() => {
                end = candidate;
                continue;
            }
            Err(_) => {
                end = bytes.len();
                break;
            }
        }
    }
    String::from_utf8_lossy(&bytes[..end]).into_owned()
}

async fn read_bounded_response_text(
    resp: reqwest::Response,
    max_bytes: usize,
    truncate_on_limit: bool,
    cancel_rx: &mut Option<watch::Receiver<bool>>,
    cancel_msg: &str,
    read_err_prefix: &str,
    secrets: &[&str],
) -> Result<String, String> {
    let mut stream = resp.bytes_stream();
    let mut buf: Vec<u8> = Vec::new();
    let mut truncated = false;

    loop {
        let next = tokio::select! {
            _ = wait_for_cancel(cancel_rx) => {
                return Err(format_post_dispatch_cancel(cancel_msg));
            }
            item = stream.next() => item,
        };
        match next {
            Some(Ok(chunk)) => {
                if buf.len().saturating_add(chunk.len()) > max_bytes {
                    if truncate_on_limit {
                        let remaining = max_bytes.saturating_sub(buf.len());
                        buf.extend_from_slice(&chunk[..remaining]);
                        truncated = true;
                        break;
                    }
                    return Err(format!(
                        "{read_err_prefix}: response exceeded maximum allowed size ({max_bytes} bytes)"
                    ));
                }
                buf.extend_from_slice(&chunk);
            }
            Some(Err(e)) => {
                return Err(sanitize_error_text(&format!("{read_err_prefix}: {e}"), secrets));
            }
            None => break,
        }
    }

    if truncated {
        let mut text = decode_utf8_prefix_lossy(&buf);
        text.push_str(" [truncated]");
        Ok(text)
    } else {
        Ok(String::from_utf8_lossy(&buf).into_owned())
    }
}
const SUPPORTED_READ_CONTENT_TYPES: [&str; 8] = [
    "text/html",
    "application/xhtml+xml",
    "text/plain",
    "text/markdown",
    "text/csv",
    "application/json",
    "application/xml",
    "text/xml",
];

fn normalize_read_content_type(raw: &str) -> String {
    raw.split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase()
}

/// Value of the first `key=...` in a header, `<meta>` tag or XML declaration.
fn declared_encoding(text: &str, key: &str) -> Option<&'static encoding_rs::Encoding> {
    let lower = text.to_ascii_lowercase();
    lower.match_indices(key).find_map(|(at, _)| {
        let value = lower[at + key.len()..].trim_start().strip_prefix('=')?;
        let label = value
            .trim_start()
            .trim_start_matches(['"', '\''])
            .split(|c: char| c.is_whitespace() || matches!(c, '"' | '\'' | ';' | '>' | '/' | '?'))
            .next()?;
        encoding_rs::Encoding::for_label(label.as_bytes())
    })
}

/// Decode a page with its declared charset (header first, then the document itself). Valid UTF-8
/// wins over a wrong declaration, and undeclared content is treated as UTF-8.
fn decode_page_body(bytes: &[u8], content_type: &str) -> String {
    let encoding = declared_encoding(content_type, "charset").or_else(|| {
        let head = String::from_utf8_lossy(&bytes[..bytes.len().min(4096)]);
        let media_type = normalize_read_content_type(content_type);
        let in_document = match media_type.as_str() {
            "text/html" | "application/xhtml+xml" => declared_encoding(&head, "charset")
                .or_else(|| declared_encoding(&head, "encoding")),
            "application/xml" | "text/xml" => declared_encoding(&head, "encoding"),
            _ => None,
        };
        // The declaration was readable as ASCII, so it cannot really be UTF-16.
        in_document.filter(|e| *e != encoding_rs::UTF_16LE && *e != encoding_rs::UTF_16BE)
    });
    let is_utf8 = match std::str::from_utf8(bytes) {
        Ok(_) => true,
        // Real UTF-8 text whose last character was cut at the size limit.
        Err(e) => e.error_len().is_none() && !bytes[..e.valid_up_to()].is_ascii(),
    };
    let encoding = match encoding {
        Some(e) if !is_utf8 || !e.is_ascii_compatible() => e,
        _ => encoding_rs::UTF_8,
    };
    encoding.decode(bytes).0.into_owned()
}

fn is_supported_read_content_type(raw: &str) -> bool {
    let media_type = normalize_read_content_type(raw);
    SUPPORTED_READ_CONTENT_TYPES.contains(&media_type.as_str())
}

/// A PDF by its Content-Type, or a generic binary type on a URL whose path ends in `.pdf`.
fn is_pdf_response(content_type: &str, url: &reqwest::Url) -> bool {
    match normalize_read_content_type(content_type).as_str() {
        "application/pdf" | "application/x-pdf" => true,
        "application/octet-stream" | "binary/octet-stream" | "application/download" | "" => {
            url.path().to_ascii_lowercase().ends_with(".pdf")
        }
        _ => false,
    }
}

/// Text of a PDF. The parser runs on a blocking thread, and a panic inside it becomes an error.
async fn extract_pdf_text(bytes: Vec<u8>, time_left: Duration) -> Result<String, String> {
    if !bytes.starts_with(b"%PDF-") {
        return Err("The response is not a PDF file.".into());
    }
    let job = tokio::task::spawn_blocking(move || {
        std::panic::catch_unwind(|| pdf_extract::extract_text_from_mem(&bytes))
    });
    let text = match tokio::time::timeout(time_left, job).await {
        Err(_) => return Err("Reading the PDF text timed out (READ timeout).".into()),
        Ok(Err(e)) => return Err(format!("Could not read the PDF: {e}")),
        Ok(Ok(Err(_))) => return Err("Could not read the PDF: the parser failed on this file.".into()),
        Ok(Ok(Ok(Err(e)))) => return Err(format!("Could not read the PDF: {e}")),
        Ok(Ok(Ok(Ok(text)))) => text,
    };
    if text.trim().is_empty() {
        return Err("The PDF has no text layer (a scanned image); it cannot be read as text.".into());
    }
    Ok(text)
}

/// Options of the workbench page reader. The legacy pipeline uses the defaults.
#[derive(Debug, Clone, Copy)]
pub struct SafeFetchOptions {
    /// Send the headers a desktop browser sends. Used once after an HTTP 403.
    pub browser_like: bool,
    /// Body size at which the fetch stops and reports a truncated page.
    pub max_bytes: usize,
    /// Accept PDF files and return their text.
    pub allow_pdf: bool,
}

impl Default for SafeFetchOptions {
    fn default() -> Self {
        Self { browser_like: false, max_bytes: MAX_SAFE_FETCH_BYTES, allow_pdf: false }
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HttpRequestPayload {
    pub profile_id: Option<String>,
    pub url: String,
    pub method: String,
    pub secret_ref: Option<String>,
    pub headers: Option<HashMap<String, String>>,
    pub body: Option<String>,
    pub timeout_secs: Option<u64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HttpJsonResponse {
    pub status: u16,
    pub body: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct StreamLineEvent {
    stream_id: String,
    line: String,
}

fn is_loopback_host(url: &reqwest::Url) -> bool {
    match url.host_str() {
        Some(h) => {
            let lower = h.trim_matches(|c| c == '[' || c == ']').to_ascii_lowercase();
            if lower == "localhost" {
                return true;
            }
            if let Ok(ip) = lower.parse::<IpAddr>() {
                return ip.is_loopback();
            }
            false
        }
        None => false,
    }
}

pub fn validate_endpoint_url(url: &str) -> Result<reqwest::Url, String> {
    let parsed = reqwest::Url::parse(url)
        .map_err(|_| "Invalid endpoint URL.".to_string())?;
    match parsed.scheme() {
        "https" => Ok(parsed),
        "http" if is_loopback_host(&parsed) => Ok(parsed),
        "http" => Err(
            "Unencrypted HTTP is allowed only for loopback addresses (localhost/127.0.0.1/[::1]); remote endpoints require HTTPS."
                .to_string(),
        ),
        _ => Err("Only https (or loopback http) is supported.".to_string()),
    }
}

pub fn sanitize_error_text(raw: &str, secrets: &[&str]) -> String {
    let mut out = raw.to_string();
    for secret in secrets {
        let s = secret.trim();
        if s.len() >= 4 {
            out = out.replace(s, "[REDACTED]");
        }
    }
    // Redact Bearer tokens and common API key prefixes without regex dependency
    let mut redacted = String::with_capacity(out.len());
    let mut chars = out.as_str();
    while !chars.is_empty() {
        if chars
            .as_bytes()
            .get(..7)
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case(b"bearer "))
        {
            redacted.push_str("Bearer [REDACTED]");
            let rest = &chars[7..];
            let skip = rest
                .find(|c: char| c.is_whitespace() || matches!(c, '"' | '\'' | ',' | '}' | ')'))
                .unwrap_or(rest.len());
            chars = &rest[skip..];
            continue;
        }
        if chars.starts_with("sk-") {
            let at_token_boundary = redacted
                .chars()
                .next_back()
                .map_or(true, |prev| !(prev.is_ascii_alphanumeric() || prev == '_'));
            let token_len = chars
                .find(|c: char| !(c.is_ascii_alphanumeric() || c == '-' || c == '_'))
                .unwrap_or(chars.len());
            if at_token_boundary && token_len >= 10 {
                redacted.push_str("[REDACTED]");
                chars = &chars[token_len..];
                continue;
            }
        }
        let ch = chars.chars().next().unwrap();
        redacted.push(ch);
        chars = &chars[ch.len_utf8()..];
    }
    redacted
}

fn build_headers_with_secret(
    extra_headers: Option<&HashMap<String, String>>,
    secret: Option<&Zeroizing<String>>,
) -> Result<HeaderMap, String> {
    let mut header_map = HeaderMap::new();
    header_map.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));

    if let Some(extra) = extra_headers {
        for (k, v) in extra {
            if secret.is_some() && k.eq_ignore_ascii_case("authorization") {
                return Err(
                    "Manual Authorization header overrides are not allowed when using secretRef."
                        .to_string(),
                );
            }
            let name = HeaderName::from_bytes(k.as_bytes())
                .map_err(|_| format!("Invalid header '{k}'."))?;
            let val = HeaderValue::from_str(v)
                .map_err(|_| format!("Invalid value for header '{k}'."))?;
            header_map.insert(name, val);
        }
    }

    if let Some(sec) = secret {
        let auth_string = Zeroizing::new(format!("Bearer {}", sec.trim()));
        let auth_val = HeaderValue::from_str(&auth_string)
            .map_err(|_| "API key contains invalid HTTP header characters.".to_string())?;
        header_map.insert(AUTHORIZATION, auth_val);
    }

    Ok(header_map)
}

async fn execute_json_request_inner(
    url: reqwest::Url,
    method: reqwest::Method,
    headers: HeaderMap,
    body: Option<String>,
    timeout: Duration,
    secret_for_redaction: Option<&str>,
    mut cancel_rx: Option<watch::Receiver<bool>>,
) -> Result<HttpJsonResponse, String> {
    if is_cancelled(&cancel_rx) {
        return Err(format_pre_dispatch_cancel(
            "Stopped the HTTP request before network dispatch.",
        ));
    }

    let secrets: Vec<&str> = secret_for_redaction.into_iter().collect();
    // M1 baseline: block redirects on authenticated API HTTP requests so credentials cannot
    // cross binding boundaries via 3xx redirects.
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(timeout)
        .build()
        .map_err(|e| sanitize_error_text(&format!("Could not initialize the HTTP client: {e}"), &secrets))?;

    let mut req = client.request(method, url).headers(headers);
    if let Some(b) = body {
        req = req.body(b);
    }

    if is_cancelled(&cancel_rx) {
        return Err(format_pre_dispatch_cancel(
            "Stopped the HTTP request before network dispatch.",
        ));
    }

    let resp = tokio::select! {
        _ = wait_for_cancel(&mut cancel_rx) => {
            return Err(format_post_dispatch_cancel(
                "Stopped the HTTP request while awaiting a response; the provider may continue processing.",
            ));
        }
        res = req.send() => {
            res.map_err(|e| sanitize_error_text(&format!("Could not connect to the endpoint: {e}"), &secrets))?
        }
    };
    let status = resp.status();
    if status.is_redirection() {
        return Err(format!(
            "Blocked HTTP redirect {} at the native boundary to protect credential binding.",
            status.as_u16()
        ));
    }

    let status_code = status.as_u16();
    let is_error = status_code >= 400;
    let raw_body = read_bounded_response_text(
        resp,
        if is_error {
            MAX_HTTP_ERROR_BODY_BYTES
        } else {
            MAX_API_HTTP_RESPONSE_BYTES
        },
        is_error,
        &mut cancel_rx,
        "Stopped while reading the HTTP response; the provider may continue processing.",
        "Could not read the endpoint response",
        &secrets,
    )
    .await?;
    let safe_body = if is_error {
        sanitize_error_text(&raw_body, &secrets)
    } else {
        raw_body
    };

    Ok(HttpJsonResponse {
        status: status_code,
        body: safe_body,
    })
}

async fn execute_stream_request_inner<F>(
    url: reqwest::Url,
    method: reqwest::Method,
    headers: HeaderMap,
    body: Option<String>,
    timeout: Duration,
    secret_for_redaction: Option<&str>,
    mut cancel_rx: Option<watch::Receiver<bool>>,
    mut on_line: F,
) -> Result<HttpJsonResponse, String>
where
    F: FnMut(String),
{
    if is_cancelled(&cancel_rx) {
        return Err(format_pre_dispatch_cancel(
            "Stopped the HTTP stream request before network dispatch.",
        ));
    }

    let secrets: Vec<&str> = secret_for_redaction.into_iter().collect();
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(20))
        .timeout(timeout)
        .build()
        .map_err(|e| sanitize_error_text(&format!("Could not initialize the HTTP stream client: {e}"), &secrets))?;

    let mut req = client.request(method, url).headers(headers);
    if let Some(b) = body {
        req = req.body(b);
    }

    if is_cancelled(&cancel_rx) {
        return Err(format_pre_dispatch_cancel(
            "Stopped the HTTP stream request before network dispatch.",
        ));
    }

    let resp = tokio::select! {
        _ = wait_for_cancel(&mut cancel_rx) => {
            return Err(format_post_dispatch_cancel(
                "Stopped the HTTP stream request during submission; the provider may continue processing.",
            ));
        }
        res = req.send() => {
            res.map_err(|e| sanitize_error_text(&format!("Could not connect the stream to the endpoint: {e}"), &secrets))?
        }
    };
    let status = resp.status();
    if status.is_redirection() {
        return Err(format!(
            "Blocked HTTP redirect {} in the stream to protect credential binding.",
            status.as_u16()
        ));
    }

    let status_code = status.as_u16();
    if status_code >= 400 {
        let err_body = match read_bounded_response_text(
            resp,
            MAX_HTTP_ERROR_BODY_BYTES,
            true,
            &mut cancel_rx,
            "Stopped while reading the stream error response; the provider may continue processing.",
            "Could not read the stream error response",
            &secrets,
        )
        .await
        {
            Ok(body) => body,
            Err(err) if is_cancelled(&cancel_rx) => return Err(err),
            Err(_) => String::new(),
        };
        return Ok(HttpJsonResponse {
            status: status_code,
            body: sanitize_error_text(&err_body, &secrets),
        });
    }

    let mut stream = resp.bytes_stream();
    let mut buffer: Vec<u8> = Vec::new();

    fn strip_trailing_cr(mut bytes: &[u8]) -> &[u8] {
        while let Some(rest) = bytes.strip_suffix(b"\r") {
            bytes = rest;
        }
        bytes
    }

    loop {
        let next_chunk = tokio::select! {
            biased;
            _ = wait_for_cancel(&mut cancel_rx) => {
                return Err(format_post_dispatch_cancel(
                    "Stopped the HTTP stream by user request; the provider may continue processing.",
                ));
            }
            chunk = stream.next() => chunk,
        };

        let Some(chunk_res) = next_chunk else {
            break;
        };

        let chunk = chunk_res
            .map_err(|e| sanitize_error_text(&format!("Could not receive stream data: {e}"), &secrets))?;
        let mut slice = chunk.as_ref();

        while let Some(nl_pos) = slice.iter().position(|&b| b == b'\n') {
            if is_cancelled(&cancel_rx) {
                return Err(format_post_dispatch_cancel(
                    "Stopped the HTTP stream by user request; the provider may continue processing.",
                ));
            }
            let seg = &slice[..nl_pos];
            if buffer.len().saturating_add(seg.len()) > MAX_STREAM_LINE_BYTES {
                return Err(format!(
                    "HTTP stream line exceeded maximum buffered size ({MAX_STREAM_LINE_BYTES} bytes)."
                ));
            }
            let line = if buffer.is_empty() {
                String::from_utf8_lossy(strip_trailing_cr(seg)).into_owned()
            } else {
                buffer.extend_from_slice(seg);
                let decoded = String::from_utf8_lossy(strip_trailing_cr(&buffer)).into_owned();
                buffer.clear();
                decoded
            };
            on_line(line);
            slice = &slice[nl_pos + 1..];
        }

        if !slice.is_empty() {
            if buffer.len().saturating_add(slice.len()) > MAX_STREAM_LINE_BYTES {
                return Err(format!(
                    "HTTP stream line exceeded maximum buffered size ({MAX_STREAM_LINE_BYTES} bytes)."
                ));
            }
            buffer.extend_from_slice(slice);
        }
    }

    if !buffer.is_empty() && !is_cancelled(&cancel_rx) {
        let decoded = String::from_utf8_lossy(strip_trailing_cr(&buffer));
        if !decoded.trim().is_empty() {
            on_line(decoded.into_owned());
        }
    }

    Ok(HttpJsonResponse {
        status: status_code,
        body: String::new(),
    })
}

fn resolve_bound_secret(
    app: &AppHandle,
    payload: &HttpRequestPayload,
    url: &reqwest::Url,
) -> Result<Option<Zeroizing<String>>, String> {
    match payload.secret_ref.as_deref().map(str::trim) {
        Some(secret_ref) if !secret_ref.is_empty() => {
            verify_profile_endpoint_binding(app, payload.profile_id.as_deref(), secret_ref, url)?;
            resolve_secret_internal(secret_ref)
        }
        _ => Ok(None),
    }
}

#[tauri::command]
pub async fn http_json_request(
    app: AppHandle,
    active_requests: State<'_, ActiveRequests>,
    request_id: Option<String>,
    payload: HttpRequestPayload,
) -> Result<HttpJsonResponse, String> {
    let _guard = request_id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(|id| active_requests.register(id));
    let cancel_rx = _guard.as_ref().map(|g| g.receiver());

    if is_cancelled(&cancel_rx) {
        return Err(format_pre_dispatch_cancel(
            "Stopped the HTTP request before network dispatch.",
        ));
    }

    let url = validate_endpoint_url(&payload.url)?;
    let secret = resolve_bound_secret(&app, &payload, &url)?;
    let headers = build_headers_with_secret(payload.headers.as_ref(), secret.as_ref())?;
    let timeout = Duration::from_secs(payload.timeout_secs.unwrap_or(90).clamp(5, 300));
    let method = reqwest::Method::from_bytes(payload.method.to_ascii_uppercase().as_bytes())
        .map_err(|_| "Invalid HTTP method.".to_string())?;

    execute_json_request_inner(
        url,
        method,
        headers,
        payload.body,
        timeout,
        secret.as_deref().map(String::as_str),
        cancel_rx,
    )
    .await
}

#[tauri::command]
pub async fn http_stream_request(
    app: AppHandle,
    active_requests: State<'_, ActiveRequests>,
    stream_id: String,
    payload: HttpRequestPayload,
) -> Result<HttpJsonResponse, String> {
    let _guard = active_requests.register(stream_id.clone());
    let cancel_rx = Some(_guard.receiver());

    if is_cancelled(&cancel_rx) {
        return Err(format_pre_dispatch_cancel(
            "Stopped the HTTP stream request before network dispatch.",
        ));
    }

    let url = validate_endpoint_url(&payload.url)?;
    let secret = resolve_bound_secret(&app, &payload, &url)?;
    let headers = build_headers_with_secret(payload.headers.as_ref(), secret.as_ref())?;
    let timeout = Duration::from_secs(payload.timeout_secs.unwrap_or(180).clamp(10, 600));
    let method = reqwest::Method::from_bytes(payload.method.to_ascii_uppercase().as_bytes())
        .map_err(|_| "Invalid HTTP method.".to_string())?;

    execute_stream_request_inner(
        url,
        method,
        headers,
        payload.body,
        timeout,
        secret.as_deref().map(String::as_str),
        cancel_rx,
        |line| {
            let _ = app.emit(
                "http-stream-line",
                StreamLineEvent {
                    stream_id: stream_id.clone(),
                    line,
                },
            );
        },
    )
    .await
}

pub fn is_blocked_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let oct = v4.octets();
            v4.is_loopback()
                || v4.is_private()
                || v4.is_link_local()
                || v4.is_broadcast()
                || v4.is_documentation()
                || v4.is_unspecified()
                || v4.is_multicast()
                // CGNAT 100.64.0.0/10
                || (oct[0] == 100 && (oct[1] & 0b1100_0000) == 64)
                // 0.0.0.0/8
                || oct[0] == 0
        }
        IpAddr::V6(v6) => {
            let seg = v6.segments();
            let embedded_v4_blocked = |hi: u16, lo: u16| -> bool {
                let v4 = Ipv4Addr::new(
                    (hi >> 8) as u8,
                    (hi & 0xff) as u8,
                    (lo >> 8) as u8,
                    (lo & 0xff) as u8,
                );
                is_blocked_ip(IpAddr::V4(v4))
            };
            // IPv4-compatible ::/96 (RFC 4291 deprecated)
            let is_v4_compat = seg[0..6] == [0, 0, 0, 0, 0, 0] && embedded_v4_blocked(seg[6], seg[7]);
            // NAT64 well-known prefix 64:ff9b::/96 (RFC 6052)
            let is_nat64 = seg[0] == 0x0064
                && seg[1] == 0xff9b
                && seg[2..6] == [0, 0, 0, 0]
                && embedded_v4_blocked(seg[6], seg[7]);
            // 6to4 prefix 2002::/16 (RFC 3056)
            let is_6to4 = seg[0] == 0x2002 && embedded_v4_blocked(seg[1], seg[2]);

            v6.is_loopback()
                || v6.is_unspecified()
                || v6.is_multicast()
                // Unique local fc00::/7
                || (seg[0] & 0xfe00) == 0xfc00
                // Link-local fe80::/10
                || (seg[0] & 0xffc0) == 0xfe80
                // IPv4-mapped ::ffff:0:0/96 -> check mapped IPv4
                || v6.to_ipv4_mapped().map(|v4| is_blocked_ip(IpAddr::V4(v4))).unwrap_or(false)
                || is_v4_compat
                || is_nat64
                || is_6to4
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum ValidatedPublicTarget {
    LiteralIp(IpAddr),
    PinnedDomain {
        host: String,
        addrs: Vec<SocketAddr>,
    },
}

struct PinnedDnsResolver {
    expected_host: Option<String>,
    approved_addrs: Vec<SocketAddr>,
}

impl PinnedDnsResolver {
    fn for_host(expected_host: String, approved_addrs: Vec<SocketAddr>) -> Self {
        Self {
            expected_host: Some(expected_host),
            approved_addrs,
        }
    }

    fn deny_all() -> Self {
        Self {
            expected_host: None,
            approved_addrs: Vec::new(),
        }
    }
}

impl reqwest::dns::Resolve for PinnedDnsResolver {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        let req_host = name.as_str().trim_end_matches('.').to_ascii_lowercase();
        let allowed = self.expected_host.as_deref().is_some_and(|expected| {
            !self.approved_addrs.is_empty()
                && expected.trim_end_matches('.').eq_ignore_ascii_case(&req_host)
        });
        let addrs = if allowed {
            Some(self.approved_addrs.clone())
        } else {
            None
        };

        Box::pin(async move {
            match addrs {
                Some(list) => Ok(Box::new(list.into_iter()) as reqwest::dns::Addrs),
                None => Err(Box::new(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    format!(
                        "Refused DNS resolution that does not match the validated destination for '{req_host}'."
                    ),
                )) as Box<dyn std::error::Error + Send + Sync>),
            }
        })
    }
}

async fn resolve_public_target_with_lookup<IpCheck, Lookup, LookupFut>(
    url: &reqwest::Url,
    is_blocked: &IpCheck,
    lookup: &mut Lookup,
) -> Result<ValidatedPublicTarget, String>
where
    IpCheck: Fn(IpAddr) -> bool,
    Lookup: FnMut(String, u16) -> LookupFut,
    LookupFut: Future<Output = Result<Vec<SocketAddr>, String>>,
{
    match url.scheme() {
        "http" | "https" => {}
        _ => return Err("Only http/https URLs are allowed.".to_string()),
    }
    let host = url
        .host_str()
        .ok_or_else(|| "URL has no hostname.".to_string())?;
    let unbracketed = host.trim_matches(|c| c == '[' || c == ']');
    if let Ok(ip) = unbracketed.parse::<IpAddr>() {
        if is_blocked(ip) {
            return Err("Blocked access to an internal/private IP address (SSRF guard).".to_string());
        }
        return Ok(ValidatedPublicTarget::LiteralIp(ip));
    }

    let lower = host.trim_end_matches('.').to_ascii_lowercase();
    if lower.is_empty() || lower == "localhost" || lower.ends_with(".localhost") || lower.ends_with(".local") {
        return Err("Blocked access to an internal address (SSRF guard).".to_string());
    }

    let port = url.port_or_known_default().unwrap_or(443);
    let addrs = lookup(host.to_string(), port).await?;
    if addrs.is_empty() {
        return Err(format!("No DNS records found for '{host}'."));
    }
    for addr in &addrs {
        if is_blocked(addr.ip()) {
            return Err(format!(
                "Blocked '{host}' because it resolves to an internal/private IP address (SSRF guard)."
            ));
        }
    }

    Ok(ValidatedPublicTarget::PinnedDomain {
        host: host.to_string(),
        addrs,
    })
}

fn build_pinned_safe_fetch_client(
    target: &ValidatedPublicTarget,
    timeout: Duration,
) -> Result<reqwest::Client, String> {
    let resolver = match target {
        ValidatedPublicTarget::LiteralIp(_) => PinnedDnsResolver::deny_all(),
        ValidatedPublicTarget::PinnedDomain { host, addrs } => {
            PinnedDnsResolver::for_host(host.clone(), addrs.clone())
        }
    };

    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy()
        .dns_resolver(Arc::new(resolver))
        .connect_timeout(Duration::from_secs(8))
        .timeout(timeout)
        .build()
        .map_err(|e| format!("Could not initialize the page fetcher: {e}"))
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SafeFetchResult {
    pub final_url: String,
    pub status: u16,
    pub content_type: String,
    pub body: String,
    pub truncated: bool,
    /// Bytes of the body that were received, before decoding.
    pub received_bytes: usize,
    /// Content-Length announced by the server, when it announced one. Lets the app show how much
    /// of a truncated page was read.
    pub total_bytes: Option<u64>,
}

#[tauri::command]
pub async fn safe_fetch_web_page(
    active_requests: State<'_, ActiveRequests>,
    request_id: Option<String>,
    url: String,
    timeout_secs: Option<u64>,
    browser_like: Option<bool>,
    max_bytes: Option<usize>,
    allow_pdf: Option<bool>,
) -> Result<SafeFetchResult, String> {
    let _guard = request_id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(|id| active_requests.register(id));
    let cancel_rx = _guard.as_ref().map(|g| g.receiver());
    let opts = SafeFetchOptions {
        browser_like: browser_like.unwrap_or(false),
        max_bytes: max_bytes
            .unwrap_or(MAX_SAFE_FETCH_BYTES)
            .clamp(64 * 1024, MAX_READER_FETCH_BYTES),
        allow_pdf: allow_pdf.unwrap_or(false),
    };

    safe_fetch_web_page_with(
        &url,
        timeout_secs,
        cancel_rx,
        is_blocked_ip,
        |host, port| async move {
            tokio::net::lookup_host((host.as_str(), port))
                .await
                .map(|iter| iter.collect::<Vec<_>>())
                .map_err(|e| format!("Could not resolve DNS for '{host}': {e}"))
        },
        opts,
    )
    .await
}

#[cfg(test)]
async fn safe_fetch_web_page_inner<IpCheck, Lookup, LookupFut>(
    url: &str,
    timeout_secs: Option<u64>,
    cancel_rx: Option<watch::Receiver<bool>>,
    is_blocked: IpCheck,
    lookup: Lookup,
) -> Result<SafeFetchResult, String>
where
    IpCheck: Fn(IpAddr) -> bool,
    Lookup: FnMut(String, u16) -> LookupFut,
    LookupFut: Future<Output = Result<Vec<SocketAddr>, String>>,
{
    safe_fetch_web_page_with(url, timeout_secs, cancel_rx, is_blocked, lookup, SafeFetchOptions::default()).await
}

async fn safe_fetch_web_page_with<IpCheck, Lookup, LookupFut>(
    url: &str,
    timeout_secs: Option<u64>,
    mut cancel_rx: Option<watch::Receiver<bool>>,
    is_blocked: IpCheck,
    mut lookup: Lookup,
    opts: SafeFetchOptions,
) -> Result<SafeFetchResult, String>
where
    IpCheck: Fn(IpAddr) -> bool,
    Lookup: FnMut(String, u16) -> LookupFut,
    LookupFut: Future<Output = Result<Vec<SocketAddr>, String>>,
{
    if is_cancelled(&cancel_rx) {
        return Err(format_pre_dispatch_cancel(
            "Stopped the web page fetch before network dispatch.",
        ));
    }

    let mut current = reqwest::Url::parse(url.trim())
        .map_err(|e| format!("Invalid URL: {e}"))?;
    let timeout = Duration::from_secs(timeout_secs.unwrap_or(12).clamp(3, 30));
    // One READ budget covers DNS, every redirect, and the response body.
    let deadline = tokio::time::Instant::now() + timeout;

    for hop in 0..=MAX_SAFE_REDIRECTS {
        if is_cancelled(&cancel_rx) {
            return Err(if hop == 0 {
                format_pre_dispatch_cancel("Stopped the web page fetch before network dispatch.")
            } else {
                format_post_dispatch_cancel("Stopped the web page fetch between redirects.")
            });
        }

        let target = tokio::select! {
            biased;
            _ = wait_for_cancel(&mut cancel_rx) => {
                return Err(if hop == 0 {
                    format_pre_dispatch_cancel("Stopped the web page fetch before network dispatch.")
                } else {
                    format_post_dispatch_cancel("Stopped the web page fetch between redirects.")
                });
            }
            _ = tokio::time::sleep_until(deadline) => {
                return Err("Web page fetch timed out (READ timeout).".into());
            }
            result = resolve_public_target_with_lookup(&current, &is_blocked, &mut lookup) => result?,
        };

        if is_cancelled(&cancel_rx) {
            return Err(if hop == 0 {
                format_pre_dispatch_cancel("Stopped the web page fetch before network dispatch.")
            } else {
                format_post_dispatch_cancel("Stopped the web page fetch between redirects.")
            });
        }

        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            return Err("Web page fetch timed out (READ timeout).".into());
        }
        let client = build_pinned_safe_fetch_client(&target, remaining)?;
        let req = if opts.browser_like {
            client
                .get(current.clone())
                .header(USER_AGENT, HeaderValue::from_static(BROWSER_USER_AGENT))
                .header(
                    ACCEPT,
                    HeaderValue::from_static(
                        "text/html,application/xhtml+xml,application/xml;q=0.9,application/pdf;q=0.9,*/*;q=0.8",
                    ),
                )
                .header(
                    reqwest::header::ACCEPT_LANGUAGE,
                    HeaderValue::from_static("en-US,en;q=0.9,vi;q=0.8"),
                )
        } else {
            client
                .get(current.clone())
                .header(
                    USER_AGENT,
                    HeaderValue::from_static("CentralHubAIS/2.0 (Personal Research Client)"),
                )
                .header(
                    ACCEPT,
                    HeaderValue::from_static(if opts.allow_pdf {
                        "text/html,application/xhtml+xml,text/plain;q=0.9,application/pdf;q=0.8,*/*;q=0.1"
                    } else {
                        "text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.1"
                    }),
                )
        };

        let resp = tokio::select! {
            biased;
            _ = wait_for_cancel(&mut cancel_rx) => {
                return Err(format_post_dispatch_cancel(
                    "Stopped the active web page fetch; the server connection may continue.",
                ));
            }
            _ = tokio::time::sleep_until(deadline) => {
                return Err("Web page fetch timed out (READ timeout).".into());
            }
            res = req.send() => {
                res.map_err(|e| format!("Could not fetch page '{}': {e}", current))?
            }
        };

        let status = resp.status();
        if status.is_redirection() {
            let loc = resp
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|v| v.to_str().ok())
                .ok_or_else(|| "Redirect response is missing the Location header.".to_string())?;
            current = current
                .join(loc)
                .map_err(|e| format!("Invalid redirect URL: {e}"))?;
            continue;
        }

        let status_code = status.as_u16();
        let content_type = resp
            .headers()
            .get(CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_string();

        if status_code >= 400 {
            return Err(format!("HTTP {status_code} while fetching '{}'", current));
        }

        let is_pdf = opts.allow_pdf && is_pdf_response(&content_type, &current);
        if !is_pdf && !is_supported_read_content_type(&content_type) {
            let shown = if content_type.trim().is_empty() {
                "<missing>"
            } else {
                content_type.as_str()
            };
            return Err(format!("Unsupported content type: {shown}"));
        }

        let total_bytes = resp.content_length();
        let mut buf: Vec<u8> = Vec::new();
        let mut truncated = false;
        let mut stream = resp.bytes_stream();
        loop {
            let next_chunk = tokio::select! {
                biased;
                _ = wait_for_cancel(&mut cancel_rx) => {
                    return Err(format_post_dispatch_cancel(
                        "Stopped reading the web page content.",
                    ));
                }
                _ = tokio::time::sleep_until(deadline) => {
                    return Err("Web page fetch timed out (READ timeout).".into());
                }
                chunk = stream.next() => chunk,
            };
            let Some(chunk_res) = next_chunk else {
                break;
            };
            let chunk = chunk_res.map_err(|e| format!("Could not read the web page stream: {e}"))?;
            if buf.len() + chunk.len() > opts.max_bytes {
                let remaining = opts.max_bytes.saturating_sub(buf.len());
                buf.extend_from_slice(&chunk[..remaining]);
                truncated = true;
                break;
            }
            buf.extend_from_slice(&chunk);
        }

        let received_bytes = buf.len();
        if is_pdf {
            if truncated {
                return Err(format!(
                    "The PDF is larger than {} MB and was not read; a cut PDF cannot be parsed.",
                    opts.max_bytes / (1024 * 1024)
                ));
            }
            let time_left = deadline.saturating_duration_since(tokio::time::Instant::now());
            let text = extract_pdf_text(buf, time_left.max(Duration::from_secs(5))).await?;
            return Ok(SafeFetchResult {
                final_url: current.to_string(),
                status: status_code,
                content_type: "application/pdf".into(),
                body: text,
                truncated: false,
                received_bytes,
                total_bytes,
            });
        }
        let body = decode_page_body(&buf, &content_type);
        return Ok(SafeFetchResult {
            final_url: current.to_string(),
            status: status_code,
            content_type,
            body,
            truncated,
            received_bytes,
            total_bytes,
        });
    }

    Err(format!("Exceeded the limit of {MAX_SAFE_REDIRECTS} redirects."))
}

#[tauri::command]
pub async fn brave_web_search(
    active_requests: State<'_, ActiveRequests>,
    request_id: Option<String>,
    query: String,
    count: Option<u8>,
    secret_ref: Option<String>,
) -> Result<HttpJsonResponse, String> {
    let _guard = request_id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(|id| active_requests.register(id));
    let cancel_rx = _guard.as_ref().map(|g| g.receiver());

    if is_cancelled(&cancel_rx) {
        return Err(format_pre_dispatch_cancel(
            "Stopped the Brave Search query before network dispatch.",
        ));
    }

    let q = query.trim();
    if q.is_empty() {
        return Err("Brave Search query is empty.".to_string());
    }
    let key_ref = secret_ref.unwrap_or_else(|| "ais:brave".to_string());
    let api_key = resolve_secret_internal(&key_ref)?
        .ok_or_else(|| "Brave Search API key is not configured in Windows Credential Manager.".to_string())?;

    let n = count.unwrap_or(8).clamp(1, 20);
    brave_web_search_inner(
        "https://api.search.brave.com/res/v1/web/search",
        &api_key,
        q,
        n.into(),
        cancel_rx,
        MAX_API_HTTP_RESPONSE_BYTES,
    )
    .await
}

async fn brave_web_search_inner(
    endpoint: &str,
    api_key: &str,
    q: &str,
    n: usize,
    mut cancel_rx: Option<watch::Receiver<bool>>,
    max_response_bytes: usize,
) -> Result<HttpJsonResponse, String> {
    let secrets = [api_key.trim()];
    let mut url = reqwest::Url::parse(endpoint)
        .map_err(|_| "Invalid Brave URL.".to_string())?;
    url.query_pairs_mut()
        .append_pair("q", q)
        .append_pair("count", &n.to_string());

    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(20))
        .build()
        .map_err(|e| sanitize_error_text(&format!("Could not initialize the Brave client: {e}"), &secrets))?;

    let token_hdr = HeaderValue::from_str(api_key.trim())
        .map_err(|_| "Brave API key contains invalid characters.".to_string())?;

    if is_cancelled(&cancel_rx) {
        return Err(format_pre_dispatch_cancel(
            "Stopped the Brave Search query before network dispatch.",
        ));
    }

    let req = client
        .get(url)
        .header("X-Subscription-Token", token_hdr)
        .header(ACCEPT, HeaderValue::from_static("application/json"));

    let resp = tokio::select! {
        _ = wait_for_cancel(&mut cancel_rx) => {
            return Err(format_post_dispatch_cancel(
                "Stopped the Brave Search query during submission; the server may continue processing.",
            ));
        }
        res = req.send() => {
            res.map_err(|e| sanitize_error_text(&format!("Could not connect to Brave Search API: {e}"), &secrets))?
        }
    };

    let status = resp.status();
    if status.is_redirection() {
        return Err(format!(
            "Blocked HTTP redirect {} from Brave Search API to protect credentials.",
            status.as_u16()
        ));
    }

    let status_code = status.as_u16();
    let is_error = status_code >= 400;
    let raw_body = read_bounded_response_text(
        resp,
        if is_error {
            MAX_HTTP_ERROR_BODY_BYTES
        } else {
            max_response_bytes
        },
        is_error,
        &mut cancel_rx,
        "Stopped while reading the Brave Search API response.",
        "Could not read the Brave Search API response",
        &secrets,
    )
    .await?;
    let body = if is_error {
        sanitize_error_text(&raw_body, &secrets)
    } else {
        raw_body
    };

    Ok(HttpJsonResponse {
        status: status_code,
        body,
    })
}

pub fn validate_external_browser_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Empty link.".to_string());
    }
    if trimmed.chars().any(|c| c.is_control()) {
        return Err("Link contains invalid control characters.".to_string());
    }
    let parsed = reqwest::Url::parse(trimmed)
        .map_err(|_| "Invalid link URL.".to_string())?;
    match parsed.scheme() {
        "http" | "https" => {}
        other => {
            return Err(format!(
                "Refused unsafe protocol '{other}:' (only http:// and https:// are allowed)."
            ));
        }
    }
    if parsed.host_str().map(str::trim).unwrap_or("").is_empty() {
        return Err("Link has no valid hostname.".to_string());
    }
    Ok(parsed.to_string())
}

#[cfg(target_os = "windows")]
fn open_url_in_default_browser(canonical_url: &str) -> Result<(), String> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use std::ptr;

    #[link(name = "shell32")]
    extern "system" {
        fn ShellExecuteW(
            hwnd: *mut core::ffi::c_void,
            lp_operation: *const u16,
            lp_file: *const u16,
            lp_parameters: *const u16,
            lp_directory: *const u16,
            n_show_cmd: i32,
        ) -> isize;
    }

    const SW_SHOWNORMAL: i32 = 1;
    let op_wide: Vec<u16> = OsStr::new("open").encode_wide().chain(Some(0)).collect();
    let url_wide: Vec<u16> = OsStr::new(canonical_url)
        .encode_wide()
        .chain(Some(0))
        .collect();

    // Direct Win32 ShellExecuteW on a validated http/https URL — no cmd.exe or shell parsing.
    let result = unsafe {
        ShellExecuteW(
            ptr::null_mut(),
            op_wide.as_ptr(),
            url_wide.as_ptr(),
            ptr::null(),
            ptr::null(),
            SW_SHOWNORMAL,
        )
    };
    if result <= 32 {
        return Err(format!(
            "Could not open the link in the default browser (Windows code {result})."
        ));
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn open_url_in_default_browser(canonical_url: &str) -> Result<(), String> {
    std::process::Command::new("open")
        .arg(canonical_url)
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("Could not open the default browser: {e}"))
}

#[cfg(all(unix, not(target_os = "macos")))]
fn open_url_in_default_browser(canonical_url: &str) -> Result<(), String> {
    std::process::Command::new("xdg-open")
        .arg(canonical_url)
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("Could not open the default browser: {e}"))
}

#[tauri::command]
pub fn open_external_url(url: String) -> Result<(), String> {
    let canonical = validate_external_browser_url(&url)?;
    open_url_in_default_browser(&canonical)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::{Ipv4Addr, Ipv6Addr};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    #[tokio::test]
    #[ignore = "Explicitly authorized, bounded initial-resolution API verification only"]
    async fn live_initial_resolution_api_request() {
        let input = std::path::PathBuf::from(std::env::var("CENTRAL_HUB_API_REQUEST").unwrap());
        let input = input.canonicalize().unwrap();
        assert!(input.starts_with(std::env::temp_dir().canonicalize().unwrap()));
        let settings_path = std::path::PathBuf::from(std::env::var("APPDATA").unwrap())
            .join("com.centralhub.app").join("settings.json");
        let settings = std::fs::read_to_string(settings_path).unwrap();
        let payload: HttpRequestPayload = serde_json::from_slice(&std::fs::read(&input).unwrap()).unwrap();
        let url = validate_endpoint_url(&payload.url).unwrap();
        let secret_ref = payload.secret_ref.as_deref().unwrap();
        crate::storage::verify_profile_endpoint_binding_from_json(
            &settings, payload.profile_id.as_deref(), secret_ref, &url,
        ).unwrap();
        let secret = resolve_secret_internal(secret_ref).unwrap();
        let output = if payload.method == "PROBE" {
            serde_json::json!({ "credentialPresent": secret.is_some() })
        } else {
            assert_eq!(payload.method, "POST");
            assert!(secret.is_some(), "Configured credential missing");
            let headers = build_headers_with_secret(payload.headers.as_ref(), secret.as_ref()).unwrap();
            let result = execute_json_request_inner(
                url, reqwest::Method::POST, headers, payload.body,
                Duration::from_secs(payload.timeout_secs.unwrap_or(90).clamp(5, 300)),
                secret.as_deref().map(String::as_str), None,
            ).await;
            match result {
                Ok(value) => serde_json::json!({ "ok": true, "value": value }),
                Err(error) => serde_json::json!({ "ok": false, "error": error }),
            }
        };
        std::fs::write(input.with_extension("result.json"), serde_json::to_vec(&output).unwrap()).unwrap();
    }

    #[test]
    fn ssrf_guard_blocks_private_loopback_and_link_local_ips() {
        assert!(is_blocked_ip(IpAddr::V4(Ipv4Addr::new(127, 0, 0, 1))));
        assert!(is_blocked_ip(IpAddr::V4(Ipv4Addr::new(10, 0, 0, 5))));
        assert!(is_blocked_ip(IpAddr::V4(Ipv4Addr::new(172, 16, 0, 1))));
        assert!(is_blocked_ip(IpAddr::V4(Ipv4Addr::new(192, 168, 1, 1))));
        assert!(is_blocked_ip(IpAddr::V4(Ipv4Addr::new(169, 254, 169, 254))));
        assert!(is_blocked_ip(IpAddr::V4(Ipv4Addr::new(100, 64, 0, 1))));
        assert!(is_blocked_ip(IpAddr::V4(Ipv4Addr::new(0, 0, 0, 0))));
        assert!(is_blocked_ip(IpAddr::V4(Ipv4Addr::new(0, 1, 2, 3))));
        assert!(is_blocked_ip(IpAddr::V6(Ipv6Addr::LOCALHOST)));
        assert!(is_blocked_ip(IpAddr::V6("fe80::1".parse().unwrap())));
        assert!(is_blocked_ip(IpAddr::V6("fc00::1".parse().unwrap())));
        assert!(is_blocked_ip(IpAddr::V6("fd00::1".parse().unwrap())));
        assert!(is_blocked_ip(IpAddr::V6("::ffff:127.0.0.1".parse().unwrap())));
        assert!(is_blocked_ip(IpAddr::V6("::ffff:10.0.0.1".parse().unwrap())));

        assert!(!is_blocked_ip(IpAddr::V4(Ipv4Addr::new(1, 1, 1, 1))));
        assert!(!is_blocked_ip(IpAddr::V4(Ipv4Addr::new(93, 184, 216, 34))));
        assert!(!is_blocked_ip(IpAddr::V6("2606:4700:4700::1111".parse().unwrap())));
    }

    #[test]
    fn endpoint_validation_enforces_https_except_loopback() {
        assert!(validate_endpoint_url("https://api.openai.com/v1/models").is_ok());
        assert!(validate_endpoint_url("http://127.0.0.1:11434/v1/chat/completions").is_ok());
        assert!(validate_endpoint_url("http://localhost:8080/v1/models").is_ok());
        assert!(validate_endpoint_url("http://[::1]:8080/v1/models").is_ok());
        assert!(validate_endpoint_url("http://api.openai.com/v1/models").is_err());
        assert!(validate_endpoint_url("file:///etc/passwd").is_err());
    }

    #[test]
    fn sanitizes_exact_secrets_bearer_and_sk_tokens() {
        let secret = "my-super-secret-value-999";
        let synthetic_sk = concat!("sk", "-demo-1234567890abcdef");
        let raw = format!(
            "Upstream rejected Bearer {secret} and key {synthetic_sk} in header"
        );
        let clean = sanitize_error_text(&raw, &[secret]);
        assert!(!clean.contains(secret));
        assert!(!clean.contains(synthetic_sk));
        assert!(clean.contains("[REDACTED]"));
    }

    #[tokio::test]
    async fn loopback_blocks_307_redirect_and_sanitizes_error_body() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let server = tokio::spawn(async move {
            // Request 1: 307 cross-origin redirect
            if let Ok((mut sock, _)) = listener.accept().await {
                let mut buf = [0u8; 2048];
                let _ = sock.read(&mut buf).await;
                let resp = "HTTP/1.1 307 Temporary Redirect\r\nLocation: https://evil.example/steal\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
                let _ = sock.write_all(resp.as_bytes()).await;
            }
            // Request 2: 401 echoing secret back in body
            if let Ok((mut sock, _)) = listener.accept().await {
                let mut buf = [0u8; 2048];
                let _ = sock.read(&mut buf).await;
                let body = r#"{"error":{"message":"Invalid token Bearer topsecret-xyz-123"}}"#;
                let resp = format!(
                    "HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = sock.write_all(resp.as_bytes()).await;
            }
        });

        let secret = Zeroizing::new("topsecret-xyz-123".to_string());
        let url = reqwest::Url::parse(&format!("http://{addr}/v1/chat/completions")).unwrap();

        let headers1 = build_headers_with_secret(None, Some(&secret)).unwrap();
        let err = execute_json_request_inner(
            url.clone(),
            reqwest::Method::POST,
            headers1,
            Some("{}".to_string()),
            Duration::from_secs(5),
            Some(secret.as_str()),
            None,
        )
        .await
        .unwrap_err();
        assert!(err.contains("307"));
        assert!(!err.contains("topsecret-xyz-123"));

        let headers2 = build_headers_with_secret(None, Some(&secret)).unwrap();
        let resp2 = execute_json_request_inner(
            url,
            reqwest::Method::POST,
            headers2,
            Some("{}".to_string()),
            Duration::from_secs(5),
            Some(secret.as_str()),
            None,
        )
        .await
        .unwrap();
        assert_eq!(resp2.status, 401);
        assert!(!resp2.body.contains("topsecret-xyz-123"));
        assert!(resp2.body.contains("[REDACTED]"));

        server.await.unwrap();
    }

    #[test]
    fn external_browser_url_allows_only_http_and_https() {
        assert_eq!(
            validate_external_browser_url("https://example.org/docs?a=1&b=2").unwrap(),
            "https://example.org/docs?a=1&b=2"
        );
        assert_eq!(
            validate_external_browser_url("http://127.0.0.1:8080/path").unwrap(),
            "http://127.0.0.1:8080/path"
        );
        assert!(validate_external_browser_url("javascript:alert(1)").is_err());
        assert!(validate_external_browser_url("file:///C:/Windows/System32/calc.exe").is_err());
        assert!(validate_external_browser_url("data:text/html,<h1>x</h1>").is_err());
        assert!(validate_external_browser_url("ms-msdt:/id").is_err());
        assert!(validate_external_browser_url("https://example.org/\r\ncmd").is_err());
        assert!(validate_external_browser_url("   ").is_err());
    }

    #[test]
    fn sanitizes_multibyte_utf8_vietnamese_errors_without_panicking() {
        let raw = "M4.2A Fixture lỗi giả lập lần 1 (bấm 'Thử lại' sẽ thành công). Lỗi kết nối với Bearer secret_token_99 và sk-abc1234567890xyz — xong.";
        let sanitized = sanitize_error_text(raw, &["secret_token_99"]);
        assert!(sanitized.contains("M4.2A Fixture lỗi giả lập lần 1"));
        assert!(sanitized.contains("Bearer [REDACTED]"));
        assert!(!sanitized.contains("secret_token_99"));
        assert!(!sanitized.contains("sk-abc1234567890xyz"));
    }

    #[tokio::test]
    async fn loopback_stream_returns_http_502_body_immediately() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let server = tokio::spawn(async move {
            if let Ok((mut sock, _)) = listener.accept().await {
                let mut buf = [0u8; 4096];
                let _ = sock.read(&mut buf).await;
                let body = r#"{"error":{"message":"M4.2A Fixture lỗi giả lập lần 1 (bấm 'Thử lại' sẽ thành công)."}}"#;
                let resp = format!(
                    "HTTP/1.1 502 Bad Gateway\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = sock.write_all(resp.as_bytes()).await;
            }
        });

        let url = reqwest::Url::parse(&format!("http://{addr}/v1/chat/completions")).unwrap();
        let headers = build_headers_with_secret(None, None).unwrap();
        let resp = execute_stream_request_inner(
            url,
            reqwest::Method::POST,
            headers,
            Some(r#"{"stream":true}"#.to_string()),
            Duration::from_secs(5),
            None,
            None,
            |_line| {},
        )
        .await
        .unwrap();

        assert_eq!(resp.status, 502);
        assert!(resp.body.contains("M4.2A Fixture lỗi giả lập lần 1"));
        server.await.unwrap();
    }

    #[tokio::test]
    async fn loopback_json_cancellation_stops_promptly_after_server_hit_and_cleans_registry() {
        use std::sync::{
            atomic::{AtomicBool, Ordering},
            Arc,
        };

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server_hit = Arc::new(AtomicBool::new(false));
        let server_hit_clone = server_hit.clone();
        let (hit_tx, hit_rx) = tokio::sync::oneshot::channel::<()>();

        let server = tokio::spawn(async move {
            if let Ok((mut sock, _)) = listener.accept().await {
                let mut buf = [0u8; 4096];
                let _ = sock.read(&mut buf).await;
                server_hit_clone.store(true, Ordering::SeqCst);
                let _ = hit_tx.send(());
                // Hold connection open far longer than cancellation window
                tokio::time::sleep(Duration::from_secs(10)).await;
            }
        });

        let reg = ActiveRequests::new();
        let started = tokio::time::Instant::now();
        let err = {
            let guard = reg.register("http_json_cancel_test");
            let reg_cancel = reg.clone();
            tokio::spawn(async move {
                let _ = hit_rx.await;
                reg_cancel.cancel("http_json_cancel_test");
            });

            let url = reqwest::Url::parse(&format!("http://{addr}/v1/chat/completions")).unwrap();
            let headers = build_headers_with_secret(None, None).unwrap();
            execute_json_request_inner(
                url,
                reqwest::Method::POST,
                headers,
                Some("{}".to_string()),
                Duration::from_secs(15),
                None,
                Some(guard.receiver()),
            )
            .await
            .unwrap_err()
        };

        assert!(server_hit.load(Ordering::SeqCst));
        assert!(
            err.starts_with(crate::cancel_registry::CANCEL_POST_DISPATCH_PREFIX),
            "expected post-dispatch cancel prefix, got: {err}"
        );
        assert!(started.elapsed() < Duration::from_secs(2));
        assert_eq!(reg.active_count(), 0);
        server.abort();
    }

    #[tokio::test]
    async fn loopback_stream_cancellation_stops_emitting_and_cleans_registry() {
        use std::sync::{Arc, Mutex};

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let server = tokio::spawn(async move {
            if let Ok((mut sock, _)) = listener.accept().await {
                let mut buf = [0u8; 4096];
                let _ = sock.read(&mut buf).await;
                let header = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n";
                let _ = sock.write_all(header.as_bytes()).await;
                let _ = sock.write_all(b"data: chunk-1\n\n").await;
                let _ = sock.flush().await;
                tokio::time::sleep(Duration::from_millis(600)).await;
                let _ = sock.write_all(b"data: chunk-2-late\n\n").await;
                let _ = sock.flush().await;
                tokio::time::sleep(Duration::from_secs(5)).await;
            }
        });

        let reg = ActiveRequests::new();
        let seen = Arc::new(Mutex::new(Vec::<String>::new()));
        let seen_clone = seen.clone();
        let reg_cancel = reg.clone();

        let started = tokio::time::Instant::now();
        let err = {
            let guard = reg.register("stream_cancel_test");
            let url = reqwest::Url::parse(&format!("http://{addr}/v1/chat/completions")).unwrap();
            let headers = build_headers_with_secret(None, None).unwrap();
            execute_stream_request_inner(
                url,
                reqwest::Method::POST,
                headers,
                Some(r#"{"stream":true}"#.to_string()),
                Duration::from_secs(15),
                None,
                Some(guard.receiver()),
                move |line| {
                    if !line.is_empty() {
                        seen_clone.lock().unwrap().push(line);
                        // Trigger cancel immediately after first chunk arrives
                        reg_cancel.cancel("stream_cancel_test");
                    }
                },
            )
            .await
            .unwrap_err()
        };

        assert!(
            err.starts_with(crate::cancel_registry::CANCEL_POST_DISPATCH_PREFIX),
            "expected post-dispatch cancel prefix, got: {err}"
        );
        assert!(started.elapsed() < Duration::from_secs(2));
        let lines = seen.lock().unwrap().clone();
        assert_eq!(lines, vec!["data: chunk-1".to_string()]);
        assert_eq!(reg.active_count(), 0);
        server.abort();
    }

    #[tokio::test]
    async fn pre_dispatch_cancel_returns_not_executed_without_network() {
        let reg = ActiveRequests::new();
        reg.cancel("http_pre_cancel");
        let err = {
            let guard = reg.register("http_pre_cancel");
            let url = reqwest::Url::parse("http://127.0.0.1:1/never-called").unwrap();
            let headers = build_headers_with_secret(None, None).unwrap();
            execute_json_request_inner(
                url,
                reqwest::Method::POST,
                headers,
                Some("{}".to_string()),
                Duration::from_secs(5),
                None,
                Some(guard.receiver()),
            )
            .await
            .unwrap_err()
        };
        assert!(
            err.starts_with(crate::cancel_registry::CANCEL_PRE_DISPATCH_PREFIX),
            "expected pre-dispatch cancel prefix, got: {err}"
        );
        assert_eq!(reg.active_count(), 0);
    }

    #[tokio::test]
    async fn safe_fetch_validation_matrix_s1_to_s6() {
        use std::sync::{
            atomic::{AtomicUsize, Ordering},
            Arc,
        };

        // S1: public domain & literal public IP accepted
        let lookup_calls = Arc::new(AtomicUsize::new(0));
        let calls_clone = lookup_calls.clone();
        let pub_url = reqwest::Url::parse("https://example.com/article").unwrap();
        let target = resolve_public_target_with_lookup(
            &pub_url,
            &is_blocked_ip,
            &mut |_host, port| {
                calls_clone.fetch_add(1, Ordering::SeqCst);
                async move { Ok(vec![SocketAddr::new(IpAddr::V4(Ipv4Addr::new(93, 184, 216, 34)), port)]) }
            },
        )
        .await
        .unwrap();
        assert_eq!(
            target,
            ValidatedPublicTarget::PinnedDomain {
                host: "example.com".to_string(),
                addrs: vec![SocketAddr::new(IpAddr::V4(Ipv4Addr::new(93, 184, 216, 34)), 443)],
            }
        );
        assert_eq!(lookup_calls.load(Ordering::SeqCst), 1);

        let lit_calls = Arc::new(AtomicUsize::new(0));
        let lit_clone = lit_calls.clone();
        let lit_pub = reqwest::Url::parse("https://1.1.1.1/dns-query").unwrap();
        let lit_target = resolve_public_target_with_lookup(
            &lit_pub,
            &is_blocked_ip,
            &mut |_host, _port| {
                lit_clone.fetch_add(1, Ordering::SeqCst);
                async { panic!("literal public IP must not perform DNS lookup") }
            },
        )
        .await
        .unwrap();
        assert_eq!(
            lit_target,
            ValidatedPublicTarget::LiteralIp(IpAddr::V4(Ipv4Addr::new(1, 1, 1, 1)))
        );
        assert_eq!(lit_calls.load(Ordering::SeqCst), 0);

        // S2-S4: localhost, .localhost, .local, literal private IPv4 and IPv6 rejected without DNS lookup
        let blocked_urls = [
            "http://localhost/admin",
            "http://localhost./admin",
            "http://sub.localhost/admin",
            "http://printer.local/admin",
            "http://127.0.0.1/admin",
            "http://10.0.0.1/admin",
            "http://172.16.5.4/admin",
            "http://192.168.1.1/admin",
            "http://169.254.169.254/latest/meta-data/",
            "http://100.64.0.1/admin",
            "http://0.0.0.0/admin",
            "http://[::1]/admin",
            "http://[fc00::1]/admin",
            "http://[fe80::1]/admin",
            "http://[::ffff:127.0.0.1]/admin",
        ];
        for raw in blocked_urls {
            let parsed = reqwest::Url::parse(raw).unwrap();
            let res = resolve_public_target_with_lookup(&parsed, &is_blocked_ip, &mut |_h, _p| async {
                panic!("blocked literal/local target '{raw}' must fail before DNS lookup")
            })
            .await;
            assert!(res.is_err(), "expected SSRF rejection for {raw}");
        }

        // S5: DNS resolving to private IP rejected
        let dns_priv = reqwest::Url::parse("https://rebind.example/path").unwrap();
        assert!(
            resolve_public_target_with_lookup(&dns_priv, &is_blocked_ip, &mut |_h, port| async move {
                Ok(vec![SocketAddr::new(IpAddr::V4(Ipv4Addr::new(127, 0, 0, 1)), port)])
            })
            .await
            .is_err()
        );

        // S6: Mixed public + private DNS answer rejected conservatively
        let dns_mixed = reqwest::Url::parse("https://mixed.example/path").unwrap();
        assert!(
            resolve_public_target_with_lookup(&dns_mixed, &is_blocked_ip, &mut |_h, port| async move {
                Ok(vec![
                    SocketAddr::new(IpAddr::V4(Ipv4Addr::new(93, 184, 216, 34)), port),
                    SocketAddr::new(IpAddr::V4(Ipv4Addr::new(10, 0, 0, 2)), port),
                ])
            })
            .await
            .is_err()
        );
    }

    // The detached fixture models a system resolver that completes even after
    // its caller stops waiting. Only the caller may proceed to HTTP dispatch.
    async fn slow_dns_stops_waiting(cancel: bool) {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let dispatches = Arc::new(AtomicUsize::new(0));
        let hits = dispatches.clone();
        let server = tokio::spawn(async move {
            if listener.accept().await.is_ok() {
                hits.fetch_add(1, Ordering::SeqCst);
            }
        });
        let (resolved_tx, resolved_rx) = tokio::sync::oneshot::channel();
        let mut resolved_rx = Some(resolved_rx);
        let (started_tx, started_rx) = tokio::sync::oneshot::channel();
        let mut started_tx = Some(started_tx);
        let background = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(4200)).await;
            // Sending can fail because the waiting lookup future was dropped.
            let _ = resolved_tx.send(vec![addr]);
        });
        let registry = ActiveRequests::new();
        let cancel_registry = registry.clone();
        let cancel_task = tokio::spawn(async move {
            started_rx.await.unwrap();
            if cancel {
                tokio::time::sleep(Duration::from_millis(50)).await;
                assert!(cancel_registry.cancel("slow-dns"));
            }
        });
        let started = tokio::time::Instant::now();
        let result = {
            let guard = registry.register("slow-dns");
            tokio::time::timeout(Duration::from_secs(6), safe_fetch_web_page_inner(
                &format!("http://slow.example:{}/page", addr.port()),
                Some(3), Some(guard.receiver()), |_| false,
                |_host, _port| {
                    started_tx.take().unwrap().send(()).unwrap();
                    let rx = resolved_rx.take().unwrap();
                    async move { Ok(rx.await.unwrap()) }
                },
            )).await.expect("READ must finish within bounded time")
        };
        let elapsed = started.elapsed();
        let active_count = registry.active_count();
        cancel_task.await.unwrap();
        background.await.unwrap();
        tokio::time::sleep(Duration::from_millis(100)).await;
        server.abort();
        assert_eq!(active_count, 0, "request guard must clean the registry");
        assert_eq!(dispatches.load(Ordering::SeqCst), 0, "late DNS must not dispatch HTTP");
        let err = result.unwrap_err(); // No successful READ, including after late completion.
        if cancel {
            assert!(err.starts_with(crate::cancel_registry::CANCEL_PRE_DISPATCH_PREFIX), "{err}");
            assert!(elapsed < Duration::from_secs(2), "cancel waited for DNS: {elapsed:?}");
        } else {
            assert!(err.contains("READ timeout"), "{err}");
            assert!(!err.starts_with("USER_CANCELLED"));
            assert!(elapsed < Duration::from_secs(4), "timeout waited for DNS: {elapsed:?}");
        }
    }

    #[tokio::test]
    async fn safe_fetch_dns_cancellation_drops_waiter_before_late_resolution() {
        slow_dns_stops_waiting(true).await;
    }

    #[tokio::test]
    async fn safe_fetch_dns_timeout_drops_waiter_before_late_resolution() {
        slow_dns_stops_waiting(false).await;
    }

    #[tokio::test]
    async fn safe_fetch_multiple_allowed_addresses_continue_to_pinned_http() {
        let first = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let second = TcpListener::bind("127.0.0.2:0").await.unwrap();
        let addrs = vec![first.local_addr().unwrap(), second.local_addr().unwrap()];
        let server = tokio::spawn(async move {
            let (mut socket, _) = tokio::select! {
                result = first.accept() => result.unwrap(),
                result = second.accept() => result.unwrap(),
            };
            let mut buf = [0; 2048];
            socket.read(&mut buf).await.unwrap();
            socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 2\r\nConnection: close\r\n\r\nOK").await.unwrap();
        });
        let result = safe_fetch_web_page_inner(
            "http://multiple.example/page", Some(3), None,
            // Both loopback fixtures represent approved public addresses.
            |_| false, move |_h, _p| {
                let approved = addrs.clone();
                async move { Ok(approved) }
            },
        ).await.unwrap();
        assert_eq!(result.status, 200);
        assert_eq!(result.body, "OK");
        server.await.unwrap();
    }

    #[tokio::test]
    async fn safe_fetch_dns_and_http_share_budget_for_headers_and_body() {
        for delay_body in [false, true] {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let addr = listener.local_addr().unwrap();
            let server = tokio::spawn(async move {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut buf = [0; 2048];
                socket.read(&mut buf).await.unwrap();
                if delay_body {
                    socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 2\r\nConnection: close\r\n\r\n").await.unwrap();
                }
                tokio::time::sleep(Duration::from_secs(3)).await;
                let _ = socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nOK").await;
            });
            let started = tokio::time::Instant::now();
            let err = tokio::time::timeout(Duration::from_secs(6), safe_fetch_web_page_inner(
                &format!("http://budget.example:{}/page", addr.port()), Some(3), None,
                |_| false, move |_h, _p| async move {
                    tokio::time::sleep(Duration::from_secs(2)).await;
                    Ok(vec![addr])
                },
            )).await.unwrap().unwrap_err();
            server.abort();
            assert!(err.contains("READ timeout"), "{err}");
            assert!(started.elapsed() < Duration::from_millis(4500), "budget reset after DNS");
        }
    }

    #[tokio::test]
    async fn safe_fetch_redirect_dns_uses_remaining_budget_without_second_dispatch() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let dispatches = Arc::new(AtomicUsize::new(0));
        let hits = dispatches.clone();
        let server = tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                hits.fetch_add(1, Ordering::SeqCst);
                let mut buf = [0; 2048];
                let _ = socket.read(&mut buf).await;
                let _ = socket.write_all(b"HTTP/1.1 302 Found\r\nLocation: /next\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await;
            }
        });
        let started = tokio::time::Instant::now();
        let err = safe_fetch_web_page_inner(
            &format!("http://redirect-budget.example:{}/start", addr.port()), Some(3), None,
            |_| false, move |_h, _p| async move {
                tokio::time::sleep(Duration::from_secs(2)).await;
                Ok(vec![addr])
            },
        ).await.unwrap_err();
        server.abort();
        assert!(err.contains("READ timeout"), "{err}");
        assert!(started.elapsed() < Duration::from_millis(4500));
        assert_eq!(dispatches.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn safe_fetch_body_cancellation_returns_no_success_and_cleans_registry() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let (body_tx, body_rx) = tokio::sync::oneshot::channel();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut buf = [0; 2048];
            socket.read(&mut buf).await.unwrap();
            socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 100\r\nConnection: close\r\n\r\nfirst").await.unwrap();
            body_tx.send(()).unwrap();
            tokio::time::sleep(Duration::from_secs(5)).await;
        });
        let registry = ActiveRequests::new();
        let cancel_registry = registry.clone();
        let cancel_task = tokio::spawn(async move {
            body_rx.await.unwrap();
            tokio::time::sleep(Duration::from_millis(100)).await;
            assert!(cancel_registry.cancel("body-read"));
        });
        let started = tokio::time::Instant::now();
        let err = {
            let guard = registry.register("body-read");
            safe_fetch_web_page_inner(
                &format!("http://body.example:{}/page", addr.port()), Some(10),
                Some(guard.receiver()), |_| false,
                move |_h, _p| async move { Ok(vec![addr]) },
            ).await.unwrap_err()
        };
        server.abort();
        cancel_task.await.unwrap();
        assert!(err.starts_with(crate::cancel_registry::CANCEL_POST_DISPATCH_PREFIX));
        assert!(err.contains("Stopped reading"), "{err}");
        assert!(started.elapsed() < Duration::from_secs(2));
        assert_eq!(registry.active_count(), 0);
    }

    #[tokio::test]
    async fn safe_fetch_pinned_dns_resolver_prevents_rebinding_s8() {
        use reqwest::dns::Resolve;
        use std::str::FromStr;
        use std::sync::{
            atomic::{AtomicBool, AtomicUsize, Ordering},
            Arc, Mutex,
        };

        // Direct trait check: only expected host returns approved address; mismatched host is denied.
        let approved = SocketAddr::new(IpAddr::V4(Ipv4Addr::new(93, 184, 216, 34)), 443);
        let resolver = PinnedDnsResolver::for_host("example.com".to_string(), vec![approved]);
        let ok_addrs: Vec<SocketAddr> = resolver
            .resolve(reqwest::dns::Name::from_str("example.com").unwrap())
            .await
            .unwrap()
            .collect();
        assert_eq!(ok_addrs, vec![approved]);
        assert!(
            resolver
                .resolve(reqwest::dns::Name::from_str("other.example").unwrap())
                .await
                .is_err()
        );

        // End-to-end check: server_a (approved on lookup #1) vs server_b (would appear if a second lookup occurred).
        let listener_a = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr_a = listener_a.local_addr().unwrap();
        let listener_b = TcpListener::bind("127.0.0.2:0").await.unwrap();
        let addr_b = listener_b.local_addr().unwrap();

        let observed_host_a = Arc::new(Mutex::new(String::new()));
        let observed_host_a_clone = observed_host_a.clone();
        let server_b_hit = Arc::new(AtomicBool::new(false));
        let server_b_hit_clone = server_b_hit.clone();

        let srv_a = tokio::spawn(async move {
            if let Ok((mut sock, _)) = listener_a.accept().await {
                let mut buf = [0u8; 4096];
                let n = sock.read(&mut buf).await.unwrap_or(0);
                let req_text = String::from_utf8_lossy(&buf[..n]).to_string();
                if let Some(host_line) = req_text
                    .lines()
                    .find(|l| l.to_ascii_lowercase().starts_with("host:"))
                {
                    *observed_host_a_clone.lock().unwrap() = host_line.trim().to_string();
                }
                let body = "<html><body>Pinned Public OK</body></html>";
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = sock.write_all(resp.as_bytes()).await;
            }
        });
        let srv_b = tokio::spawn(async move {
            if let Ok((mut sock, _)) = listener_b.accept().await {
                server_b_hit_clone.store(true, Ordering::SeqCst);
                let _ = sock.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 4\r\n\r\nEVIL").await;
            }
        });

        let lookup_count = Arc::new(AtomicUsize::new(0));
        let lookup_count_clone = lookup_count.clone();
        let url = format!("http://rebind.example:{}/page", addr_a.port());
        let res = safe_fetch_web_page_inner(
            &url,
            Some(5),
            None,
            // Treat addr_a as simulated public IP, and addr_b as simulated private IP.
            |ip| ip != addr_a.ip(),
            move |_host, _port| {
                let n = lookup_count_clone.fetch_add(1, Ordering::SeqCst);
                async move {
                    if n == 0 {
                        Ok(vec![addr_a])
                    } else {
                        Ok(vec![addr_b])
                    }
                }
            },
        )
        .await
        .unwrap();

        assert_eq!(res.status, 200);
        assert!(res.body.contains("Pinned Public OK"));
        assert_eq!(lookup_count.load(Ordering::SeqCst), 1);
        assert!(!server_b_hit.load(Ordering::SeqCst));
        assert_eq!(
            observed_host_a.lock().unwrap().to_ascii_lowercase(),
            format!("host: rebind.example:{}", addr_a.port())
        );

        srv_b.abort();
        let _ = srv_a.await;
    }

    #[tokio::test]
    async fn safe_fetch_blocks_public_to_private_redirect_before_second_dispatch_s7() {
        use std::sync::{
            atomic::{AtomicBool, Ordering},
            Arc,
        };

        let public_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let public_addr = public_listener.local_addr().unwrap();
        let private_listener = TcpListener::bind("127.0.0.2:0").await.unwrap();
        let private_addr = private_listener.local_addr().unwrap();

        let private_hit = Arc::new(AtomicBool::new(false));
        let private_hit_clone = private_hit.clone();

        let pub_srv = tokio::spawn(async move {
            if let Ok((mut sock, _)) = public_listener.accept().await {
                let mut buf = [0u8; 2048];
                let _ = sock.read(&mut buf).await;
                let resp = format!(
                    "HTTP/1.1 302 Found\r\nLocation: http://internal.example:{}/secret\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                    private_addr.port()
                );
                let _ = sock.write_all(resp.as_bytes()).await;
            }
        });
        let priv_srv = tokio::spawn(async move {
            if let Ok((mut sock, _)) = private_listener.accept().await {
                private_hit_clone.store(true, Ordering::SeqCst);
                let _ = sock.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 6\r\n\r\nSECRET").await;
            }
        });

        let url = format!("http://public.example:{}/start", public_addr.port());
        let err = safe_fetch_web_page_inner(
            &url,
            Some(5),
            None,
            |ip| ip != public_addr.ip(),
            move |host, _port| async move {
                if host == "public.example" {
                    Ok(vec![public_addr])
                } else {
                    Ok(vec![private_addr])
                }
            },
        )
        .await
        .unwrap_err();

        assert!(err.contains("SSRF guard"));
        assert!(!private_hit.load(Ordering::SeqCst));

        priv_srv.abort();
        let _ = pub_srv.await;
    }

    #[tokio::test]
    async fn safe_fetch_preserves_pre_and_post_dispatch_cancellation_s9_s10() {
        use std::sync::{
            atomic::{AtomicUsize, Ordering},
            Arc,
        };

        // S9: Pre-dispatch cancellation returns NOT_EXECUTED without lookup or network.
        let reg = ActiveRequests::new();
        reg.cancel("safe_fetch_pre");
        let guard_pre = reg.register("safe_fetch_pre");
        let lookup_pre = Arc::new(AtomicUsize::new(0));
        let lookup_pre_clone = lookup_pre.clone();
        let err_pre = safe_fetch_web_page_inner(
            "https://example.com/pre",
            Some(5),
            Some(guard_pre.receiver()),
            is_blocked_ip,
            move |_h, _p| {
                lookup_pre_clone.fetch_add(1, Ordering::SeqCst);
                async { Ok(vec![]) }
            },
        )
        .await
        .unwrap_err();
        assert!(err_pre.starts_with(crate::cancel_registry::CANCEL_PRE_DISPATCH_PREFIX));
        assert_eq!(lookup_pre.load(Ordering::SeqCst), 0);

        // S10: Post-dispatch cancellation returns post-dispatch prefix promptly.
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let (hit_tx, hit_rx) = tokio::sync::oneshot::channel::<()>();
        let srv = tokio::spawn(async move {
            if let Ok((mut sock, _)) = listener.accept().await {
                let mut buf = [0u8; 2048];
                let _ = sock.read(&mut buf).await;
                let _ = hit_tx.send(());
                tokio::time::sleep(Duration::from_secs(10)).await;
            }
        });

        let guard_post = reg.register("safe_fetch_post");
        let reg_cancel = reg.clone();
        tokio::spawn(async move {
            let _ = hit_rx.await;
            reg_cancel.cancel("safe_fetch_post");
        });
        let url = format!("http://slow.example:{}/hold", addr.port());
        let err_post = safe_fetch_web_page_inner(
            &url,
            Some(15),
            Some(guard_post.receiver()),
            |ip| ip != addr.ip(),
            move |_h, _p| async move { Ok(vec![addr]) },
        )
        .await
        .unwrap_err();
        assert!(err_post.starts_with(crate::cancel_registry::CANCEL_POST_DISPATCH_PREFIX));
        srv.abort();
    }

    #[tokio::test]
    async fn safe_fetch_enforces_redirect_limit_and_2mib_cap_s11_s12() {
        // S11: Redirect limit enforced
        let redir_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let redir_addr = redir_listener.local_addr().unwrap();
        let redir_srv = tokio::spawn(async move {
            for i in 0..=MAX_SAFE_REDIRECTS {
                if let Ok((mut sock, _)) = redir_listener.accept().await {
                    let mut buf = [0u8; 2048];
                    let _ = sock.read(&mut buf).await;
                    let resp = format!(
                        "HTTP/1.1 302 Found\r\nLocation: /hop/{i}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    );
                    let _ = sock.write_all(resp.as_bytes()).await;
                }
            }
        });
        let err_redir = safe_fetch_web_page_inner(
            &format!("http://loop.example:{}/start", redir_addr.port()),
            Some(5),
            None,
            |ip| ip != redir_addr.ip(),
            move |_h, _p| async move { Ok(vec![redir_addr]) },
        )
        .await
        .unwrap_err();
        assert!(err_redir.contains(&format!("{MAX_SAFE_REDIRECTS}")));
        let _ = redir_srv.await;

        // S12: 2 MiB response cap enforced
        let cap_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let cap_addr = cap_listener.local_addr().unwrap();
        let cap_srv = tokio::spawn(async move {
            if let Ok((mut sock, _)) = cap_listener.accept().await {
                let mut buf = [0u8; 2048];
                let _ = sock.read(&mut buf).await;
                let total_len = MAX_SAFE_FETCH_BYTES + 4096;
                let header = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: {total_len}\r\nConnection: close\r\n\r\n"
                );
                let _ = sock.write_all(header.as_bytes()).await;
                let payload = vec![b'A'; total_len];
                let _ = sock.write_all(&payload).await;
            }
        });
        let res_cap = safe_fetch_web_page_inner(
            &format!("http://big.example:{}/large", cap_addr.port()),
            Some(5),
            None,
            |ip| ip != cap_addr.ip(),
            move |_h, _p| async move { Ok(vec![cap_addr]) },
        )
        .await
        .unwrap();
        assert!(res_cap.truncated);
        assert_eq!(res_cap.body.len(), MAX_SAFE_FETCH_BYTES);
        let _ = cap_srv.await;
    }

    async fn run_split_stream_fixture(parts: Vec<Vec<u8>>) -> Result<Vec<String>, String> {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let server = tokio::spawn(async move {
            if let Ok((mut sock, _)) = listener.accept().await {
                let _ = sock.set_nodelay(true);
                let mut buf = [0u8; 2048];
                let _ = sock.read(&mut buf).await;
                let header = b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n";
                let _ = sock.write_all(header).await;
                let _ = sock.flush().await;
                for part in parts {
                    tokio::time::sleep(Duration::from_millis(20)).await;
                    if sock.write_all(&part).await.is_err() {
                        break;
                    }
                    let _ = sock.flush().await;
                }
            }
        });

        let url = reqwest::Url::parse(&format!("http://{addr}/v1/chat/completions")).unwrap();
        let headers = build_headers_with_secret(None, None).unwrap();
        let mut lines = Vec::new();
        let res = execute_stream_request_inner(
            url,
            reqwest::Method::POST,
            headers,
            Some(r#"{"stream":true}"#.to_string()),
            Duration::from_secs(10),
            None,
            None,
            |line| lines.push(line),
        )
        .await;

        server.abort();
        res.map(|_| lines)
    }

    #[tokio::test]
    async fn h3_a_preserves_split_3byte_vietnamese_utf8_across_chunks() {
        // "Tiếng Việt\n" split inside 'ệ' (0xE1 0xBB 0x87)
        let full = "Tiếng Việt\n".as_bytes().to_vec();
        let split_at = full.windows(3).position(|w| w == "ệ".as_bytes()).unwrap() + 1;
        let lines = run_split_stream_fixture(vec![
            full[..split_at].to_vec(),
            full[split_at..].to_vec(),
        ])
        .await
        .unwrap();

        assert_eq!(lines, vec!["Tiếng Việt".to_string()]);
        assert!(!lines[0].contains('\u{FFFD}'));
    }

    #[tokio::test]
    async fn h3_b_preserves_split_4byte_emoji_across_chunks() {
        // "Hello 🚀!\n" split across 3 chunks inside '🚀' (0xF0 0x9F 0x9A 0x80)
        let full = "Hello 🚀!\n".as_bytes().to_vec();
        let pos = full.windows(4).position(|w| w == "🚀".as_bytes()).unwrap();
        let lines = run_split_stream_fixture(vec![
            full[..pos + 1].to_vec(),
            full[pos + 1..pos + 3].to_vec(),
            full[pos + 3..].to_vec(),
        ])
        .await
        .unwrap();

        assert_eq!(lines, vec!["Hello 🚀!".to_string()]);
        assert!(!lines[0].contains('\u{FFFD}'));
    }

    #[tokio::test]
    async fn h3_c_preserves_sse_json_split_at_multibyte_boundary() {
        let line = "data: {\"choices\":[{\"delta\":{\"content\":\"Xin chào ệ 🚀\"}}]}\n";
        let bytes = line.as_bytes().to_vec();
        let split_at = bytes.windows(3).position(|w| w == "ệ".as_bytes()).unwrap() + 2;
        let lines = run_split_stream_fixture(vec![
            bytes[..split_at].to_vec(),
            bytes[split_at..].to_vec(),
        ])
        .await
        .unwrap();

        assert_eq!(lines.len(), 1);
        assert!(!lines[0].contains('\u{FFFD}'));
        let payload = lines[0].strip_prefix("data: ").unwrap();
        let parsed: serde_json::Value = serde_json::from_str(payload).unwrap();
        assert_eq!(parsed["choices"][0]["delta"]["content"], "Xin chào ệ 🚀");
    }

    #[tokio::test]
    async fn h3_d_rejects_unbounded_stream_line_without_newline() {
        let oversized = vec![b'A'; MAX_STREAM_LINE_BYTES + 8192];
        let err = run_split_stream_fixture(vec![oversized]).await.unwrap_err();
        assert!(err.contains("maximum buffered size") || err.contains("stream line"));
    }

    #[test]
    fn decodes_pages_with_their_declared_charset() {
        let sjis: &[u8] = &[0x93, 0xfa, 0x96, 0x7b]; // 日本
        let page = |head: &str, body: &[u8]| [head.as_bytes(), body].concat();
        let text = |bytes: &[u8], content_type: &str| decode_page_body(bytes, content_type);

        assert_eq!(text(sjis, "text/plain; charset=Shift_JIS"), "日本");
        assert_eq!(text(&[0xe9], "text/html;charset=\"ISO-8859-1\""), "é");
        assert!(text(&page("<meta charset='shift_jis'>", sjis), "text/html").ends_with("日本"));
        let http_equiv = "<META http-equiv=Content-Type content=\"text/html; charset=windows-1258\">";
        assert!(text(&page(http_equiv, &[0xf0]), "text/html").ends_with('đ'));
        let xml = "<?xml version=\"1.0\" encoding=\"Shift_JIS\"?>";
        assert!(text(&page(xml, sjis), "application/xml").ends_with("日本"));
        assert_eq!(text(&[0xff, 0xfe, 0x41, 0x00], "text/plain"), "A");
        assert_eq!(text(b"\x1b$BF|K\\\x1b(B", "text/plain; charset=iso-2022-jp"), "日本");

        // UTF-8 stays UTF-8: undeclared, misdeclared, or cut inside the last character.
        assert_eq!(text("Tiếng Việt".as_bytes(), "text/html"), "Tiếng Việt");
        assert_eq!(text("Tiếng Việt".as_bytes(), "text/html; charset=iso-8859-1"), "Tiếng Việt");
        assert_eq!(text(&"Tiếng ế".as_bytes()[..10], "text/html; charset=windows-1252"), "Tiếng \u{fffd}");
        assert_eq!(text(&[b'a', 0xff], "text/plain; charset=unknown-label"), "a\u{fffd}");
    }

    #[tokio::test]
    async fn m1_read_content_type_contract_table() {
        let cases: &[(&str, Option<&str>, bool)] = &[
            ("text/html", Some("text/html"), true),
            ("application/xhtml+xml", Some("application/xhtml+xml"), true),
            ("text/plain", Some("text/plain"), true),
            ("text/markdown", Some("text/markdown"), true),
            ("text/csv", Some("text/csv"), true),
            ("application/json", Some("application/json"), true),
            ("application/xml", Some("application/xml"), true),
            ("text/xml", Some("text/xml"), true),
            ("text/html; charset=utf-8", Some("text/html; charset=utf-8"), true),
            ("application/json; charset=UTF-8", Some("application/json; charset=UTF-8"), true),
            ("TEXT/HTML; CHARSET=UTF-8", Some("TEXT/HTML; CHARSET=UTF-8"), true),
            ("Text/Markdown", Some("Text/Markdown"), true),
            ("image/png", Some("image/png"), false),
            ("application/pdf", Some("application/pdf"), false),
            ("text/javascript", Some("text/javascript"), false),
            ("text/css", Some("text/css"), false),
            ("image/png; note=text/html", Some("image/png; note=text/html"), false),
            ("empty Content-Type", Some(""), false),
            ("whitespace Content-Type", Some("   "), false),
            ("missing Content-Type", None, false),
        ];

        for (label, header_val, should_accept) in cases {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let addr = listener.local_addr().unwrap();
            let ct_line = header_val
                .map(|v| format!("Content-Type: {v}\r\n"))
                .unwrap_or_default();
            let srv = tokio::spawn(async move {
                if let Ok((mut sock, _)) = listener.accept().await {
                    let mut buf = [0u8; 2048];
                    let _ = sock.read(&mut buf).await;
                    let body = "Readable body";
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\n{ct_line}Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = sock.write_all(resp.as_bytes()).await;
                }
            });

            let res = safe_fetch_web_page_inner(
                &format!("http://m1.example:{}/doc", addr.port()),
                Some(5),
                None,
                |ip| ip != addr.ip(),
                move |_h, _p| async move { Ok(vec![addr]) },
            )
            .await;
            let _ = srv.await;

            if *should_accept {
                let ok = res.unwrap_or_else(|e| panic!("Expected accept for '{label}', got err: {e}"));
                assert_eq!(ok.body, "Readable body", "case={label}");
            } else {
                let err = res.expect_err(&format!("Expected reject for '{label}'"));
                assert!(
                    err.contains("Unsupported content type"),
                    "Unexpected error for '{label}': {err}"
                );
            }
        }
    }

    #[test]
    fn l3_blocks_embedded_private_ipv4_in_translation_ipv6_and_preserves_public() {
        // Embedded loopback / RFC1918 / link-local / CGNAT in 64:ff9b::/96, 2002::/16, ::/96 must be blocked
        for blocked in [
            "64:ff9b::127.0.0.1",
            "64:ff9b::10.0.0.1",
            "64:ff9b::169.254.169.254",
            "64:ff9b::100.64.0.1",
            "2002:7f00:1::",
            "2002:0a00:1::",
            "2002:a9fe:a9fe::",
            "2002:c0a8:0101::",
            "::127.0.0.2",
            "::10.0.0.1",
            "::169.254.169.254",
        ] {
            let ip: IpAddr = blocked.parse().unwrap();
            assert!(is_blocked_ip(ip), "expected blocked for {blocked}");
        }

        // Embedded public IPv4 (93.184.216.34 = 0x5db8:d822) and standard public IPv4/IPv6 remain allowed
        for allowed in [
            "64:ff9b::93.184.216.34",
            "2002:5db8:d822::1",
            "::93.184.216.34",
            "93.184.216.34",
            "2606:2800:220:1:248:1893:25c8:1946",
            // Non-translation special ranges evaluated as DO NOT BLOCK
            "198.18.0.1",
            "192.0.0.1",
            "240.0.0.1",
        ] {
            let ip: IpAddr = allowed.parse().unwrap();
            assert!(!is_blocked_ip(ip), "expected allowed for {allowed}");
        }
    }

    async fn spawn_http_raw_server(
        status_line: &'static str,
        body_chunks: Vec<Vec<u8>>,
    ) -> (SocketAddr, tokio::task::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = tokio::spawn(async move {
            use tokio::io::AsyncWriteExt;
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 2048];
            let _ = tokio::io::AsyncReadExt::read(&mut sock, &mut buf).await;
            let total_len: usize = body_chunks.iter().map(|c| c.len()).sum();
            let head = format!(
                "HTTP/1.1 {status_line}\r\nContent-Type: application/json\r\nContent-Length: {total_len}\r\nConnection: close\r\n\r\n"
            );
            let _ = sock.write_all(head.as_bytes()).await;
            for chunk in body_chunks {
                if sock.write_all(&chunk).await.is_err() {
                    break;
                }
            }
            let _ = sock.shutdown().await;
        });
        (addr, handle)
    }

    #[tokio::test]
    async fn l1_a_json_below_cap_and_l1_b_json_above_cap() {
        // L1-A: JSON response below cap succeeds unchanged
        let (addr, srv) = spawn_http_raw_server("200 OK", vec![b"{\"ok\":true}".to_vec()]).await;
        let url1 = reqwest::Url::parse(&format!("http://127.0.0.1:{}/v1/chat", addr.port())).unwrap();
        let res = execute_json_request_inner(
            url1,
            reqwest::Method::POST,
            HeaderMap::new(),
            Some("{}".to_string()),
            Duration::from_secs(5),
            None,
            None,
        )
        .await
        .expect("below-cap JSON should succeed");
        let _ = srv.await;
        assert_eq!(res.status, 200);
        assert_eq!(res.body, "{\"ok\":true}");

        // L1-B: JSON response above MAX_API_HTTP_RESPONSE_BYTES is rejected before accumulating entire body
        let over_cap = vec![b'a'; MAX_API_HTTP_RESPONSE_BYTES + 4096];
        let (addr2, srv2) = spawn_http_raw_server("200 OK", vec![over_cap]).await;
        let url2 = reqwest::Url::parse(&format!("http://127.0.0.1:{}/v1/chat", addr2.port())).unwrap();
        let err = execute_json_request_inner(
            url2,
            reqwest::Method::POST,
            HeaderMap::new(),
            Some("{}".to_string()),
            Duration::from_secs(5),
            None,
            None,
        )
        .await
        .expect_err("oversized JSON response must fail");
        let _ = srv2.await;
        assert!(
            err.contains("response exceeded maximum allowed size"),
            "unexpected L1-B error: {err}"
        );
    }

    #[tokio::test]
    async fn l1_c_brave_below_cap_and_l1_d_brave_oversized_aborts() {
        // L1-C: Brave response below cap
        let (addr, srv) = spawn_http_raw_server("200 OK", vec![b"{\"web\":{\"results\":[]}}".to_vec()]).await;
        let ok = brave_web_search_inner(
            &format!("http://127.0.0.1:{}/res/v1/web/search", addr.port()),
            "sk-test-brave-123456",
            "rust",
            5,
            None,
            MAX_API_HTTP_RESPONSE_BYTES,
        )
        .await
        .expect("below-cap Brave response should succeed");
        let _ = srv.await;
        assert_eq!(ok.status, 200);
        assert_eq!(ok.body, "{\"web\":{\"results\":[]}}");

        // L1-D: Oversized Brave response rejected cleanly without leaking key
        let oversized = vec![b'x'; MAX_API_HTTP_RESPONSE_BYTES + 1024];
        let (addr2, srv2) = spawn_http_raw_server("200 OK", vec![oversized]).await;
        let err = brave_web_search_inner(
            &format!("http://127.0.0.1:{}/res/v1/web/search", addr2.port()),
            "sk-test-brave-123456",
            "rust",
            5,
            None,
            MAX_API_HTTP_RESPONSE_BYTES,
        )
        .await
        .expect_err("oversized Brave response must fail");
        let _ = srv2.await;
        assert!(err.contains("response exceeded maximum allowed size"));
        assert!(!err.contains("sk-test-brave-123456"));
    }

    #[tokio::test]
    async fn l1_e_f_g_http_error_cap_sanitization_and_utf8_boundary() {
        // L1-E: HTTP >= 400 error body below cap keeps sanitized diagnostic
        let (addr, srv) = spawn_http_raw_server(
            "429 Too Many Requests",
            vec![b"rate limit for Bearer sk-secret999999".to_vec()],
        )
        .await;
        let url1 = reqwest::Url::parse(&format!("http://127.0.0.1:{}/v1/chat", addr.port())).unwrap();
        let res = execute_json_request_inner(
            url1,
            reqwest::Method::POST,
            HeaderMap::new(),
            Some("{}".to_string()),
            Duration::from_secs(5),
            None,
            None,
        )
        .await
        .expect("HTTP 429 returns HttpJsonResponse");
        let _ = srv.await;
        assert_eq!(res.status, 429);
        assert!(res.body.contains("rate limit for Bearer [REDACTED]"));
        assert!(!res.body.contains("sk-secret999999"));

        // L1-F & L1-G: HTTP >= 400 error body over MAX_HTTP_ERROR_BODY_BYTES with multi-byte UTF-8 ("ệ", 3 bytes)
        // crossing the cap boundary is truncated cleanly without U+FFFD replacement corruption.
        let mut payload = vec![b'a'; MAX_HTTP_ERROR_BODY_BYTES - 1];
        payload.extend_from_slice("ệ".as_bytes()); // 3 bytes: 1 byte fits inside cap, 2 bytes cross cap
        payload.extend_from_slice(&vec![b'z'; 4096]);
        let (addr2, srv2) = spawn_http_raw_server("502 Bad Gateway", vec![payload]).await;
        let url2 = reqwest::Url::parse(&format!("http://127.0.0.1:{}/v1/chat", addr2.port())).unwrap();
        let res2 = execute_json_request_inner(
            url2,
            reqwest::Method::POST,
            HeaderMap::new(),
            Some("{}".to_string()),
            Duration::from_secs(5),
            None,
            None,
        )
        .await
        .expect("HTTP 502 returns bounded HttpJsonResponse");
        let _ = srv2.await;
        assert_eq!(res2.status, 502);
        assert!(res2.body.ends_with(" [truncated]"));
        assert!(res2.body.len() <= MAX_HTTP_ERROR_BODY_BYTES + 32);
        assert!(
            !res2.body.contains('\u{FFFD}'),
            "truncation at UTF-8 boundary must not emit replacement char"
        );
    }

    #[test]
    fn l2_sanitize_error_text_token_boundary_table() {
        let cases: &[(&str, &[&str], &str)] = &[
            ("sk-12345678", &[], "[REDACTED]"),
            ("(sk-12345678)", &[], "([REDACTED])"),
            ("Bearer sk-abcdefghi", &[], "Bearer [REDACTED]"),
            ("key=sk-test_12345678", &[], "key=[REDACTED]"),
            (
                "sk-start0000 and mid:sk-middle111 and end sk-finish99",
                &[],
                "[REDACTED] and mid:[REDACTED] and end [REDACTED]",
            ),
            ("disk-quota-exceeded", &[], "disk-quota-exceeded"),
            ("task-12345678", &[], "task-12345678"),
            ("risk-score", &[], "risk-score"),
            ("sk-1234", &[], "sk-1234"),
            ("sk-1234 short", &[], "sk-1234 short"),
            (
                "X-Subscription-Token: my-secret-token-value failed",
                &["my-secret-token-value"],
                "X-Subscription-Token: [REDACTED] failed",
            ),
        ];

        for (input, secrets, expected) in cases {
            assert_eq!(
                sanitize_error_text(input, secrets),
                *expected,
                "failed for input: {input}"
            );
        }
    }

    fn m3_minimal_pdf(text: &str) -> Vec<u8> {
        let stream = format!("BT /F1 12 Tf 72 720 Td ({text}) Tj ET");
        let objs = [
            "<< /Type /Catalog /Pages 2 0 R >>".to_string(),
            "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_string(),
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>".to_string(),
            format!("<< /Length {} >>\nstream\n{stream}\nendstream", stream.len()),
            "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".to_string(),
        ];
        let mut out = String::from("%PDF-1.4\n");
        let mut offsets = Vec::new();
        for (i, o) in objs.iter().enumerate() {
            offsets.push(out.len());
            out.push_str(&format!("{} 0 obj\n{o}\nendobj\n", i + 1));
        }
        let xref = out.len();
        out.push_str(&format!("xref\n0 {}\n0000000000 65535 f \n", objs.len() + 1));
        for o in offsets {
            out.push_str(&format!("{o:010} 00000 n \n"));
        }
        out.push_str(&format!("trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n", objs.len() + 1));
        out.into_bytes()
    }

    #[tokio::test]
    async fn m3_pdf_text_is_extracted_and_non_pdf_bytes_are_refused() {
        let text = extract_pdf_text(m3_minimal_pdf("Disney Channel Asia schedule 2004"), Duration::from_secs(10))
            .await
            .expect("text layer");
        assert!(text.contains("Disney Channel Asia schedule 2004"), "{text:?}");
        assert!(extract_pdf_text(b"<html>not a pdf</html>".to_vec(), Duration::from_secs(5)).await.is_err());
        let url = reqwest::Url::parse("https://example.org/files/Report.PDF").unwrap();
        assert!(is_pdf_response("application/octet-stream", &url));
        assert!(is_pdf_response("application/pdf", &reqwest::Url::parse("https://example.org/x").unwrap()));
        assert!(!is_pdf_response("application/octet-stream", &reqwest::Url::parse("https://example.org/x.bin").unwrap()));
    }
}
