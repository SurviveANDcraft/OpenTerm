//! "Open in MyExplorer" for the Files view, plus a one-click install when it
//! isn't there yet: download the latest installer from its GitHub releases,
//! run the setup wizard, then open the path once it finishes.
//!
//! MyExplorer takes a path on its command line: a folder opens as is, a file
//! opens its folder with the file selected. A second launch hands over to the
//! running instance.

use std::path::PathBuf;
use std::time::Duration;

const REPO: &str = "SurviveANDcraft/MyExplorer";
const EXE: &str = "myexplorer-app.exe";

/// The installed exe: the install location the NSIS installer records, or its
/// per-user default.
fn installed_exe() -> Option<PathBuf> {
    let from_registry = winreg::RegKey::predef(winreg::enums::HKEY_CURRENT_USER)
        .open_subkey(r"Software\Microsoft\Windows\CurrentVersion\Uninstall\MyExplorer")
        .and_then(|k| k.get_value::<String, _>("InstallLocation"))
        .ok()
        .map(|loc| PathBuf::from(loc.trim().trim_matches('"')).join(EXE));
    let default = std::env::var_os("LOCALAPPDATA").map(|d| PathBuf::from(d).join("MyExplorer").join(EXE));
    [from_registry, default].into_iter().flatten().find(|p| p.is_file())
}

/// Explorer-style path: backslashes, no `\\?\` prefix.
pub fn windows_path(path: &str) -> String {
    let p = path.replace('/', "\\");
    p.strip_prefix(r"\\?\").map(str::to_string).unwrap_or(p)
}

fn launch(exe: &PathBuf, path: &str) -> Result<(), String> {
    std::process::Command::new(exe).arg(windows_path(path)).spawn().map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn myexplorer_installed() -> bool {
    installed_exe().is_some()
}

/// Finds the latest release's `*-setup.exe` and downloads it to a temp file.
async fn download_installer() -> Result<PathBuf, String> {
    let client = reqwest::Client::builder()
        .user_agent("OpenTerm")
        .timeout(Duration::from_secs(300))
        .build()
        .map_err(|e| e.to_string())?;
    let release: serde_json::Value = client
        .get(format!("https://api.github.com/repos/{REPO}/releases/latest"))
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
        .and_then(|r| r.error_for_status())
        .map_err(|e| format!("Couldn't reach GitHub: {e}"))?
        .json()
        .await
        .map_err(|e| e.to_string())?;
    let asset = release["assets"]
        .as_array()
        .and_then(|a| {
            a.iter().find(|x| x["name"].as_str().is_some_and(|n| n.to_ascii_lowercase().ends_with("-setup.exe")))
        })
        .ok_or("The latest MyExplorer release has no installer")?;
    let url = asset["browser_download_url"].as_str().ok_or("Installer link missing")?;
    let name = asset["name"].as_str().unwrap_or("MyExplorer-setup.exe");
    let bytes = client
        .get(url)
        .send()
        .await
        .and_then(|r| r.error_for_status())
        .map_err(|e| format!("Download failed: {e}"))?
        .bytes()
        .await
        .map_err(|e| format!("Download failed: {e}"))?;
    let dest = std::env::temp_dir().join(name);
    std::fs::write(&dest, &bytes).map_err(|e| e.to_string())?;
    Ok(dest)
}

/// Opens `path` in MyExplorer, installing it first if needed. Returns false
/// when the user closed the setup wizard without installing.
#[tauri::command]
pub async fn open_in_myexplorer(path: String) -> Result<bool, String> {
    if let Some(exe) = installed_exe() {
        launch(&exe, &path)?;
        return Ok(true);
    }
    let installer = download_installer().await?;
    // The wizard runs in front; we wait for it to close.
    let status = tauri::async_runtime::spawn_blocking(move || {
        let s = std::process::Command::new(&installer).status();
        let _ = std::fs::remove_file(&installer);
        s
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| format!("Couldn't start the installer: {e}"))?;
    // The installer may offer to launch the app itself; either way the path
    // goes to it (a second launch hands over to the running instance).
    match installed_exe() {
        Some(exe) => {
            launch(&exe, &path)?;
            Ok(true)
        }
        None if status.success() => Err("MyExplorer installed, but its app wasn't found".into()),
        None => Ok(false),
    }
}
