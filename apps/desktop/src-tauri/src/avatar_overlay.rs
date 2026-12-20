//! Desktop overlay settings: avatar mode, custom VRM storage and tray placement mirrors.
use serde::Serialize;
use std::path::PathBuf;
use tauri::AppHandle;
use tauri_plugin_dialog::DialogExt;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OverlaySettingsStatus {
    enabled: bool,
    overlay_supported: bool,
    vrm_enabled: bool,
    custom_model_installed: bool,
    model_id: Option<String>,
    tts_auto_response: bool,
}

fn snapshot(app: &AppHandle) -> Result<OverlaySettingsStatus, String> {
    let picker = tauri_plugin_assistant_avatar_overlay::overlay_picker_status(app)?;
    let tts = crate::local_tts::preferences(app)?;
    Ok(OverlaySettingsStatus {
        enabled: crate::avatar_mode::enabled(app),
        overlay_supported: crate::avatar_mode::OVERLAY_SUPPORTED,
        vrm_enabled: picker.vrm_enabled,
        custom_model_installed: picker.custom_model_installed,
        model_id: picker.model_id,
        tts_auto_response: tts.auto_response,
    })
}

#[tauri::command]
pub async fn assistant_desktop_overlay_settings(
    app: AppHandle,
    enabled: Option<bool>,
    vrm_enabled: Option<bool>,
    tts_auto_response: Option<bool>,
) -> Result<OverlaySettingsStatus, String> {
    if let Some(enabled) = enabled {
        crate::avatar_mode::set(app.clone(), enabled).await?;
    }
    if let Some(vrm_enabled) = vrm_enabled {
        tauri_plugin_assistant_avatar_overlay::set_vrm_enabled(&app, vrm_enabled)?;
    }
    if let Some(auto_response) = tts_auto_response {
        crate::local_tts::set_preferences(&app, Some(auto_response))?;
    }
    snapshot(&app)
}

#[tauri::command]
pub async fn assistant_desktop_overlay_choose_vrm(app: AppHandle) -> Result<OverlaySettingsStatus, String> {
    let handle = app.clone();
    tauri::async_runtime::spawn_blocking(move || choose_vrm(&handle))
        .await
        .map_err(|_| "VRM import stopped unexpectedly.".to_string())??;
    snapshot(&app)
}

fn choose_vrm(app: &AppHandle) -> Result<(), String> {
    let Some(path) = app
        .dialog()
        .file()
        .add_filter("VRM model", &["vrm"])
        .blocking_pick_file()
    else {
        return Ok(());
    };
    let path: PathBuf = path.into_path().map_err(|_| "Selected VRM could not be opened.".to_string())?;
    tauri_plugin_assistant_avatar_overlay::import_model_from_path(app, &path).map(|_| ())
}

#[tauri::command]
pub async fn assistant_desktop_overlay_action(app: AppHandle, id: String) -> Result<(), String> {
    let handle = app.clone();
    tauri::async_runtime::spawn_blocking(move || overlay_action_on_main(&handle, &id))
        .await
        .map_err(|_| "Overlay action stopped unexpectedly.".to_string())?
}

fn overlay_action_on_main(app: &AppHandle, id: &str) -> Result<(), String> {
    let (sender, receiver) = std::sync::mpsc::channel();
    let action = id.to_owned();
    let handle = app.clone();
    app.run_on_main_thread(move || {
        let _ = sender.send(tauri_plugin_assistant_avatar_overlay::settings_action_from_app(&handle, &action));
    })
    .map_err(|error| error.to_string())?;
    receiver
        .recv_timeout(std::time::Duration::from_secs(30))
        .map_err(|_| "The overlay action did not finish.".to_string())?
}