use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};

const CALLBACK_EVENT: &str = "assistant-oauth-callback";
const FIRST_PORT: u16 = 1431;
const MAX_REQUEST_BYTES: usize = 32 * 1024;

#[derive(Default)]
pub struct OAuthCallbackState {
    port: Mutex<Option<u16>>,
    expected: Mutex<Option<(String, String)>>,
    pending: Mutex<Option<String>>,
}

// Start once at desktop startup, as Plutonium does. The listener never runs
// in a release build; a failed bind leaves provider auth visibly unavailable.
pub fn start_debug_callback_server(app: AppHandle) -> Result<u16, String> {
    if !cfg!(debug_assertions) {
        return Err("Loopback OAuth callbacks are disabled in release builds.".into());
    }
    let (port, listener) = (FIRST_PORT..FIRST_PORT + 10)
        .find_map(|port| {
            TcpListener::bind(("127.0.0.1", port))
                .ok()
                .map(|listener| (port, listener))
        })
        .ok_or_else(|| "No Assistant debug OAuth callback port is available.".to_string())?;
    listener
        .set_nonblocking(true)
        .map_err(|error| error.to_string())?;
    *app.state::<OAuthCallbackState>()
        .port
        .lock()
        .map_err(|error| error.to_string())? = Some(port);
    std::thread::spawn(move || serve_callbacks(listener, app));
    Ok(port)
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CallbackServerStatus {
    running: bool,
    port: Option<u16>,
}

#[tauri::command]
pub fn assistant_desktop_callback_server_status(app: AppHandle) -> CallbackServerStatus {
    if !cfg!(debug_assertions) {
        return CallbackServerStatus {
            running: false,
            port: None,
        };
    }
    let port = app
        .state::<OAuthCallbackState>()
        .port
        .lock()
        .ok()
        .and_then(|value| *value);
    let running = port.is_some_and(health_check);
    CallbackServerStatus {
        running,
        port: if running { port } else { None },
    }
}

#[tauri::command]
pub fn assistant_desktop_oauth_uses_loopback() -> bool {
    cfg!(debug_assertions)
}

#[tauri::command]
pub fn assistant_desktop_expect_oauth_callback(
    app: AppHandle,
    state: String,
    provider: String,
) -> Result<(), String> {
    if !cfg!(debug_assertions)
        || !valid_state(&state)
        || !matches!(provider.as_str(), "google" | "apple")
    {
        return Err("Invalid Assistant debug OAuth callback request.".into());
    }
    if !assistant_desktop_callback_server_status(app.clone()).running {
        return Err("Assistant debug OAuth callback server is unavailable.".into());
    }
    expect_callback(&app.state::<OAuthCallbackState>(), state, provider)
}

#[tauri::command]
pub fn assistant_desktop_take_oauth_callback(app: AppHandle) -> Option<String> {
    app.state::<OAuthCallbackState>()
        .pending
        .lock()
        .ok()?
        .take()
}

#[tauri::command]
pub fn assistant_desktop_cancel_oauth_callback(app: AppHandle, state: String) {
    if let Ok(mut expected) = app.state::<OAuthCallbackState>().expected.lock() {
        if expected
            .as_ref()
            .is_some_and(|(current, _)| current == &state)
        {
            *expected = None;
        }
    }
}

fn serve_callbacks(listener: TcpListener, app: AppHandle) {
    loop {
        match listener.accept() {
            Ok((stream, _)) => handle_connection(stream, &app),
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                std::thread::sleep(Duration::from_millis(50));
            }
            Err(_) => break,
        }
    }
    if let Ok(mut port) = app.state::<OAuthCallbackState>().port.lock() {
        *port = None;
    }
}

fn handle_connection(mut stream: TcpStream, app: &AppHandle) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
    let mut buffer = [0_u8; MAX_REQUEST_BYTES];
    let Ok(size) = stream.read(&mut buffer) else {
        return;
    };
    let request = String::from_utf8_lossy(&buffer[..size]);
    let target = request
        .lines()
        .next()
        .and_then(|line| line.strip_prefix("GET "))
        .and_then(|line| line.split_once(' '))
        .map(|(target, _)| target);
    if target == Some("/health") {
        respond(&mut stream, "200 OK", "ok");
        return;
    }
    // Callback credentials stay in the pending native handoff. The browser
    // follows a server redirect to a fixed, query-free result page.
    if target == Some("/auth/complete") {
        respond(
            &mut stream,
            "200 OK",
            "Sign-in complete. Return to Assistant.",
        );
        return;
    }
    if target == Some("/auth/rejected") {
        respond(
            &mut stream,
            "200 OK",
            "This sign-in callback was not accepted.",
        );
        return;
    }
    let accepted = accept_callback(&app.state::<OAuthCallbackState>(), target);
    let _ = stream.write_all(callback_redirect_response(accepted).as_bytes());
    if accepted {
        // The event carries no credential; only the existing frontend consumer
        // can take the pending callback through the existing permitted command.
        let _ = app.emit(CALLBACK_EVENT, ());
        if let Some(window) = app.get_webview_window("main") {
            let _ = window.show();
            let _ = window.set_focus();
        }
    }
}

fn expect_callback(
    state: &OAuthCallbackState,
    request_state: String,
    provider: String,
) -> Result<(), String> {
    // Use the same lock order as acceptance: an old request must not refill
    // pending delivery between clearing it and installing a new expectation.
    let mut expected = state
        .expected
        .lock()
        .map_err(|_| "Assistant callback state unavailable.".to_string())?;
    let mut pending = state
        .pending
        .lock()
        .map_err(|_| "Assistant callback state unavailable.".to_string())?;
    *pending = None;
    *expected = Some((request_state, provider));
    Ok(())
}

fn accept_callback(state: &OAuthCallbackState, target: Option<&str>) -> bool {
    // Keep validation, native delivery and consumption of the expectation under
    // one lock so concurrent requests cannot overwrite an accepted handoff.
    let Ok(mut expected) = state.expected.lock() else {
        return false;
    };
    let Some((expected_state, expected_provider)) = expected.as_ref() else {
        return false;
    };
    let Some(port) = state.port.lock().ok().and_then(|guard| *guard) else {
        return false;
    };
    let Some(callback) = target
        .and_then(|target| verified_callback_url(target, port, expected_state, expected_provider))
    else {
        return false;
    };
    let Ok(mut pending) = state.pending.lock() else {
        return false;
    };
    *pending = Some(callback);
    *expected = None;
    true
}

fn callback_redirect_response(accepted: bool) -> String {
    let location = if accepted {
        "/auth/complete"
    } else {
        "/auth/rejected"
    };
    format!("HTTP/1.1 303 See Other\r\nLocation: {location}\r\nContent-Length: 0\r\nCache-Control: no-store\r\nPragma: no-cache\r\nReferrer-Policy: no-referrer\r\nContent-Security-Policy: default-src 'none'\r\nConnection: close\r\n\r\n")
}

fn health_check(port: u16) -> bool {
    let address = SocketAddr::from(([127, 0, 0, 1], port));
    let Ok(mut stream) = TcpStream::connect_timeout(&address, Duration::from_secs(1)) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_secs(1)));
    if stream
        .write_all(b"GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n")
        .is_err()
    {
        return false;
    }
    let mut response = [0_u8; 64];
    stream.read(&mut response).ok().is_some_and(|size| {
        String::from_utf8_lossy(&response[..size]).starts_with("HTTP/1.1 200 OK")
    })
}

fn verified_callback_url(
    target: &str,
    port: u16,
    expected_state: &str,
    expected_provider: &str,
) -> Option<String> {
    if target.len() > 24 * 1024 || !target.starts_with("/auth/callback?") {
        return None;
    }
    let url = url::Url::parse(&format!("http://127.0.0.1:{port}{target}")).ok()?;
    if url.path() != "/auth/callback" || url.fragment().is_some() {
        return None;
    }
    let mut state = None;
    let mut provider = None;
    let mut token = None;
    for (key, value) in url.query_pairs() {
        let slot = match key.as_ref() {
            "state" => &mut state,
            "provider" => &mut provider,
            "custom_token" => &mut token,
            _ => return None,
        };
        if slot.replace(value.into_owned()).is_some() {
            return None;
        }
    }
    let token = token?;
    if state.as_deref() != Some(expected_state)
        || provider.as_deref() != Some(expected_provider)
        || token.len() > 16 * 1024
        || token.split('.').count() != 3
        || !token
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
    {
        return None;
    }
    Some(url.to_string())
}

fn valid_state(value: &str) -> bool {
    (32..=128).contains(&value.len())
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

fn respond(stream: &mut TcpStream, status: &str, message: &str) {
    let body = format!(
        "<!doctype html><meta charset=\"utf-8\"><title>Assistant sign-in</title><p>{message}</p>"
    );
    let response = format!(
        "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nContent-Security-Policy: default-src 'none'\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = stream.write_all(response.as_bytes());
}

#[cfg(test)]
mod tests {
    use super::{
        accept_callback, callback_redirect_response, expect_callback, valid_state,
        verified_callback_url, OAuthCallbackState,
    };

    #[test]
    fn accepts_only_the_expected_one_use_callback() {
        let state = "abcdefghijklmnopqrstuvwxyzABCDEF";
        let callback = "/auth/callback?provider=google&state=abcdefghijklmnopqrstuvwxyzABCDEF&custom_token=header.payload.signature";
        assert_eq!(
            verified_callback_url(callback, 1431, state, "google").as_deref(),
            Some("http://127.0.0.1:1431/auth/callback?provider=google&state=abcdefghijklmnopqrstuvwxyzABCDEF&custom_token=header.payload.signature")
        );
        assert!(verified_callback_url(callback, 1431, state, "apple").is_none());
        assert!(
            verified_callback_url(&format!("{callback}&state={state}"), 1431, state, "google")
                .is_none()
        );
        assert!(verified_callback_url(
            "/auth/callback?provider=google&state=bad&custom_token=header.payload.signature",
            1431,
            state,
            "google"
        )
        .is_none());
        assert!(!valid_state("short"));
    }
    fn expected_callback_state() -> OAuthCallbackState {
        OAuthCallbackState {
            port: std::sync::Mutex::new(Some(1431)),
            expected: std::sync::Mutex::new(Some((
                "abcdefghijklmnopqrstuvwxyzABCDEF".into(),
                "google".into(),
            ))),
            pending: std::sync::Mutex::new(None),
        }
    }

    #[test]
    fn redirects_both_verdicts_without_credentials_or_query_parameters() {
        for (accepted, path) in [(true, "/auth/complete"), (false, "/auth/rejected")] {
            let response = callback_redirect_response(accepted);
            assert!(response.starts_with("HTTP/1.1 303 See Other\r\n"));
            assert!(response.contains(&format!("Location: {path}\r\n")));
            assert!(response.ends_with("\r\n\r\n"));
            assert!(response.contains("Cache-Control: no-store\r\n"));
            assert!(response.contains("Referrer-Policy: no-referrer\r\n"));
            for forbidden in [
                "?",
                "custom_token",
                "header.payload.signature",
                "abcdefghijklmnopqrstuvwxyzABCDEF",
            ] {
                assert!(!response.contains(forbidden));
            }
        }
    }

    #[test]
    fn native_handoff_survives_browser_redirect_and_rejects_replay() {
        let state = expected_callback_state();
        let target = "/auth/callback?provider=google&state=abcdefghijklmnopqrstuvwxyzABCDEF&custom_token=header.payload.signature";
        assert!(accept_callback(&state, Some(target)));
        assert!(!accept_callback(&state, Some(target)));
        assert!(state.expected.lock().unwrap().is_none());
        assert_eq!(
            state.pending.lock().unwrap().take(),
            Some(format!("http://127.0.0.1:1431{target}"))
        );
        assert!(state.pending.lock().unwrap().take().is_none());
    }

    #[test]
    fn rejected_callback_does_not_consume_expected_handoff() {
        let state = expected_callback_state();
        assert!(!accept_callback(
            &state,
            Some("/auth/callback?provider=google&state=bad&custom_token=header.payload.signature")
        ));
        assert!(!accept_callback(&state, None));
        assert!(state.pending.lock().unwrap().is_none());
        assert!(state.expected.lock().unwrap().is_some());
    }

    #[test]
    fn concurrent_callbacks_accept_only_one_native_delivery() {
        let state = std::sync::Arc::new(expected_callback_state());
        let workers: Vec<_> = (0..8).map(|_| {
            let state = state.clone();
            std::thread::spawn(move || accept_callback(&state, Some("/auth/callback?provider=google&state=abcdefghijklmnopqrstuvwxyzABCDEF&custom_token=header.payload.signature")))
        }).collect();
        let accepted = workers
            .into_iter()
            .map(|worker| usize::from(worker.join().unwrap()))
            .sum::<usize>();
        assert_eq!(accepted, 1);
        assert!(state.pending.lock().unwrap().is_some());
    }
    #[test]
    fn expectation_reset_cannot_leave_a_stale_pending_delivery() {
        for _ in 0..64 {
            let state = std::sync::Arc::new(expected_callback_state());
            let barrier = std::sync::Arc::new(std::sync::Barrier::new(2));
            let accept_state = state.clone();
            let accept_barrier = barrier.clone();
            let accept = std::thread::spawn(move || {
                accept_barrier.wait();
                accept_callback(&accept_state, Some("/auth/callback?provider=google&state=abcdefghijklmnopqrstuvwxyzABCDEF&custom_token=header.payload.signature"))
            });
            let reset_state = state.clone();
            let reset = std::thread::spawn(move || {
                barrier.wait();
                expect_callback(
                    &reset_state,
                    "newABCDEFGHIJKLMNOPQRSTUVWXYZ123".into(),
                    "google".into(),
                )
                .unwrap();
            });
            accept.join().unwrap();
            reset.join().unwrap();
            assert!(state.pending.lock().unwrap().is_none());
            assert_eq!(
                state.expected.lock().unwrap().as_ref().unwrap().0,
                "newABCDEFGHIJKLMNOPQRSTUVWXYZ123"
            );
        }
    }
}
