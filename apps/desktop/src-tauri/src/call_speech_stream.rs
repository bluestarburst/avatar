//! One Hermes `/api/audio/speak-stream` session for an in-call clause.
//!
//! The socket is Hermes' public loopback WebSocket. The management server's
//! session token is the loopback credential; Webapp socket tickets are not
//! used here. PCM is forwarded as it arrives. `{"stop":true}` is barge-in.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Duration;

use base64::{engine::general_purpose::STANDARD, Engine};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tauri::Emitter;
use tokio::sync::watch;
use tokio_tungstenite::{
    connect_async_with_config,
    tungstenite::{protocol::WebSocketConfig, Message},
};

const CHUNK_BYTES: usize = 9_600;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SpeakOutcome {
    Streamed,
    Fallback,
}

struct LiveSpeech {
    stop: watch::Sender<bool>,
}

fn live_speech() -> &'static Mutex<HashMap<String, LiveSpeech>> {
    static LIVE: std::sync::OnceLock<Mutex<HashMap<String, LiveSpeech>>> = std::sync::OnceLock::new();
    LIVE.get_or_init(|| Mutex::new(HashMap::new()))
}

pub fn stop(request_id: Option<&str>) {
    let Ok(live) = live_speech().lock() else { return };
    match request_id {
        Some(id) => {
            if let Some(speech) = live.get(id) { let _ = speech.stop.send(true); }
        }
        None => {
            for speech in live.values() { let _ = speech.stop.send(true); }
        }
    }
}

pub async fn speak(app: &tauri::AppHandle, request_id: String, text: String) -> Result<SpeakOutcome, String> {
    let text = text.trim();
    if request_id.is_empty() || request_id.len() > 128 || text.is_empty() || text.len() > 800 {
        return Err("Call speech request is invalid.".into());
    }
    let (base, token) = crate::hermes_backend::management_speech_socket()?;
    let mut url = reqwest::Url::parse(&base).map_err(|_| "Hermes speech stream is unavailable.".to_string())?;
    url.set_scheme("ws").map_err(|_| "Hermes speech stream is unavailable.".to_string())?;
    url.set_path("/api/audio/speak-stream");
    // No profile: Hermes keeps plugin voices per profile and Avatar's is in the
    // main home. In any other, Hermes would speak with its online default.
    url.query_pairs_mut().append_pair("token", &token);
    let (stop_tx, stop_rx) = watch::channel(false);
    {
        let mut live = live_speech().lock().map_err(|_| "Call speech is unavailable.".to_string())?;
        if let Some(previous) = live.insert(request_id.clone(), LiveSpeech { stop: stop_tx }) {
            let _ = previous.stop.send(true);
        }
    }
    let emit_app = app.clone();
    let emit_id = request_id.clone();
    let outcome = run_speak_stream(url.as_str(), text, stop_rx, move |pcm| {
        let _ = emit_app.emit("assistant-call-speech", json!({
            "requestId": emit_id,
            "pcm": STANDARD.encode(pcm),
        }));
    }).await;
    if let Ok(mut live) = live_speech().lock() { live.remove(&request_id); }
    outcome
}

pub async fn run_speak_stream(
    url: &str,
    text: &str,
    mut stop: watch::Receiver<bool>,
    mut on_pcm: impl FnMut(&[u8]) + Send,
) -> Result<SpeakOutcome, String> {
    if *stop.borrow() { return Err("Call speech stopped.".into()); }
    let config = WebSocketConfig::default().max_message_size(Some(1024 * 1024)).max_frame_size(Some(1024 * 1024));
    let connect = tokio::time::timeout(Duration::from_secs(10), connect_async_with_config(url, Some(config), false));
    let (mut socket, _) = connect.await.map_err(|_| "Hermes speech stream did not connect.".to_string())?
        .map_err(|_| "Hermes speech stream did not connect.".to_string())?;
    if *stop.borrow() {
        let _ = socket.send(Message::Text(r#"{"stop":true}"#.into())).await;
        return Err("Call speech stopped.".into());
    }
    let opened = socket.send(Message::Text(json!({"text": text, "done": true}).to_string().into())).await;
    if opened.is_err() { return Ok(SpeakOutcome::Fallback); }
    let mut produced = false;
    let mut started = false;
    loop {
        tokio::select! {
            biased;
            changed = stop.changed() => {
                if changed.is_err() || *stop.borrow() {
                    let _ = socket.send(Message::Text(r#"{"stop":true}"#.into())).await;
                    return Err("Call speech stopped.".into());
                }
            }
            incoming = socket.next() => {
                let Some(message) = incoming else {
                    return if produced { Err("Hermes speech stream ended early.".into()) } else { Ok(SpeakOutcome::Fallback) };
                };
                match message.map_err(|_| "Hermes speech stream failed.".to_string())? {
                    Message::Text(body) => match serde_json::from_str::<Value>(&body).ok().as_ref().and_then(|value| value.get("type")).and_then(Value::as_str) {
                        Some("start") => {
                            let value: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
                            let rate = value.get("sample_rate").and_then(Value::as_u64).unwrap_or(0);
                            let channels = value.get("channels").and_then(Value::as_u64).unwrap_or(0);
                            if rate != 24_000 || channels != 1 {
                                let _ = socket.send(Message::Text(r#"{"stop":true}"#.into())).await;
                                return if produced { Err("Hermes speech stream is not 24 kHz mono.".into()) } else { Ok(SpeakOutcome::Fallback) };
                            }
                            started = true;
                        }
                        Some("end") => return if produced { Ok(SpeakOutcome::Streamed) } else { Ok(SpeakOutcome::Fallback) },
                        Some("fallback") => return if produced { Ok(SpeakOutcome::Streamed) } else { Ok(SpeakOutcome::Fallback) },
                        _ => {}
                    },
                    Message::Binary(bytes) => {
                        if !started || bytes.is_empty() || bytes.len() % 2 != 0 {
                            let _ = socket.send(Message::Text(r#"{"stop":true}"#.into())).await;
                            return if produced { Err("Hermes speech stream sent invalid audio.".into()) } else { Ok(SpeakOutcome::Fallback) };
                        }
                        for chunk in bytes.chunks(CHUNK_BYTES) {
                            on_pcm(chunk);
                            produced = true;
                        }
                    }
                    Message::Ping(payload) => { let _ = socket.send(Message::Pong(payload)).await; }
                    Message::Close(_) => return if produced { Err("Hermes speech stream ended early.".into()) } else { Ok(SpeakOutcome::Fallback) },
                    _ => {}
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::{SinkExt, StreamExt};
    use tokio::net::TcpListener;
    use tokio_tungstenite::accept_async;

    async fn pair() -> (String, tokio::task::JoinHandle<tokio_tungstenite::WebSocketStream<tokio::net::TcpStream>>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            accept_async(stream).await.unwrap()
        });
        (format!("ws://{address}/api/audio/speak-stream"), server)
    }

    #[tokio::test]
    async fn forwards_24khz_pcm_and_ignores_a_late_fallback() {
        let (url, server) = pair().await;
        let speak = tokio::spawn(async move {
            let mut heard = Vec::new();
            let outcome = run_speak_stream(&url, "Hello.", watch::channel(false).1, |chunk| heard.extend_from_slice(chunk)).await.unwrap();
            (outcome, heard)
        });
        let mut socket = server.await.unwrap();
        let opened = socket.next().await.unwrap().unwrap();
        let Message::Text(text) = opened else { panic!("expected text"); };
        assert!(text.contains("\"done\":true"));
        socket.send(Message::Text(r#"{"type":"start","sample_rate":24000,"channels":1}"#.into())).await.unwrap();
        socket.send(Message::Binary(vec![1, 0, 2, 0, 3, 0].into())).await.unwrap();
        socket.send(Message::Text(r#"{"type":"fallback"}"#.into())).await.unwrap();
        let (outcome, heard) = speak.await.unwrap();
        assert_eq!(outcome, SpeakOutcome::Streamed);
        assert_eq!(heard, vec![1, 0, 2, 0, 3, 0]);
    }

    #[tokio::test]
    async fn non_streaming_rate_is_one_fallback_without_pcm() {
        let (url, server) = pair().await;
        let speak = tokio::spawn(async move {
            let mut heard = Vec::new();
            let outcome = run_speak_stream(&url, "Hello.", watch::channel(false).1, |chunk| heard.extend_from_slice(chunk)).await.unwrap();
            (outcome, heard)
        });
        let mut socket = server.await.unwrap();
        let _ = socket.next().await;
        socket.send(Message::Text(r#"{"type":"start","sample_rate":16000,"channels":1}"#.into())).await.unwrap();
        let stopped = socket.next().await.unwrap().unwrap();
        let Message::Text(text) = stopped else { panic!("expected stop"); };
        assert_eq!(&*text, r#"{"stop":true}"#);
        let (outcome, heard) = speak.await.unwrap();
        assert_eq!(outcome, SpeakOutcome::Fallback);
        assert!(heard.is_empty());
    }

    #[tokio::test]
    async fn stop_and_hangup_send_the_public_barge_in_frame() {
        let (url, server) = pair().await;
        let (stop_tx, stop_rx) = watch::channel(false);
        let speak = tokio::spawn(async move {
            run_speak_stream(&url, "Hello.", stop_rx, |_| {}).await
        });
        let mut socket = server.await.unwrap();
        let _ = socket.next().await;
        stop_tx.send(true).unwrap();
        let stopped = socket.next().await.unwrap().unwrap();
        let Message::Text(text) = stopped else { panic!("expected stop"); };
        assert_eq!(&*text, r#"{"stop":true}"#);
        assert_eq!(speak.await.unwrap().unwrap_err(), "Call speech stopped.");
    }
}
