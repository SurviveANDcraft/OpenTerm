//! Streamer mode: spot streaming/recording software, and take OpenTerm's
//! windows out of screen capture on request.
//!
//! Detection is a plain process-list check (one ToolHelp snapshot, ~1 ms),
//! polled by the frontend every few seconds. "Running" is not the same as
//! "live", but it's the moment a stream can start, so that's when the
//! protections should already be up.

use tauri::{AppHandle, Manager};

/// Executable (lower-cased) → the name shown to the user.
const KNOWN_APPS: &[(&str, &str)] = &[
    ("obs64.exe", "OBS Studio"),
    ("obs32.exe", "OBS Studio"),
    ("obs.exe", "OBS Studio"),
    ("streamlabs obs.exe", "Streamlabs"),
    ("streamlabs desktop.exe", "Streamlabs"),
    ("xsplit.core.exe", "XSplit"),
    ("xsplitbroadcaster.exe", "XSplit"),
    ("twitchstudio.exe", "Twitch Studio"),
    ("prismlivestudio.exe", "PRISM Live Studio"),
    ("vmix64.exe", "vMix"),
    ("vmix.exe", "vMix"),
    ("meld studio.exe", "Meld Studio"),
    ("meldstudio.exe", "Meld Studio"),
    ("lightstream studio.exe", "Lightstream"),
    ("bdcam.exe", "Bandicam"),
    ("camtasia.exe", "Camtasia"),
    ("camtasiastudio.exe", "Camtasia"),
    ("camrecorder.exe", "Camtasia"),
    ("loom.exe", "Loom"),
    ("screenpal.exe", "ScreenPal"),
    ("action.exe", "Mirillis Action!"),
    ("screenrec.exe", "ScreenRec"),
    ("riverside.exe", "Riverside"),
];

/// Display names of the streaming/recording apps running right now, deduped,
/// in the order of `KNOWN_APPS`.
#[tauri::command]
pub fn streamer_detect() -> Vec<String> {
    let procs = crate::usage::snapshot_processes();
    let mut out: Vec<String> = Vec::new();
    for (exe, label) in KNOWN_APPS {
        if procs.iter().any(|p| p.name == *exe) && !out.iter().any(|o| o == label) {
            out.push((*label).to_string());
        }
    }
    out
}

/// Hide (or show again) every OpenTerm window from screen capture. Docked
/// browser panes are child webviews of the main window, so they go with it.
///
/// Returns "excluded" when the window vanishes from captures entirely
/// (Windows 10 2004+), "blacked" when only the older black-box mode was
/// available, or "none" once capture is allowed again.
#[tauri::command]
pub fn streamer_set_capture_hidden(app: AppHandle, hidden: bool) -> Result<String, String> {
    #[cfg(windows)]
    {
        use windows::Win32::UI::WindowsAndMessaging::{
            SetWindowDisplayAffinity, WDA_EXCLUDEFROMCAPTURE, WDA_MONITOR, WDA_NONE,
        };
        let mut mode = if hidden { "excluded" } else { "none" };
        let mut any = false;
        for (_, w) in app.webview_windows() {
            let Ok(h) = w.hwnd() else { continue };
            any = true;
            unsafe {
                if !hidden {
                    let _ = SetWindowDisplayAffinity(h, WDA_NONE);
                } else if SetWindowDisplayAffinity(h, WDA_EXCLUDEFROMCAPTURE).is_err() {
                    SetWindowDisplayAffinity(h, WDA_MONITOR).map_err(|e| e.to_string())?;
                    mode = "blacked";
                }
            }
        }
        if !any {
            return Err("no window".into());
        }
        Ok(mode.to_string())
    }
    #[cfg(not(windows))]
    {
        let _ = (app, hidden);
        Err("unsupported".into())
    }
}
