//! Local OpenAI adapter for tools using a selected enrolled Avatar computer.
//! No remote URL, transport credential or network route belongs to the tool.
use axum::{
    extract::{DefaultBodyLimit, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
    Router,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{sync::Arc, time::Duration};
use subtle::ConstantTimeEq;
use tauri::Manager;
use tokio::sync::Semaphore;

#[derive(Deserialize, serde::Serialize, Clone)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Config {
    device_id: String,
    port: u16,
    token: String,
}
struct Client {
    app: tauri::AppHandle,
    config: Config,
    chats: Semaphore,
    catalogs: Semaphore,
}

// One listener per application. Selecting a different host rotates the local
// credential and port so existing sessions cannot send prompts to a new peer.
static LISTENER: tokio::sync::Mutex<Option<(Config, tokio::task::JoinHandle<()>)>> =
    tokio::sync::Mutex::const_new(None);

pub async fn restore(app: tauri::AppHandle) {
    if let Err(error) = assistant_desktop_inference_client(app, None).await {
        eprintln!("Could not restore enrolled inference: {error}");
    }
}

#[tauri::command]
pub async fn assistant_desktop_inference_client(
    app: tauri::AppHandle,
    device_id: Option<String>,
) -> Result<Option<String>, String> {
    let mut owner = LISTENER.lock().await;
    let path = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("inference-client.json");
    let localhost = std::net::Ipv4Addr::LOCALHOST;
    if device_id.as_deref() == Some("") {
        if path.exists() {
            std::fs::remove_file(&path).map_err(|e| e.to_string())?;
        }
        if let Some((_, task)) = owner.take() {
            task.abort();
        }
        return Ok(None);
    }
    if let Some((active, task)) = owner.as_ref() {
        if !task.is_finished() && device_id.as_ref().is_none_or(|id| *id == active.device_id) {
            return Ok(Some(active.device_id.clone()));
        }
    }
    let (config, listener) = if let Some(device_id) = device_id {
        let paired = assistant_conversation_store::execute_pairing(
            &app,
            assistant_conversation_store::PairingRepositoryRequest::GetPairedDevice {
                device_id: device_id.clone(),
            },
        )?;
        if paired.payload.is_null() || !paired.payload["revokedAt"].is_null() {
            return Err("Select an enrolled computer.".into());
        }
        let listener = tokio::net::TcpListener::bind((localhost, 0))
            .await
            .map_err(|e| e.to_string())?;
        let config = Config {
            device_id,
            port: listener.local_addr().map_err(|e| e.to_string())?.port(),
            token: uuid::Uuid::new_v4().to_string(),
        };
        let tmp =
            tempfile::NamedTempFile::new_in(path.parent().unwrap()).map_err(|e| e.to_string())?;
        serde_json::to_writer(tmp.as_file(), &config).map_err(|e| e.to_string())?;
        tmp.persist(&path).map_err(|e| e.to_string())?;
        (config, listener)
    } else {
        let bytes = match std::fs::read(&path) {
            Ok(bytes) => bytes,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e.to_string()),
        };
        let config: Config = serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
        if config.token.len() < 32 || config.port == 0 || config.device_id.is_empty() {
            return Err("Invalid enrolled inference settings.".into());
        }
        let listener = tokio::net::TcpListener::bind((localhost, config.port))
            .await
            .map_err(|e| e.to_string())?;
        (config, listener)
    };
    let selected = config.device_id.clone();
    if let Some((_, task)) = owner.take() {
        task.abort();
    }
    *owner = Some((config.clone(), tokio::spawn(serve(app, config, listener))));
    Ok(Some(selected))
}

async fn serve(app: tauri::AppHandle, config: Config, listener: tokio::net::TcpListener) {
    let router = Router::new()
        .route(
            "/v1/models",
            get(|State(client), headers: HeaderMap| forward(client, headers, None)),
        )
        .route(
            "/v1/chat/completions",
            post(|State(client), headers: HeaderMap, body: String| {
                forward(client, headers, Some(body))
            }),
        )
        .layer(DefaultBodyLimit::max(256 * 1024))
        .with_state(Arc::new(Client {
            app,
            config,
            chats: Semaphore::new(2),
            catalogs: Semaphore::new(8),
        }));
    if let Err(error) = axum::serve(listener, router).await {
        eprintln!("Avatar inference client stopped: {error}");
    }
}

fn authorized(headers: &HeaderMap, token: &str) -> bool {
    !headers.contains_key("origin")
        && headers
            .get("authorization")
            .is_some_and(|h| bool::from(h.as_bytes().ct_eq(format!("Bearer {token}").as_bytes())))
}

async fn forward(client: Arc<Client>, headers: HeaderMap, body: Option<String>) -> Response {
    if !authorized(&headers, &client.config.token) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    // A long generation and OpenCode's title request can occupy both chat
    // permits. Session creation must still be able to discover the catalog.
    let (slots, timeout) = if body.is_some() {
        (&client.chats, 320)
    } else {
        (&client.catalogs, 20)
    };
    let Ok(_permit) = slots.try_acquire() else {
        return StatusCode::TOO_MANY_REQUESTS.into_response();
    };
    let (method, path) = if body.is_some() {
        ("POST", "/inference/v1/chat/completions")
    } else {
        ("GET", "/inference/v1/models")
    };
    let mut request = json!({"type":"inference.request", "version":1, "requestId":uuid::Uuid::new_v4().to_string(), "method":method, "path":path});
    if let Some(body) = body {
        request["body"] = Value::String(body);
    }
    if request.to_string().len() > 256 * 1024 {
        return StatusCode::PAYLOAD_TOO_LARGE.into_response();
    }
    let args = json!({"deviceId":client.config.device_id, "request":request});
    let call = crate::ctl_ui::request(&client.app, "call", Some("inference.request".into()), args);
    let reply = match tokio::time::timeout(Duration::from_secs(timeout), call).await {
        Ok(Ok(value)) => value,
        Ok(Err(err)) => {
            return (
                StatusCode::BAD_GATEWAY,
                axum::Json(json!({"error":{"message":err}})),
            )
                .into_response()
        }
        Err(_) => return StatusCode::GATEWAY_TIMEOUT.into_response(),
    };
    let status = reply["status"]
        .as_u64()
        .and_then(|n| StatusCode::from_u16(n as u16).ok())
        .unwrap_or(StatusCode::BAD_GATEWAY);
    let mime = match reply["headers"]["content-type"].as_str() {
        Some(value) if value.starts_with("text/event-stream") => "text/event-stream",
        _ => "application/json",
    };
    (
        status,
        [("content-type", mime)],
        reply["body"].as_str().unwrap_or_default().to_owned(),
    )
        .into_response()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_the_local_bearer_without_a_browser_origin_is_accepted() {
        let mut headers = HeaderMap::new();
        assert!(!authorized(&headers, "secret"));
        headers.insert("authorization", "Bearer secret".parse().unwrap());
        assert!(!authorized(&headers, "other"));
        assert!(authorized(&headers, "secret"));
        headers.insert("origin", "https://example.org".parse().unwrap());
        assert!(!authorized(&headers, "secret"));
    }
}
