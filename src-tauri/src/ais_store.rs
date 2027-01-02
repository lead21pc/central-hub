//! The AIS store: cases and the pages they read, in one SQLite file in the app-data folder.
//!
//! Pages are kept by the sha-256 of their text and never change, so a quote is always checked
//! against the text that was read. FTS5 indexes the page text for search. Cases are stored as JSON.

use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::path::Path;
use std::sync::Mutex;
use tauri::{AppHandle, State};

pub const DB_FILE: &str = "ais.sqlite3";
const SCHEMA_VERSION: i64 = 1;
/// Longest page text the store accepts, in bytes of UTF-8.
const MAX_PAGE_TEXT_BYTES: usize = 64 * 1024 * 1024;
const MAX_CASE_JSON_BYTES: usize = 64 * 1024 * 1024;

#[derive(Default)]
pub struct AisDb(Mutex<Option<Connection>>);

#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PageHit {
    pub hash: String,
    pub url: String,
    pub snippet: String,
}

pub fn open(path: &Path) -> Result<Connection, String> {
    let conn = Connection::open(path).map_err(|e| format!("Could not open the AIS store: {e}"))?;
    migrate(&conn)?;
    Ok(conn)
}

pub fn migrate(conn: &Connection) -> Result<(), String> {
    let version: i64 = conn
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .map_err(|e| format!("Could not read the AIS store version: {e}"))?;
    if version > SCHEMA_VERSION {
        return Err(format!(
            "The AIS store was written by a newer version of the app (schema {version}); update the app."
        ));
    }
    conn.execute_batch(
        "PRAGMA journal_mode = WAL;
         PRAGMA foreign_keys = ON;
         CREATE TABLE IF NOT EXISTS pages (
           id INTEGER PRIMARY KEY,
           hash TEXT NOT NULL UNIQUE,
           url TEXT NOT NULL,
           text TEXT NOT NULL,
           chars INTEGER NOT NULL,
           stored_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
         );
         CREATE VIRTUAL TABLE IF NOT EXISTS pages_fts USING fts5(
           text, content = 'pages', content_rowid = 'id', tokenize = 'unicode61 remove_diacritics 2'
         );
         CREATE TRIGGER IF NOT EXISTS pages_ai AFTER INSERT ON pages BEGIN
           INSERT INTO pages_fts(rowid, text) VALUES (new.id, new.text);
         END;
         CREATE TRIGGER IF NOT EXISTS pages_ad AFTER DELETE ON pages BEGIN
           INSERT INTO pages_fts(pages_fts, rowid, text) VALUES ('delete', old.id, old.text);
         END;
         CREATE TABLE IF NOT EXISTS cases (
           id TEXT PRIMARY KEY,
           json TEXT NOT NULL,
           updated_at TEXT NOT NULL
         );
         PRAGMA user_version = 1;",
    )
    .map_err(|e| format!("Could not prepare the AIS store: {e}"))
}

fn sha256_hex(text: &str) -> String {
    Sha256::digest(text.as_bytes()).iter().map(|b| format!("{b:02x}")).collect()
}

/// Store a page. The hash must be the sha-256 of the text; a page already stored is left as it is.
pub fn put_page(conn: &Connection, hash: &str, url: &str, text: &str) -> Result<(), String> {
    if text.len() > MAX_PAGE_TEXT_BYTES {
        return Err(format!("Page text is {} bytes, above the store limit of {MAX_PAGE_TEXT_BYTES}.", text.len()));
    }
    if sha256_hex(text) != hash.to_ascii_lowercase() {
        return Err("The page hash does not match its text; nothing was stored.".into());
    }
    conn.execute(
        "INSERT OR IGNORE INTO pages (hash, url, text, chars) VALUES (?1, ?2, ?3, ?4)",
        params![hash.to_ascii_lowercase(), url, text, text.chars().count() as i64],
    )
    .map_err(|e| format!("Could not store the page: {e}"))?;
    Ok(())
}

pub fn get_page(conn: &Connection, hash: &str) -> Result<Option<String>, String> {
    conn.query_row("SELECT text FROM pages WHERE hash = ?1", params![hash.to_ascii_lowercase()], |r| r.get(0))
        .optional()
        .map_err(|e| format!("Could not read the page: {e}"))
}

/// The words of a search as an FTS5 query that matches pages holding all of them. Quoting each
/// word keeps FTS5 operators typed by the user from being read as syntax.
fn fts_query(input: &str) -> Option<String> {
    let words: Vec<String> = input
        .split(|c: char| !c.is_alphanumeric())
        .filter(|w| !w.is_empty())
        .take(12)
        .map(|w| format!("\"{w}\""))
        .collect();
    if words.is_empty() { None } else { Some(words.join(" ")) }
}

pub fn search_pages(conn: &Connection, query: &str, limit: usize) -> Result<Vec<PageHit>, String> {
    let Some(q) = fts_query(query) else { return Ok(Vec::new()) };
    let mut stmt = conn
        .prepare(
            "SELECT p.hash, p.url, snippet(pages_fts, 0, '[', ']', '…', 16)
             FROM pages_fts JOIN pages p ON p.id = pages_fts.rowid
             WHERE pages_fts MATCH ?1 ORDER BY bm25(pages_fts) LIMIT ?2",
        )
        .map_err(|e| format!("Could not search the stored pages: {e}"))?;
    let rows = stmt
        .query_map(params![q, limit.clamp(1, 50) as i64], |r| {
            Ok(PageHit { hash: r.get(0)?, url: r.get(1)?, snippet: r.get(2)? })
        })
        .map_err(|e| format!("Could not search the stored pages: {e}"))?;
    rows.collect::<Result<Vec<_>, _>>().map_err(|e| format!("Could not search the stored pages: {e}"))
}

pub fn list_cases(conn: &Connection) -> Result<Vec<String>, String> {
    let mut stmt = conn
        .prepare("SELECT json FROM cases ORDER BY updated_at")
        .map_err(|e| format!("Could not list cases: {e}"))?;
    let rows = stmt.query_map([], |r| r.get(0)).map_err(|e| format!("Could not list cases: {e}"))?;
    rows.collect::<Result<Vec<String>, _>>().map_err(|e| format!("Could not list cases: {e}"))
}

/// Save a case. The JSON must be an object whose `id` is the id given.
pub fn save_case(conn: &Connection, id: &str, json: &str) -> Result<(), String> {
    if json.len() > MAX_CASE_JSON_BYTES {
        return Err("The case is too large to save.".into());
    }
    let value: serde_json::Value =
        serde_json::from_str(json).map_err(|e| format!("The case is not valid JSON: {e}"))?;
    if value.get("id").and_then(|v| v.as_str()) != Some(id) {
        return Err("The case JSON does not carry the id it is saved under.".into());
    }
    let updated = value.get("updatedAt").and_then(|v| v.as_str()).unwrap_or("").to_string();
    conn.execute(
        "INSERT INTO cases (id, json, updated_at) VALUES (?1, ?2, ?3)
         ON CONFLICT(id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at",
        params![id, json, updated],
    )
    .map_err(|e| format!("Could not save the case: {e}"))?;
    Ok(())
}

pub fn remove_case(conn: &Connection, id: &str) -> Result<(), String> {
    conn.execute("DELETE FROM cases WHERE id = ?1", params![id])
        .map_err(|e| format!("Could not remove the case: {e}"))?;
    Ok(())
}

fn with_db<T>(app: &AppHandle, db: &State<'_, AisDb>, f: impl FnOnce(&Connection) -> Result<T, String>) -> Result<T, String> {
    let mut guard = db.0.lock().map_err(|_| "The AIS store is unavailable after an earlier error.".to_string())?;
    if guard.is_none() {
        let path = crate::storage::app_data_path(app)?.join(DB_FILE);
        *guard = Some(open(&path)?);
    }
    f(guard.as_ref().expect("opened above"))
}

#[tauri::command]
pub fn ais_page_put(app: AppHandle, db: State<'_, AisDb>, hash: String, url: String, text: String) -> Result<(), String> {
    with_db(&app, &db, |c| put_page(c, &hash, &url, &text))
}

#[tauri::command]
pub fn ais_page_get(app: AppHandle, db: State<'_, AisDb>, hash: String) -> Result<Option<String>, String> {
    with_db(&app, &db, |c| get_page(c, &hash))
}

#[tauri::command]
pub fn ais_page_search(app: AppHandle, db: State<'_, AisDb>, query: String, limit: Option<usize>) -> Result<Vec<PageHit>, String> {
    with_db(&app, &db, |c| search_pages(c, &query, limit.unwrap_or(20)))
}

#[tauri::command]
pub fn ais_case_list(app: AppHandle, db: State<'_, AisDb>) -> Result<Vec<String>, String> {
    with_db(&app, &db, list_cases)
}

#[tauri::command]
pub fn ais_case_save(app: AppHandle, db: State<'_, AisDb>, id: String, json: String) -> Result<(), String> {
    with_db(&app, &db, |c| save_case(c, &id, &json))
}

#[tauri::command]
pub fn ais_case_remove(app: AppHandle, db: State<'_, AisDb>, id: String) -> Result<(), String> {
    with_db(&app, &db, |c| remove_case(c, &id))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mem() -> Connection {
        let c = Connection::open_in_memory().unwrap();
        migrate(&c).unwrap();
        c
    }

    #[test]
    fn pages_are_kept_by_hash_and_never_replaced() {
        let c = mem();
        let text = "Ace Lightning is a British children's series.";
        let hash = sha256_hex(text);
        put_page(&c, &hash, "https://a.example/ace", text).unwrap();
        put_page(&c, &hash, "https://mirror.example/ace", text).unwrap();
        assert_eq!(get_page(&c, &hash).unwrap().as_deref(), Some(text));
        let n: i64 = c.query_row("SELECT count(*) FROM pages", [], |r| r.get(0)).unwrap();
        assert_eq!(n, 1);
        assert!(put_page(&c, &hash, "https://a.example", "changed text").is_err());
        assert_eq!(get_page(&c, &sha256_hex("missing")).unwrap(), None);
    }

    #[test]
    fn fts5_finds_pages_by_words_with_or_without_diacritics() {
        let c = mem();
        for (url, text) in [
            ("https://a.example", "Thầy giáo Horace Cheseborough rình bắt các nhân vật trò chơi."),
            ("https://b.example", "Raspberry Pi 5 costs sixty dollars."),
        ] {
            put_page(&c, &sha256_hex(text), url, text).unwrap();
        }
        let hits = search_pages(&c, "thay giao Cheseborough", 10).unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].url, "https://a.example");
        assert!(hits[0].snippet.contains("[Cheseborough]"));
        // Operators typed by the user are words, not FTS5 syntax.
        assert!(search_pages(&c, "pi OR \"NEAR(", 10).is_ok());
        assert!(search_pages(&c, "   ", 10).unwrap().is_empty());
    }

    #[test]
    fn cases_round_trip_and_the_id_must_match() {
        let c = mem();
        save_case(&c, "c1", r#"{"id":"c1","updatedAt":"2027-01-02T00:00:00Z","title":"a"}"#).unwrap();
        save_case(&c, "c1", r#"{"id":"c1","updatedAt":"2027-01-02T01:00:00Z","title":"b"}"#).unwrap();
        let all = list_cases(&c).unwrap();
        assert_eq!(all.len(), 1);
        assert!(all[0].contains("\"b\""));
        assert!(save_case(&c, "c2", r#"{"id":"c1"}"#).is_err());
        assert!(save_case(&c, "c2", "not json").is_err());
        remove_case(&c, "c1").unwrap();
        assert!(list_cases(&c).unwrap().is_empty());
    }

    #[test]
    fn a_store_from_a_newer_app_is_refused() {
        let c = Connection::open_in_memory().unwrap();
        c.execute_batch("PRAGMA user_version = 99;").unwrap();
        assert!(migrate(&c).unwrap_err().contains("newer version"));
    }
}
