//! Files the phone brings from the person's computers. They land in the app's own
//! folder, which the Files app shows; the phone never shares files itself.
use assistant_file_receiver::{Answer, Receiver, Step};
use std::sync::{Mutex, MutexGuard, OnceLock};
use tauri::Manager;
use tauri_plugin_opener::OpenerExt;

fn receiver(app: &tauri::AppHandle) -> Result<MutexGuard<'static, Receiver>, String> {
    static RECEIVER: OnceLock<Mutex<Receiver>> = OnceLock::new();
    let parts = app.path().app_local_data_dir().map_err(|e| e.to_string())?.join("file-transfers");
    Ok(RECEIVER.get_or_init(|| Mutex::new(Receiver::new(parts))).lock().unwrap_or_else(|e| e.into_inner()))
}

#[tauri::command]
pub async fn assistant_mobile_files_receive(app: tauri::AppHandle, transfer: String, step: Step) -> Result<Answer, String> {
    let folder = app.path().document_dir().map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || receiver(&app)?.step(&transfer, step, &folder)).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn assistant_mobile_files_write(app: tauri::AppHandle, request: tauri::ipc::Request<'_>) -> Result<(), String> {
    let transfer = request.headers().get("transfer").and_then(|value| value.to_str().ok()).ok_or("This file is no longer arriving.")?;
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else { return Err("The file could not be saved.".into()); };
    receiver(&app)?.write(transfer, bytes)
}

/// iOS opens a file of another app through the Files app, which previews it and shares it on.
#[tauri::command]
pub async fn assistant_mobile_files_open(app: tauri::AppHandle, transfer: String) -> Result<(), String> {
    const FAILED: &str = "This file could not be opened here. It is in the Files app.";
    let path = receiver(&app)?.saved(&transfer)?;
    if cfg!(target_os = "ios") {
        let url = tauri::Url::from_file_path(&path).map_err(|_| FAILED)?;
        app.opener().open_url(url.as_str().replacen("file://", "shareddocuments://", 1), None::<&str>).map_err(|_| FAILED.into())
    } else {
        app.opener().open_path(path.to_string_lossy(), None::<&str>).map_err(|_| FAILED.into())
    }
}
