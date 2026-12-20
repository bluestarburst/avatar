//! Authenticated local presentation carriage. Fabric owns discovery, policy,
//! idempotency and audit; this endpoint only reaches the native geometry owner.
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    future::Future,
    pin::Pin,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
};
use subtle::ConstantTimeEq;
use zeroize::Zeroizing;

pub type NativePresentationHandler = Arc<
    dyn Fn(
            NativePresentationCaller,
            String,
            Value,
        ) -> Pin<Box<dyn Future<Output = Result<Value, String>> + Send>>
        + Send
        + Sync,
>;

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NativePresentationCaller {
    pub device_id: String,
    pub profile_id: String,
    pub session_id: String,
    pub run_id: String,
}
impl NativePresentationCaller {
    fn decode(identity: &str) -> Result<Self, String> {
        let invalid =
            || "Presentation caller is not an admitted native Hermes identity.".to_string();
        if identity.len() > 1024 {
            return Err(invalid());
        }
        let data = URL_SAFE_NO_PAD
            .decode(
                identity
                    .strip_prefix("assistant.native-hermes.v1:")
                    .ok_or_else(invalid)?,
            )
            .map_err(|_| invalid())?;
        let caller: Self = serde_json::from_slice(&data).map_err(|_| invalid())?;
        let id = |s: &str, limit| {
            !s.is_empty()
                && s.len() <= limit
                && s.bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"-_:./".contains(&c))
        };
        if !matches!(
            caller.profile_id.as_str(),
            "default" | "builder" | "researcher" | "orchestrator"
        ) || !id(&caller.device_id, 128)
            || !id(&caller.run_id, 128)
            || !id(&caller.session_id, 512)
        {
            return Err(invalid());
        }
        Ok(caller)
    }
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Request {
    version: u32,
    token: String,
    caller_identity: String,
    tool: String,
    arguments: Value,
}

pub(crate) struct NativePresentationEndpoint {
    directory: tempfile::TempDir,
    token: Zeroizing<String>,
    stop: Arc<AtomicBool>,
    thread: Option<std::thread::JoinHandle<()>>,
}
impl NativePresentationEndpoint {
    pub fn start(handler: NativePresentationHandler) -> Result<Self, String> {
        #[cfg(not(target_os = "macos"))]
        {
            let _ = handler;
            Err("Native Avatar presentation is unsupported on this platform.".into())
        }
        #[cfg(target_os = "macos")]
        {
            use std::os::unix::{fs::PermissionsExt, net::UnixListener};
            let directory = tempfile::Builder::new()
                .prefix("avatar-presentation-")
                .tempdir_in("/tmp")
                .map_err(|_| "Presentation directory unavailable.")?;
            std::fs::set_permissions(directory.path(), std::fs::Permissions::from_mode(0o700))
                .map_err(|_| "Presentation directory protection failed.")?;
            let socket = directory.path().join("native.sock");
            let listener =
                UnixListener::bind(&socket).map_err(|_| "Presentation socket unavailable.")?;
            std::fs::set_permissions(&socket, std::fs::Permissions::from_mode(0o600))
                .map_err(|_| "Presentation socket protection failed.")?;
            listener
                .set_nonblocking(true)
                .map_err(|_| "Presentation socket unavailable.")?;
            let mut bytes = Zeroizing::new([0u8; 32]);
            getrandom::fill(bytes.as_mut()).map_err(|_| "Presentation entropy unavailable.")?;
            let token = Zeroizing::new(URL_SAFE_NO_PAD.encode(bytes.as_ref()));
            let credential = Zeroizing::new(token.to_string());
            let stop = Arc::new(AtomicBool::new(false));
            let stopped = stop.clone();
            let thread=std::thread::Builder::new().name("avatar-presentation".into()).spawn(move || {
                while !stopped.load(Ordering::Acquire) {
                    match listener.accept() {
                        Ok((mut stream,_)) => {
                            use std::io::{BufRead, BufReader, Read, Write};
                            // macOS can inherit the listener's nonblocking mode.
                            // Accepted frames may arrive after accept or in pieces;
                            // use bounded blocking IO rather than close on WouldBlock.
                            if stream.set_nonblocking(false).is_err()
                                || stream.set_read_timeout(Some(std::time::Duration::from_secs(2))).is_err()
                                || stream.set_write_timeout(Some(std::time::Duration::from_secs(2))).is_err() {
                                continue;
                            }
                            let mut bytes=Zeroizing::new(Vec::new());
                            let read=BufReader::new((&mut stream).take(65537)).read_until(b'\n', &mut bytes);
                            let result=if read.is_ok() && bytes.len()<=65536 && bytes.last()==Some(&b'\n') {
                                tauri::async_runtime::block_on(async {
                                    let request:Request=serde_json::from_slice(&bytes).map_err(|_| "Invalid presentation request.".to_string())?;
                                    let provided=Zeroizing::new(request.token);
                                    if !bool::from(provided.as_bytes().ct_eq(credential.as_bytes())) || request.version!=1 || !request.arguments.is_object()
                                        || !matches!(request.tool.as_str(), "avatar.inspect_placement"|"avatar.inspect_element"|"avatar.present") {
                                        return Err("Presentation request is unauthorized or unsupported.".into());
                                    }
                                    let caller=NativePresentationCaller::decode(&request.caller_identity)?;
                                    tokio::time::timeout(std::time::Duration::from_secs(5), handler(caller,request.tool,request.arguments)).await
                                        .map_err(|_| "Presentation result is unknown; inspect current state before another action.".to_string())?
                                })
                            } else { Err("Invalid presentation frame.".into()) };
                            let response=match result { Ok(value)=>json!({"version":1,"result":value}), Err(error)=>json!({"version":1,"error":error}) };
                            if let Ok(mut output)=serde_json::to_vec(&response) {
                                if output.len()<=65536 {output.push(b'\n');let _=stream.write_all(&output);}
                            }
                        },
                        Err(error) if error.kind()==std::io::ErrorKind::WouldBlock => std::thread::sleep(std::time::Duration::from_millis(25)),
                        Err(_)=>break,
                    }
                }
            }).map_err(|_| "Presentation endpoint could not start.")?;
            Ok(Self {
                directory,
                token,
                stop,
                thread: Some(thread),
            })
        }
    }
    pub fn token(&self) -> &str {
        &self.token
    }
    pub fn config_path(&self) -> std::path::PathBuf {
        self.directory.path().join("provider.json")
    }
    pub fn socket_path(&self) -> std::path::PathBuf {
        self.directory.path().join("native.sock")
    }
}
impl Drop for NativePresentationEndpoint {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;
    use std::{
        io::{BufRead, BufReader, Write},
        os::unix::net::UnixStream,
        process::{Command, Stdio},
        sync::Mutex,
        time::Duration,
    };
    use wait_timeout::ChildExt;

    #[test]
    #[ignore = "Requires the qualified Hermes MCP Python runtime via ASSISTANT_PRESENTATION_TEST_PYTHON"]
    fn sdk_transport_authenticates_before_native_dispatch_and_retires_its_socket() {
        let python = std::env::var_os("ASSISTANT_PRESENTATION_TEST_PYTHON")
            .expect("Set the installed qualified Hermes Python path");
        assert!(std::path::Path::new(&python).is_absolute());
        let calls = Arc::new(Mutex::new(Vec::new()));
        let recorded = calls.clone();
        let endpoint = NativePresentationEndpoint::start(Arc::new(move |caller, tool, args| {
            recorded.lock().unwrap().push((caller.clone(), tool, args));
            Box::pin(async move {
                Ok(if caller.run_id == "malformed-result" {
                    json!([])
                } else {
                    json!({"status":"accepted", "ownerEpoch":"native-owned-epoch"})
                })
            })
        }))
        .unwrap();
        let socket = endpoint.socket_path();
        // The bearer credential and version are transport guards independent
        // of SDK metadata; an invalid frame must never reach native geometry.
        for (token, version) in [("invalid-token", 1), (endpoint.token(), 2)] {
            let mut stream = UnixStream::connect(&socket).unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(3)))
                .unwrap();
            let mut frame = serde_json::to_vec(&json!({"version":version,"token":token,
                "callerIdentity":format!("assistant.native-hermes.v1:{}", URL_SAFE_NO_PAD.encode(serde_json::to_vec(&json!({"deviceId":"desktop-1", "profileId":"default", "sessionId":"actual-session", "runId":"real-run"})).unwrap())),
                "tool":"avatar.inspect_placement","arguments":{}}))
            .unwrap();
            frame.push(b'\n');
            // The carriage is a byte stream: a frame need not arrive in one
            // write. Keep the authentication check at the completed frame.
            stream.write_all(&frame[..1]).unwrap();
            std::thread::sleep(Duration::from_millis(100));
            stream.write_all(&frame[1..]).unwrap();
            let mut response = String::new();
            BufReader::new(stream).read_line(&mut response).unwrap();
            let reply: Value = serde_json::from_str(&response).unwrap();
            assert!(reply.get("error").is_some());
        }
        assert!(calls.lock().unwrap().is_empty());
        let mut child = crate::hidden_process::command(python)
            .args([
                "-I",
                concat!(
                    env!("CARGO_MANIFEST_DIR"),
                    "/../tests/avatar-presentation-transport.py"
                ),
            ])
            .env_remove("PYTHONHOME")
            .env_remove("PYTHONPATH")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        child
            .stdin
            .take()
            .unwrap()
            .write_all(
                serde_json::to_vec(&json!({
            "source":include_str!("avatar_presentation_mcp.py"), "socket":socket,
            "token":endpoint.token()}))
                .unwrap()
                .as_slice(),
            )
            .unwrap();
        match child.wait_timeout(Duration::from_secs(15)).unwrap() {
            Some(status) => {
                let output = child.wait_with_output().unwrap();
                assert!(
                    status.success(),
                    "SDK transport failed: {}",
                    String::from_utf8_lossy(&output.stderr)
                );
                let proof: Value = serde_json::from_slice(&output.stdout).unwrap();
                assert_eq!(proof["status"], "passed");
            }
            None => {
                let _ = child.kill();
                let _ = child.wait();
                panic!("SDK transport timed out");
            }
        }
        let calls = calls.lock().unwrap();
        assert_eq!(
            calls.len(),
            2,
            "Unauthorized SDK calls must not reach the handler"
        );
        assert_eq!(calls[0].0.device_id, "desktop-1");
        assert_eq!(calls[0].0.profile_id, "default");
        assert_eq!(calls[0].0.session_id, "actual-session");
        assert_eq!(calls[0].0.run_id, "real-run");
        assert_eq!(calls[0].1, "avatar.inspect_placement");
        assert_eq!(calls[0].2, json!({}));
        drop(calls);
        drop(endpoint);
        assert!(!socket.exists(), "Retired native endpoint must be removed");
        assert!(UnixStream::connect(socket).is_err());
    }
}
