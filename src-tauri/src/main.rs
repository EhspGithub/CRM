// Windows wrapper: shows dist/index.html (built from src/) in a WebView2 window,
// backed by a local WAL-mode SQLite database (%LOCALAPPDATA%\com.nasimrahayi.clinic\nasim-rahayi.db).
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod backup;
mod update;

use std::collections::HashMap;
use std::fs;
use std::sync::Mutex;

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use tauri::{Manager, State};

const ALLOWED_STORES: &[&str] = &[
    "patients",
    "visits",
    "contactLogs",
    "insuranceHistory",
    "auditLogs",
    "backupHistory",
    "patientReviews",
    "mergeConflictLog",
    "opiumMembers",
    "opiumPlans",
    "opiumDeliveries",
    "opiumPeriods",
    "settings",
    "staff",
];

struct DbState {
    conn: Mutex<Connection>,
    path: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RecordInput {
    id: String,
    data: String,
    updated_at: i64,
}

#[derive(Deserialize)]
struct StoreBatch {
    store: String,
    records: Vec<RecordInput>,
}

#[derive(Serialize)]
struct DbInfo {
    engine: String,
    path: String,
}

fn validate_store(store: &str) -> Result<(), String> {
    if ALLOWED_STORES.contains(&store) {
        Ok(())
    } else {
        Err(format!("Unknown store: {}", store))
    }
}

fn init_sqlite(conn: &Connection) -> Result<(), rusqlite::Error> {
    conn.execute_batch(
        "PRAGMA journal_mode = WAL;
         PRAGMA synchronous = NORMAL;
         PRAGMA temp_store = MEMORY;
         PRAGMA busy_timeout = 5000;
         CREATE TABLE IF NOT EXISTS records (
             store TEXT NOT NULL,
             id TEXT NOT NULL,
             data TEXT NOT NULL,
             updated_at INTEGER NOT NULL DEFAULT 0,
             PRIMARY KEY (store, id)
         );
         CREATE INDEX IF NOT EXISTS idx_records_store_updated ON records (store, updated_at);
         CREATE TABLE IF NOT EXISTS meta (
             key TEXT PRIMARY KEY,
             value TEXT NOT NULL
         );",
    )
}

#[tauri::command]
fn db_info(state: State<'_, DbState>) -> DbInfo {
    DbInfo {
        engine: "sqlite".to_string(),
        path: state.path.clone(),
    }
}

#[tauri::command]
fn db_get_meta(state: State<'_, DbState>, key: String) -> Result<Option<String>, String> {
    let conn = state.conn.lock().map_err(|e| e.to_string())?;
    conn.query_row(
        "SELECT value FROM meta WHERE key = ?1",
        params![key],
        |row| row.get::<_, String>(0),
    )
    .optional()
    .map_err(|e| e.to_string())
}

#[tauri::command]
fn db_set_meta(state: State<'_, DbState>, key: String, value: String) -> Result<(), String> {
    let conn = state.conn.lock().map_err(|e| e.to_string())?;
    conn.execute(
        "INSERT OR REPLACE INTO meta (key, value) VALUES (?1, ?2)",
        params![key, value],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
fn db_get_all(state: State<'_, DbState>, store: String) -> Result<String, String> {
    validate_store(&store)?;
    let conn = state.conn.lock().map_err(|e| e.to_string())?;
    let mut stmt = conn
        .prepare("SELECT data FROM records WHERE store = ?1 ORDER BY rowid ASC")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![store], |row| row.get::<_, String>(0))
        .map_err(|e| e.to_string())?;
    let mut items = Vec::new();
    for r in rows {
        items.push(r.map_err(|e| e.to_string())?);
    }
    Ok(format!("[{}]", items.join(",")))
}

#[tauri::command]
fn db_put(
    state: State<'_, DbState>,
    store: String,
    id: String,
    data: String,
    updated_at: i64,
) -> Result<(), String> {
    validate_store(&store)?;
    let conn = state.conn.lock().map_err(|e| e.to_string())?;
    conn.execute(
        "INSERT OR REPLACE INTO records (store, id, data, updated_at) VALUES (?1, ?2, ?3, ?4)",
        params![store, id, data, updated_at],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
fn db_put_all(
    state: State<'_, DbState>,
    store: String,
    records: Vec<RecordInput>,
) -> Result<(), String> {
    validate_store(&store)?;
    let mut conn = state.conn.lock().map_err(|e| e.to_string())?;
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    tx.execute("DELETE FROM records WHERE store = ?1", params![&store])
        .map_err(|e| e.to_string())?;
    {
        let mut stmt = tx
            .prepare("INSERT OR REPLACE INTO records (store, id, data, updated_at) VALUES (?1, ?2, ?3, ?4)")
            .map_err(|e| e.to_string())?;
        for rec in records {
            stmt.execute(params![&store, rec.id, rec.data, rec.updated_at])
                .map_err(|e| e.to_string())?;
        }
    }
    tx.commit().map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
fn db_replace_all(state: State<'_, DbState>, entries: Vec<StoreBatch>) -> Result<(), String> {
    for batch in &entries {
        validate_store(&batch.store)?;
    }
    let mut conn = state.conn.lock().map_err(|e| e.to_string())?;
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    {
        let mut del_stmt = tx
            .prepare("DELETE FROM records WHERE store = ?1")
            .map_err(|e| e.to_string())?;
        let mut ins_stmt = tx
            .prepare("INSERT OR REPLACE INTO records (store, id, data, updated_at) VALUES (?1, ?2, ?3, ?4)")
            .map_err(|e| e.to_string())?;
        for batch in entries {
            del_stmt
                .execute(params![&batch.store])
                .map_err(|e| e.to_string())?;
            for rec in batch.records {
                ins_stmt
                    .execute(params![&batch.store, rec.id, rec.data, rec.updated_at])
                    .map_err(|e| e.to_string())?;
            }
        }
    }
    tx.commit().map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
fn db_delete(state: State<'_, DbState>, store: String, id: String) -> Result<(), String> {
    validate_store(&store)?;
    let conn = state.conn.lock().map_err(|e| e.to_string())?;
    conn.execute(
        "DELETE FROM records WHERE store = ?1 AND id = ?2",
        params![store, id],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
fn db_clear(state: State<'_, DbState>, store: String) -> Result<(), String> {
    validate_store(&store)?;
    let conn = state.conn.lock().map_err(|e| e.to_string())?;
    conn.execute("DELETE FROM records WHERE store = ?1", params![store])
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
fn db_counts(state: State<'_, DbState>) -> Result<HashMap<String, i64>, String> {
    let conn = state.conn.lock().map_err(|e| e.to_string())?;
    let mut out: HashMap<String, i64> = ALLOWED_STORES
        .iter()
        .map(|s| ((*s).to_string(), 0))
        .collect();
    let mut stmt = conn
        .prepare("SELECT store, COUNT(*) FROM records GROUP BY store")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?)))
        .map_err(|e| e.to_string())?;
    for r in rows {
        let (store, count) = r.map_err(|e| e.to_string())?;
        if out.contains_key(&store) {
            out.insert(store, count);
        }
    }
    Ok(out)
}

#[tauri::command]
fn open_installer(url: String) -> Result<(), String> {
    let invalid = "Invalid installer URL";
    let path = url.strip_prefix("https://github.com/EhspGithub/CRM-Nasim-Download/releases/download/v")
        .ok_or(invalid)?;
    let (version, file) = path.split_once('/').ok_or(invalid)?;
    if version.split('.').count() != 3
        || !version.split('.').all(|p| !p.is_empty() && p.len() <= 6 && p.bytes().all(|b| b.is_ascii_digit()))
        || !(file == format!("NasimRahayi-Windows-v{version}-Setup.exe")
            || file == format!("NasimRahayi-Windows-v{version}.msi"))
    {
        return Err(invalid.into());
    }
    std::process::Command::new("explorer.exe")
        .arg(url)
        .spawn()
        .map(|_| ())
        .map_err(|e| e.to_string())
}

fn main() {
    tauri::Builder::default()
        .setup(|app| {
            let dir = app.path().app_data_dir()?;
            fs::create_dir_all(&dir)?;
            let db_path = dir.join("nasim-rahayi.db");
            let conn = Connection::open(&db_path)?;
            init_sqlite(&conn)?;
            app.manage(DbState {
                conn: Mutex::new(conn),
                path: db_path.to_string_lossy().into_owned(),
            });
            Ok(())
        })
        .on_window_event(|window, event| {
            if matches!(
                event,
                tauri::WindowEvent::CloseRequested { .. } | tauri::WindowEvent::Destroyed
            ) {
                if let Some(state) = window.try_state::<DbState>() {
                    if let Ok(conn) = state.conn.lock() {
                        let _ = conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
                    }
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            backup::backup_folder,
            backup::choose_backup_folder,
            backup::write_auto_backup,
            backup::save_manual_backup,
            update::install_update,
            open_installer,
            db_info,
            db_get_meta,
            db_set_meta,
            db_get_all,
            db_put,
            db_put_all,
            db_replace_all,
            db_delete,
            db_clear,
            db_counts,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Nasim Rahayi");
}
