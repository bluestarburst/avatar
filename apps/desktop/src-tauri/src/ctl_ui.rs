//! `avatar ui …`: hands a request to the open Avatar window and waits for
//! its answer, so an agent runs the same code a button or setting runs instead
//! of a second copy of it. The window answers through
//! `assistant_desktop_ctl_ui_reply`.
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicU64, Ordering},
        Mutex, OnceLock,
    },
    time::Duration,
};
use tauri::Emitter;
use tokio::sync::oneshot;

pub const REQUEST_EVENT: &str = "assistant://ctl-ui-request";

type Reply = Result<Value, String>;

fn pending() -> &'static Mutex<HashMap<String, oneshot::Sender<Reply>>> {
    static PENDING: OnceLock<Mutex<HashMap<String, oneshot::Sender<Reply>>>> = OnceLock::new();
    PENDING.get_or_init(Default::default)
}

/// How long the window may take. Reads answer at once; an action such as a
/// model download or a prompt runs as long as it does in the UI.
fn reply_limit(kind: &str) -> Duration {
    if kind == "call" { Duration::from_secs(60 * 60) } else { Duration::from_secs(30) }
}

struct Pending(String);
impl Drop for Pending {
    fn drop(&mut self) {
        pending().lock().unwrap_or_else(|e| e.into_inner()).remove(&self.0);
    }
}

pub async fn request(app: &tauri::AppHandle, kind: &str, action: Option<String>, args: Value) -> Reply {
    request_window(app, "main", REQUEST_EVENT, json!({ "kind": kind, "action": action, "args": args }), reply_limit(kind)).await
}

/// Sends `payload` (plus a fresh `id`) to one window and waits for its
/// `assistant_desktop_ctl_ui_reply`.
pub async fn request_window(app: &tauri::AppHandle, window: &str, event: &str, mut payload: Value, limit: Duration) -> Reply {
    static NEXT: AtomicU64 = AtomicU64::new(1);
    let id = format!("ctl-ui-{}", NEXT.fetch_add(1, Ordering::Relaxed));
    let (sender, receiver) = oneshot::channel();
    pending().lock().unwrap_or_else(|e| e.into_inner()).insert(id.clone(), sender);
    let _guard = Pending(id.clone());
    payload["id"] = json!(id);
    app.emit_to(window, event, payload).map_err(|e| format!("Cannot reach the {window} window: {e}"))?;
    match tokio::time::timeout(limit, receiver).await {
        Ok(Ok(reply)) => reply,
        Ok(Err(_)) => Err(format!("The {window} window closed before it answered.")),
        Err(_) => Err(format!("The {window} window did not answer. Is it open? Check `avatar doctor`.")),
    }
}

/// The window's answer to one request. An unknown or already answered id is ignored.
pub fn reply(id: &str, result: Option<Value>, error: Option<String>) {
    let sender = pending().lock().unwrap_or_else(|e| e.into_inner()).remove(id);
    if let Some(sender) = sender {
        let _ = sender.send(match error {
            Some(error) => Err(error),
            None => Ok(result.unwrap_or(Value::Null)),
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_reply_reaches_only_its_own_request() {
        let (sender, receiver) = oneshot::channel();
        pending().lock().unwrap().insert("ctl-ui-test".into(), sender);
        reply("ctl-ui-other", Some(json!(1)), None);
        reply("ctl-ui-test", None, Some("refused".into()));
        assert_eq!(receiver.await.unwrap(), Err("refused".to_string()));
        assert!(!pending().lock().unwrap().contains_key("ctl-ui-test"));
    }
}
