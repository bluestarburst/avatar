//! Debug-only, USB-forwarded diagnostics for a physical iOS companion.
//!
//! This is not an OpenRTC transport or product API. It exposes only a small,
//! redacted event projection on loopback so `iproxy` can inspect a real-device
//! conversation test without receiving prompts, responses, audio, or secrets.

use std::{
    collections::VecDeque,
    io::{Read, Write},
    net::{Ipv4Addr, TcpListener, TcpStream},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Mutex, OnceLock,
    },
    thread,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use serde_json::{json, Map, Value};

pub const DEVICE_DEBUG_PORT: u16 = 48_123;
const MAX_EVENTS: usize = 512;
const MAX_REQUEST_BYTES: usize = 2_048;

struct DeviceDebugState {
    started: AtomicBool,
    cursor: AtomicU64,
    events: Mutex<VecDeque<Value>>,
}

static STATE: OnceLock<Arc<DeviceDebugState>> = OnceLock::new();

fn state() -> &'static Arc<DeviceDebugState> {
    STATE.get_or_init(|| {
        Arc::new(DeviceDebugState {
            started: AtomicBool::new(false),
            cursor: AtomicU64::new(0),
            events: Mutex::new(VecDeque::with_capacity(MAX_EVENTS)),
        })
    })
}

pub fn start() -> Result<(), String> {
    let state = Arc::clone(state());
    if state.started.swap(true, Ordering::AcqRel) {
        return Ok(());
    }
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, DEVICE_DEBUG_PORT))
        .map_err(|error| format!("could not bind iOS debug loopback port: {error}"))?;
    listener
        .set_nonblocking(true)
        .map_err(|error| format!("could not configure iOS debug loopback port: {error}"))?;
    thread::Builder::new()
        .name("assistant-ios-debug".to_string())
        .spawn(move || serve(listener, state))
        .map_err(|error| format!("could not start iOS debug loopback server: {error}"))?;
    Ok(())
}

pub fn record_frontend_event(raw: &str) -> Result<(), String> {
    let raw: Value =
        serde_json::from_str(raw).map_err(|_| "device debug event must be JSON".to_string())?;
    let mut event =
        sanitize_event(raw).ok_or_else(|| "device debug event was rejected".to_string())?;
    let state = state();
    let cursor = state.cursor.fetch_add(1, Ordering::AcqRel) + 1;
    event["cursor"] = json!(cursor);
    event["atMs"] = json!(now_millis());
    let mut events = state
        .events
        .lock()
        .map_err(|_| "device debug event lock failed".to_string())?;
    if events.len() == MAX_EVENTS {
        events.pop_front();
    }
    events.push_back(event);
    Ok(())
}

fn serve(listener: TcpListener, state: Arc<DeviceDebugState>) {
    loop {
        match listener.accept() {
            Ok((stream, _)) => handle(stream, &state),
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                thread::sleep(Duration::from_millis(25))
            }
            Err(_) => thread::sleep(Duration::from_millis(100)),
        }
    }
}

fn handle(mut stream: TcpStream, state: &DeviceDebugState) {
    let _ = stream.set_read_timeout(Some(Duration::from_millis(500)));
    let mut request = [0_u8; MAX_REQUEST_BYTES];
    let bytes = match stream.read(&mut request) {
        Ok(bytes) if bytes > 0 => bytes,
        _ => return,
    };
    let request = String::from_utf8_lossy(&request[..bytes]);
    let mut parts = request
        .lines()
        .next()
        .unwrap_or_default()
        .split_whitespace();
    let (method, target, version) = (parts.next(), parts.next(), parts.next());
    if method != Some("GET") || version.is_none() || parts.next().is_some() {
        return write_response(&mut stream, 404, json!({"error":"not_found"}));
    }
    match target {
        Some("/health") => {
            let event_count = state
                .events
                .lock()
                .map(|events| events.len())
                .unwrap_or_default();
            write_response(
                &mut stream,
                200,
                json!({"ok":true,"port":DEVICE_DEBUG_PORT,"eventCount":event_count,"latestCursor":state.cursor.load(Ordering::Acquire)}),
            );
        }
        Some(target) if target.starts_with("/v1/events") => {
            let (after, limit) = parse_events_query(target);
            let events = state
                .events
                .lock()
                .map(|events| {
                    events
                        .iter()
                        .filter(|event| event["cursor"].as_u64().unwrap_or_default() > after)
                        .take(limit)
                        .cloned()
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default();
            let next_cursor = events
                .last()
                .and_then(|event| event["cursor"].as_u64())
                .unwrap_or(after);
            write_response(
                &mut stream,
                200,
                json!({"events":events,"nextCursor":next_cursor}),
            );
        }
        _ => write_response(&mut stream, 404, json!({"error":"not_found"})),
    }
}

fn parse_events_query(target: &str) -> (u64, usize) {
    let query = target
        .split_once('?')
        .map(|(_, query)| query)
        .unwrap_or_default();
    let mut after = 0;
    let mut limit = 100;
    for part in query.split('&') {
        let Some((key, value)) = part.split_once('=') else {
            continue;
        };
        match key {
            "after" => after = value.parse().unwrap_or(0),
            "limit" => limit = value.parse::<usize>().unwrap_or(100).clamp(1, 100),
            _ => {}
        }
    }
    (after, limit)
}

fn write_response(stream: &mut TcpStream, status: u16, body: Value) {
    let body = body.to_string();
    let reason = if status == 200 { "OK" } else { "Not Found" };
    let _ = write!(stream, "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
}

fn sanitize_event(raw: Value) -> Option<Value> {
    let raw = raw.as_object()?;
    let kind = safe_value(raw.get("kind")?, 48)?;
    if !matches!(
        kind.as_str(),
        "app-mounted"
            | "mesh-started"
            | "mesh-start-failed"
            | "conversation-trace"
            | "conversation-event"
            | "conversation-ack"
            | "outbox-dispatch"
            | "outbox-dispatch-failed"
            | "deep-link-received"
            | "device-enrollment-complete"
    ) {
        return None;
    }
    let mut event = Map::new();
    event.insert("kind".to_string(), json!(kind));
    for key in [
        "traceKind",
        "conversationType",
        "workspaceKind",
        "deviceId",
        "peerDeviceId",
        "senderDeviceId",
        "targetDeviceId",
        "sessionId",
        "runId",
        "messageId",
        "commandId",
        "eventKind",
        "enrollmentStatus",
        "outboxAction",
        "errorCode",
        "diagnosticTerms",
        "stage",
        "httpStatus",
        "reason",
        "attempt",
        "terminal",
        "webOrigin",
        "linkSource",
        "linkAction",
        "runtimeDeviceIds",
        "runtimeConversationHostIds",
        "runtimeRouteStates",
        "runtimeRoutePeerIds",
        "innerHeight",
        "visualHeight",
        "visualOffsetTop",
        "visualPageTop",
        "scrollY",
        "layoutHeight",
        "shellTop",
        "shellHeight",
        "screenHeight",
        "shellBottom",
        "stageBottom",
        "chatBottom",
        "footerBottom",
        "composerBottom",
        "safeTop",
        "safeBottom",
        "streamSequence",
        "textLength",
        "audioSessionConfigured",
        "audioCategory",
        "audioMode",
        "audioOutputs",
        "webAudioSession",
    ] {
        if let Some(value) = raw.get(key).and_then(|value| safe_value(value, 512)) {
            event.insert(key.to_string(), json!(value));
        }
    }
    Some(Value::Object(event))
}

fn safe_value(value: &Value, limit: usize) -> Option<String> {
    let value = value.as_str()?;
    let safe = value
        .chars()
        .filter(|character| {
            character.is_ascii_alphanumeric() || matches!(character, '-' | '_' | '.' | ':')
        })
        .take(limit)
        .collect::<String>();
    (!safe.is_empty()).then_some(safe)
}

fn now_millis() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redacts_prompt_and_error_text() {
        let event = sanitize_event(json!({
            "kind":"conversation-trace",
            "traceKind":"runtime-device-snapshot",
            "messageId":"message-1",
            "runtimeDeviceIds":"desktop-1,mobile-1",
            "runtimeConversationHostIds":"desktop-1",
            "prompt":"do not expose this",
            "error":"nor this",
            "metadata":"nor native metadata"
        }))
        .expect("sanitized event");
        assert_eq!(event["messageId"], "message-1");
        assert_eq!(event["runtimeDeviceIds"], "desktop-1mobile-1");
        assert_eq!(event["runtimeConversationHostIds"], "desktop-1");
        assert!(event.get("prompt").is_none());
        assert!(event.get("error").is_none());
        assert!(event.get("metadata").is_none());
    }

    #[test]
    fn rejects_unrecognised_event_kinds() {
        assert!(sanitize_event(json!({"kind":"arbitrary","prompt":"secret"})).is_none());
    }
}
