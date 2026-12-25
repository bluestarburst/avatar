//! Opt-in enrolled-device inference hosting. OpenRTC carries frames; this module
//! stores the host toggle and proxies shaped requests to the Developer API gateway.
use assistant_developer_api::Gateway;
use serde::{Deserialize, Serialize};
use std::{fs, path::PathBuf, sync::Arc};
use tauri::Manager;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    #[serde(default)]
    pub enabled: bool,
}

impl Default for Settings {
    fn default() -> Self {
        Self { enabled: false }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub settings: Settings,
}

fn path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|p| p.join("inference-hosting.json"))
        .map_err(|e| e.to_string())
}

fn parse_settings(bytes: &[u8]) -> Result<Settings, String> {
    // Windows editors can prefix UTF-8 JSON with a byte-order mark.
    let json = bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(bytes);
    serde_json::from_slice(json)
        .map_err(|_| "The saved inference hosting settings are unreadable.".to_string())
}

pub fn read(app: &tauri::AppHandle) -> Result<Settings, String> {
    match fs::read(path(app)?) {
        Ok(bytes) => parse_settings(&bytes),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Settings::default()),
        Err(error) => Err(error.to_string()),
    }
}

pub fn write(app: &tauri::AppHandle, settings: &Settings) -> Result<(), String> {
    let path = path(app)?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let bytes = serde_json::to_vec_pretty(settings).map_err(|e| e.to_string())?;
    fs::write(&path, bytes).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).ok();
    }
    Ok(())
}

pub fn status(app: &tauri::AppHandle) -> Result<Status, String> {
    Ok(Status {
        settings: read(app)?,
    })
}

pub fn configure(app: &tauri::AppHandle, settings: Settings) -> Result<Status, String> {
    write(app, &settings)?;
    status(app)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyRequest {
    pub method: String,
    pub path: String,
    #[serde(default)]
    pub body: Option<String>,
    /// Work nobody is waiting for. It is declined unless this computer is idle.
    #[serde(default)]
    pub background: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyResponse {
    pub status: u16,
    #[serde(default)]
    pub headers: std::collections::BTreeMap<String, String>,
    pub body: String,
}

/// Forward an enrolled-peer inference call when hosting is enabled. Authentication
/// is the OpenRTC session; grants use the Developer API shared-model list.
pub async fn proxy(
    app: &tauri::AppHandle,
    gateway: Arc<Gateway>,
    request: ProxyRequest,
) -> Result<assistant_developer_api::EnrolledProxyResponse, String> {
    if !read(app)?.enabled {
        return Err("Inference hosting is disabled on this computer.".into());
    }
    let since = crate::avatar_mind::now_ms();
    let background = request.background && request.body.is_some();
    if background && !crate::avatar_activity::quiet(app, 60).await { return Ok(in_use()); }
    let serve = gateway.proxy_enrolled_inference(request.method, request.path, request.body, crate::strata_engine::managed_inference_target().await);
    if !background { return serve.await; }
    // Dropping the request also stops the model, so a reply here never waits for it.
    tokio::select! {
        reply = serve => reply,
        () = crate::avatar_activity::until_interrupted(since) => Ok(in_use()),
    }
}

/// An answer rather than an error, so the other computer knows to ask again later.
fn in_use() -> assistant_developer_api::EnrolledProxyResponse {
    assistant_developer_api::EnrolledProxyResponse {
        status: 503,
        headers: std::collections::BTreeMap::from([("content-type".into(), "application/json".into())]),
        body: serde_json::json!({ "error": { "message": "This computer is in use." } }).to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_utf8_settings_preserve_explicit_consent() {
        assert!(parse_settings("\u{feff}{\"enabled\":true}".as_bytes()).unwrap().enabled);
        assert!(!parse_settings("\u{feff}{}".as_bytes()).unwrap().enabled);
        assert!(parse_settings("\u{feff}{".as_bytes()).is_err());
    }

    #[test]
    fn settings_default_off() {
        assert!(!Settings::default().enabled);
    }
}