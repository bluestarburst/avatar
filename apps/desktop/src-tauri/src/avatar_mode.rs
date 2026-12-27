//! Avatar mode: one native-owned preference for the merged Assistant app.
//! Off (default): no overlay. On: the desktop avatar overlay.
//! Beside it: whether she may move the person's windows. One setting instead of a question each time.
//! The mode's character is not applied here: the app writes it into the saved
//! Avatar profile, which alone writes the character into Hermes.
use serde::{Deserialize, Serialize};
use std::{fs, io::Write, path::PathBuf};
use tauri::Manager;

const FILE: &str = "avatar-mode.json";
/// Fresh installs keep Avatar mode off until the person enables it.
pub const DEFAULT_ENABLED: bool = false;
/// Display name for the built-in Avatar-mode character (SOUL body lives in Hermes).
#[allow(dead_code)]
pub const DEFAULT_AVATAR_PERSONA_NAME: &str = "Avatar";
/// Display name when Avatar mode is off.
#[allow(dead_code)]
pub const DEFAULT_ASSISTANT_PERSONA_NAME: &str = "Assistant";
/// The native overlay is qualified on macOS (NSPanel) and Windows (layered,
/// click-through Win32 window). Other platforms switch the character only
/// until their overlay port lands.
pub const OVERLAY_SUPPORTED: bool = cfg!(any(target_os = "macos", target_os = "windows"));
const AVATAR_WINDOW: &str = "avatar";

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Stored {
    version: u8,
    enabled: bool,
    #[serde(default = "yes")]
    move_windows: bool,
}

fn yes() -> bool { true }

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    enabled: bool,
    overlay_supported: bool,
    /// The person's choice for her moving their windows.
    move_windows: bool,
    /// With hobbies on here she may, whatever that choice says.
    hobbies: bool,
}

static OWNER: std::sync::OnceLock<tokio::sync::Mutex<()>> = std::sync::OnceLock::new();

fn path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    app.path().app_data_dir().map(|dir| dir.join(FILE)).map_err(|_| "App storage is unavailable.".into())
}

/// Missing or unreadable preferences mean the defaults: Avatar mode off.
fn stored(app: &tauri::AppHandle) -> Stored {
    path(app).ok().and_then(|path| fs::read(path).ok()).filter(|bytes| bytes.len() <= 4096)
        .and_then(|bytes| serde_json::from_slice::<Stored>(&bytes).ok()).filter(|stored| stored.version == 1)
        .unwrap_or(Stored { version: 1, enabled: DEFAULT_ENABLED, move_windows: true })
}

pub fn enabled(app: &tauri::AppHandle) -> bool { stored(app).enabled }

/// Whether she may move the person's windows: asked to, or for fun. The overlay asks before each time.
pub fn may_move_windows(app: &tauri::AppHandle) -> bool {
    crate::hermes_backend::hobbies_on() || stored(app).move_windows
}

fn write(app: &tauri::AppHandle, value: &Stored) -> Result<(), String> {
    let path = path(app)?;
    let dir = path.parent().ok_or("App storage is unavailable.")?;
    fs::create_dir_all(dir).map_err(|_| "App storage is unavailable.")?;
    let mut file = tempfile::NamedTempFile::new_in(dir).map_err(|_| "Avatar mode could not be saved.")?;
    file.write_all(&serde_json::to_vec(value).map_err(|e| e.to_string())?)
        .and_then(|_| file.as_file().sync_all())
        .map_err(|_| "Avatar mode could not be saved.")?;
    file.persist(&path).map_err(|_| "Avatar mode could not be saved.")?;
    Ok(())
}

/// Create or remove the overlay. No-op where unsupported.
fn present(app: &tauri::AppHandle, on: bool) -> Result<(), String> {
    on_main(app, move |app| if on { show(app) } else { tauri_plugin_assistant_avatar_overlay::deactivate(app) })
}

fn on_main(app: &tauri::AppHandle, change: impl FnOnce(&tauri::AppHandle) -> Result<(), String> + Send + 'static) -> Result<(), String> {
    if !OVERLAY_SUPPORTED { return Ok(()); }
    let handle = app.clone();
    let (sender, receiver) = std::sync::mpsc::channel();
    app.run_on_main_thread(move || {
        let _ = sender.send(change(&handle));
    }).map_err(|error| error.to_string())?;
    receiver.recv_timeout(std::time::Duration::from_secs(10)).map_err(|_| "The avatar overlay did not respond.".to_string())?
}

fn show(app: &tauri::AppHandle) -> Result<(), String> {
    tauri_plugin_assistant_avatar_overlay::activate(app)?;
    if app.get_webview_window(AVATAR_WINDOW).is_some() {
        return Ok(());
    }
    // Same window contract the separate Avatar shell declared statically.
    let builder = tauri::WebviewWindowBuilder::new(app, AVATAR_WINDOW, tauri::WebviewUrl::App("avatar.html".into()))
        .title("Avatar")
        .inner_size(1340.0, 1100.0)
        .decorations(false)
        .always_on_top(true)
        .accept_first_mouse(true)
        .visible(tauri_plugin_assistant_avatar_overlay::is_shown(app));
    #[cfg(target_os = "macos")]
    let builder = builder.transparent(true);
    // WebView2 needs a transparent host window as well as a transparent page.
    // The plugin's Win32 owner (attached by the page) supplies click-through
    // outside the avatar, per-monitor DPI placement and edge sitting. The
    // window is created without a taskbar entry or DWM shadow so the
    // transparent overscan never draws a frame.
    #[cfg(target_os = "windows")]
    let builder = builder
        .resizable(false)
        .transparent(true)
        .background_color(tauri::window::Color(0, 0, 0, 0))
        .skip_taskbar(true)
        .shadow(false)
        .focused(false);
    builder.build().map(|_| ()).map_err(|error| error.to_string())
}

/// At launch, restore the overlay when it was on.
pub fn restore(app: &tauri::AppHandle) {
    if enabled(app) {
        if let Err(error) = present(app, true) {
            eprintln!("[assistant-avatar] overlay could not start: {error}");
        }
    }
}

pub fn status(app: &tauri::AppHandle) -> Status {
    let stored = stored(app);
    Status { enabled: stored.enabled, overlay_supported: OVERLAY_SUPPORTED, move_windows: stored.move_windows, hobbies: crate::hermes_backend::hobbies_on() }
}

/// She is on one of the person's computers at a time; the main window decides which
/// (`characterPresence.ts`). Being away hides her here and changes no preference.
pub async fn set_here(app: tauri::AppHandle, here: bool) -> Result<Status, String> {
    let window_app = app.clone();
    tauri::async_runtime::spawn_blocking(move || on_main(&window_app, move |app| tauri_plugin_assistant_avatar_overlay::set_here(app, here)))
        .await.map_err(|_| "The avatar overlay change stopped unexpectedly.".to_string())??;
    Ok(status(&app))
}

pub async fn set(app: tauri::AppHandle, on: bool) -> Result<Status, String> {
    let _owner = OWNER.get_or_init(|| tokio::sync::Mutex::new(())).lock().await;
    write(&app, &Stored { enabled: on, ..stored(&app) })?;
    let overlay_app = app.clone();
    tauri::async_runtime::spawn_blocking(move || present(&overlay_app, on))
        .await.map_err(|_| "The avatar overlay change stopped unexpectedly.".to_string())??;
    Ok(status(&app))
}

pub async fn set_move_windows(app: &tauri::AppHandle, on: bool) -> Result<(), String> {
    let _owner = OWNER.get_or_init(|| tokio::sync::Mutex::new(())).lock().await;
    write(app, &Stored { move_windows: on, ..stored(app) })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stored_preference_rejects_unknown_shapes() {
        assert!(serde_json::from_str::<Stored>(r#"{"version":1,"enabled":true}"#).is_ok_and(|stored| stored.move_windows));
        assert!(serde_json::from_str::<Stored>(r#"{"version":1,"enabled":true,"move_windows":false}"#).is_ok_and(|stored| !stored.move_windows));
        assert!(serde_json::from_str::<Stored>(r#"{"version":1,"enabled":true,"x":1}"#).is_err());
        assert!(serde_json::from_str::<Stored>(r#"{"enabled":true}"#).is_err());
    }

    #[test]
    fn default_avatar_mode_is_off_and_names_no_character() {
        assert!(!DEFAULT_ENABLED);
        assert_eq!(DEFAULT_AVATAR_PERSONA_NAME, "Avatar");
        assert_eq!(DEFAULT_ASSISTANT_PERSONA_NAME, "Assistant");
    }
}
