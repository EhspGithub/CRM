use reqwest::Client;
use semver::Version;
use sha2::{Digest, Sha256};
use std::io::Write;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use tauri::Manager;

static INSTALLING: AtomicBool = AtomicBool::new(false);
const MAX_BYTES: u64 = 128 * 1024 * 1024;

fn filename(version: &str, kind: &str) -> Result<String, String> {
    let v = Version::parse(version).map_err(|_| "Invalid version")?;
    if !v.pre.is_empty() || !v.build.is_empty() || v <= Version::parse(env!("CARGO_PKG_VERSION")).unwrap() {
        return Err("Expected newer stable version".into());
    }
    let suffix = match kind {
        "exe" => "-Setup.exe",
        "msi" => ".msi",
        _ => return Err("Unknown installer type".into()),
    };
    Ok(format!("NasimRahayi-Windows-v{v}{suffix}"))
}

async fn download(app: &tauri::AppHandle, version: &str, kind: &str, digest: &str)
    -> Result<tempfile::NamedTempFile, String>
{
    let name = filename(version, kind)?;
    let client = Client::builder().https_only(true).user_agent("NasimRahayi-Updater")
        .connect_timeout(Duration::from_secs(15)).timeout(Duration::from_secs(180))
        .build().map_err(|_| "Network unavailable")?;
    // Cross-check the mirror against the source release independently of the WebView.
    let api = format!("https://api.github.com/repos/EhspGithub/CRM/releases/tags/v{version}");
    let release: serde_json::Value = client.get(api).send().await.and_then(|r| r.error_for_status())
        .map_err(|_| "Release unavailable")?.json().await.map_err(|_| "Invalid release")?;
    if release["tag_name"] != format!("v{version}") || release["draft"] != false || release["prerelease"] != false {
        return Err("Invalid release".into());
    }
    let size = release["assets"].as_array().and_then(|assets| assets.iter()
        .find(|a| a["name"] == name && a["digest"] == digest && a["state"] == "uploaded"))
        .and_then(|a| a["size"].as_u64()).filter(|s| (1..=MAX_BYTES).contains(s))
        .ok_or("Source and mirror do not match")?;
    let url = format!("https://github.com/EhspGithub/CRM-Nasim-Download/releases/download/v{version}/{name}");
    let mut response = client.get(url).send().await.and_then(|r| r.error_for_status())
        .map_err(|_| "Download failed")?;
    let dir = app.path().app_cache_dir().map_err(|e| e.to_string())?.join("installers");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let mut file = tempfile::Builder::new().prefix("NasimRahayi-").suffix(&format!(".{kind}"))
        .tempfile_in(dir).map_err(|e| e.to_string())?;
    let mut hash = Sha256::new();
    let mut total = 0;
    while let Some(chunk) = response.chunk().await.map_err(|_| "Download interrupted")? {
        total += chunk.len() as u64;
        if total > size { return Err("Unexpected download size".into()); }
        hash.update(&chunk);
        file.write_all(&chunk).map_err(|e| e.to_string())?;
    }
    if total != size || format!("sha256:{:x}", hash.finalize()) != digest {
        return Err("Installer verification failed".into());
    }
    file.as_file().sync_all().map_err(|e| e.to_string())?;
    Ok(file)
}

async fn run(app: &tauri::AppHandle, version: &str, kind: &str, digest: &str) -> Result<bool, String> {
    let file = download(app, version, kind, digest).await?;
    let choice = rfd::AsyncMessageDialog::new()
        .set_title("به‌روزرسانی نسیم رهایی")
        .set_description(format!("نسخهٔ {version} دریافت و بررسی شد. برنامه بسته و نصب آغاز شود؟"))
        .set_buttons(rfd::MessageButtons::YesNo).show().await;
    if choice != rfd::MessageDialogResult::Yes { return Ok(false); }
    // Release the write handle before asking Windows to run the installer.
    let path = file.into_temp_path();
    let installer: &std::path::Path = path.as_ref();
    let mut command = if kind == "msi" {
        let root = std::env::var_os("SystemRoot").ok_or("Missing Windows directory")?;
        let mut cmd = std::process::Command::new(std::path::PathBuf::from(root).join("System32/msiexec.exe"));
        cmd.arg("/i").arg(installer);
        cmd
    } else {
        std::process::Command::new(installer)
    };
    let state = app.state::<super::DbState>();
    let conn = state.conn.lock().map_err(|_| "Database busy")?;
    conn.execute_batch("PRAGMA wal_checkpoint(PASSIVE);").map_err(|e| e.to_string())?;
    let kept = path.keep().map_err(|e| e.to_string())?;
    if let Err(e) = command.spawn() {
        let _ = std::fs::remove_file(kept);
        return Err(e.to_string());
    }
    drop(conn);
    app.exit(0);
    Ok(true)
}

#[tauri::command]
pub async fn install_update(app: tauri::AppHandle, version: String, kind: String, digest: String) -> Result<bool, String> {
    if INSTALLING.swap(true, Ordering::AcqRel) { return Err("Install already in progress".into()); }
    let result = run(&app, &version, &kind, &digest).await;
    INSTALLING.store(false, Ordering::Release);
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn accepts_only_new_stable_windows_installers() {
        assert_eq!(filename("99.1.0", "exe").unwrap(), "NasimRahayi-Windows-v99.1.0-Setup.exe");
        assert_eq!(filename("99.1.0", "msi").unwrap(), "NasimRahayi-Windows-v99.1.0.msi");
        for v in ["1.0.0", env!("CARGO_PKG_VERSION"), "99.1.0-rc", "99.1.0/other"] {
            assert!(filename(v, "exe").is_err());
        }
        assert!(filename("99.1.0", "cmd").is_err());
    }
}
