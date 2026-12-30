use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use tauri::Manager;
use tempfile::NamedTempFile;

const AUTO: &str = "nasim_rahayi_autosync.json";

fn describe(err: io::Error) -> String {
    let reason = match err.raw_os_error() {
        Some(32 | 33) => "فایل پشتیبان در برنامهٔ دیگری قفل است.",
        Some(39 | 112) => "فضای خالی دیسک کافی نیست.",
        Some(2 | 3 | 21 | 53) => "پوشه یا درایو پشتیبان در دسترس نیست.",
        Some(5) => "اجازهٔ نوشتن در پوشه یا جایگزینی فایل وجود ندارد.",
        _ => "ذخیره‌سازی انجام نشد.",
    };
    format!("{reason} ({err})")
}

// Keep the previous snapshot intact until all bytes have reached the disk.
fn replace(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let parent = path.parent().ok_or(io::ErrorKind::InvalidInput)?;
    let mut tmp = NamedTempFile::new_in(parent)?;
    tmp.write_all(bytes)?;
    tmp.as_file().sync_all()?;
    tmp.persist(path).map_err(|e| e.error)?;
    Ok(())
}

fn config(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_local_data_dir().map_err(|e| e.to_string())?;
    fs::create_dir_all(&dir).map_err(describe)?;
    Ok(dir.join("backup-folder.json"))
}

fn folder(file: &Path) -> Result<Option<PathBuf>, String> {
    match fs::read(file) {
        Ok(bytes) => serde_json::from_slice::<PathBuf>(&bytes)
            .map(Some)
            .map_err(|_| "مسیر پشتیبان معتبر نیست. پوشه را دوباره انتخاب کنید.".into()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(describe(e)),
    }
}

#[tauri::command]
pub async fn backup_folder(app: tauri::AppHandle) -> Result<Option<PathBuf>, String> {
    folder(&config(&app)?)
}

#[tauri::command]
pub async fn choose_backup_folder(app: tauri::AppHandle) -> Result<Option<PathBuf>, String> {
    let file = config(&app)?;
    let Some(selected) = rfd::AsyncFileDialog::new()
        .set_title("انتخاب پوشهٔ پشتیبان نسیم رهایی")
        .pick_folder().await else { return Ok(None) };
    let path = selected.path();
    NamedTempFile::new_in(path).map_err(describe)?.close().map_err(describe)?;
    replace(&file, &serde_json::to_vec(path).map_err(|e| e.to_string())?).map_err(describe)?;
    Ok(Some(path.to_owned()))
}

fn write_snapshot(dir: &Path, data: &str) -> Result<(), String> {
    let json: serde_json::Value = serde_json::from_str(data).map_err(|_| "ساخت فایل پشتیبان ناموفق بود.")?;
    if !json["patients"].is_array() || !json["visits"].is_array() || !json["settings"].is_object() {
        return Err("اطلاعات پشتیبان کامل نیست. فایل قبلی حفظ شد.".into());
    }
    replace(&dir.join(AUTO), data.as_bytes()).map_err(describe)
}

// Only the native picker can set the destination. No path is accepted from JS.
#[tauri::command]
pub async fn write_auto_backup(app: tauri::AppHandle, data: String) -> Result<(), String> {
    let dir = folder(&config(&app)?)?.ok_or("پوشهٔ پشتیبان را انتخاب کنید.")?;
    write_snapshot(&dir, &data)
}

#[tauri::command]
pub async fn save_manual_backup(app: tauri::AppHandle, data: String, timestamp: String) -> Result<Option<String>, String> {
    if timestamp.len() > 24 || !timestamp.bytes().all(|b| b.is_ascii_digit() || b == b'_') {
        return Err("زمان فایل پشتیبان معتبر نیست.".into());
    }
    let mut dialog = rfd::AsyncFileDialog::new()
        .add_filter("JSON", &["json"])
        .set_file_name(format!("nasim_rahayi_backup_{timestamp}.json"));
    if let Ok(Some(dir)) = folder(&config(&app)?) {
        if dir.is_dir() {
            dialog = dialog.set_directory(dir);
        }
    }
    let Some(file) = dialog.save_file().await else { return Ok(None) };
    if !file.path().extension().and_then(|s| s.to_str()).is_some_and(|s| s.eq_ignore_ascii_case("json")) {
        return Err("پسوند فایل پشتیبان باید json باشد.".into());
    }
    replace(file.path(), data.as_bytes()).map_err(describe)?;
    Ok(Some(file.file_name()))
}

#[cfg(test)]
mod tests {
    use super::*;
    const SAMPLE: &str = r#"{"patients":[{"name":"آزمایشی"}],"visits":[],"settings":{}}"#;

    #[test]
    fn remembers_folder_and_replaces_one_snapshot() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path().join("نسیم رهایی");
        fs::create_dir(&dir).unwrap();
        let cfg = root.path().join("folder.json");
        assert_eq!(folder(&cfg).unwrap(), None);
        replace(&cfg, &serde_json::to_vec(&dir).unwrap()).unwrap();
        let saved = folder(&cfg).unwrap().unwrap();
        assert_eq!(saved, dir);
        write_snapshot(&saved, SAMPLE).unwrap();
        let next = SAMPLE.replace("آزمایشی", "جدید");
        write_snapshot(&saved, &next).unwrap();
        assert_eq!(fs::read_to_string(dir.join(AUTO)).unwrap(), next);
        assert_eq!(fs::read_dir(dir).unwrap().count(), 1);
    }

    #[test]
    fn rejects_incomplete_data_and_missing_directory() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path();
        write_snapshot(dir, SAMPLE).unwrap();
        assert!(write_snapshot(dir, "{}").is_err());
        assert!(write_snapshot(dir, "{").is_err());
        assert!(write_snapshot(&dir.join("missing"), SAMPLE).is_err());
        assert_eq!(fs::read_to_string(dir.join(AUTO)).unwrap(), SAMPLE);
    }

    #[cfg(windows)]
    #[test]
    fn locked_file_survives_failed_replace_and_retry() {
        use std::os::windows::fs::OpenOptionsExt;
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join(AUTO);
        fs::write(&target, "previous").unwrap();
        let lock = fs::OpenOptions::new().read(true).share_mode(0).open(&target).unwrap();
        assert!(write_snapshot(dir.path(), SAMPLE).is_err());
        drop(lock);
        assert_eq!(fs::read_to_string(&target).unwrap(), "previous");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
        write_snapshot(dir.path(), SAMPLE).unwrap();
        assert_eq!(fs::read_to_string(target).unwrap(), SAMPLE);
    }
}
