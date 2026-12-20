//! Hermes owns the admission fence and idle proof. Assistant can stop only its
//! exact child after a successful prepare/commit; a diagnostic GET is not proof.
use serde_json::{json, Value};
use std::time::Duration;

const LIMIT: usize = 4096;

async fn request(
    base: &str,
    bearer: &str,
    path: &str,
    body: Option<Value>,
) -> Result<Option<Value>, String> {
    let mut url = reqwest::Url::parse(base).map_err(|_| "Hermes retirement address is invalid.")?;
    if url.scheme() != "http"
        || url.host_str() != Some("127.0.0.1")
        || url.port().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || url.path() != "/"
    {
        return Err("Hermes retirement requires its owned loopback server.".into());
    }
    url.set_path(path);
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(3))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| "Hermes retirement client is unavailable.")?;
    let mut builder = if body.is_some() {
        client.post(url)
    } else {
        client.get(url)
    };
    builder = builder.bearer_auth(bearer);
    if let Some(body) = body {
        builder = builder.json(&body);
    }
    let mut response = builder
        .send()
        .await
        .map_err(|_| "Hermes retirement request failed; the process was preserved.")?;
    if response.status() == reqwest::StatusCode::NOT_FOUND {
        return Ok(None);
    }
    if !response.status().is_success() {
        return Err("Hermes retirement request was rejected; the process was preserved.".into());
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| "Hermes retirement response failed.")?
    {
        if chunk.len() > LIMIT.saturating_sub(bytes.len()) {
            return Err("Hermes retirement response is too large.".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&bytes)
        .map(Some)
        .map_err(|_| "Hermes retirement response is invalid.".into())
}

/// The server must be Assistant's exact child or that child's descendant. On
/// Windows the venv `hermes.exe` console-script launcher starts the venv
/// `python.exe`, which itself re-launches the base interpreter, so Hermes
/// reports a grandchild PID. The owned child cannot be reused while its handle
/// is held, so reaching it through the live parent chain still proves ownership.
fn owns_reported_pid(owned: u32, reported: Option<u64>) -> bool {
    let Some(reported) = reported.and_then(|pid| u32::try_from(pid).ok()) else {
        return false;
    };
    reported == owned || descends_through_launchers(owned, reported, parent_pid)
}

const MAX_LAUNCHER_HOPS: usize = 3;

fn descends_through_launchers(owned: u32, reported: u32, parent_of: impl Fn(u32) -> Option<u32>) -> bool {
    let mut current = reported;
    for _ in 0..MAX_LAUNCHER_HOPS {
        match parent_of(current) {
            Some(parent) if parent == owned => return true,
            Some(parent) if parent != 0 && parent != current => current = parent,
            _ => return false,
        }
    }
    false
}

#[cfg(windows)]
fn parent_pid(pid: u32) -> Option<u32> {
    process_parents().into_iter().find(|(id, _)| *id == pid).map(|(_, parent)| parent)
}

/// (pid, parent pid) for every process in one Toolhelp snapshot.
#[cfg(windows)]
pub(crate) fn process_parents() -> Vec<(u32, u32)> {
    use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
    };
    let mut table = Vec::new();
    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snapshot == INVALID_HANDLE_VALUE {
            return table;
        }
        let mut entry: PROCESSENTRY32W = std::mem::zeroed();
        entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
        let mut more = Process32FirstW(snapshot, &mut entry) != 0;
        while more {
            table.push((entry.th32ProcessID, entry.th32ParentProcessID));
            more = Process32NextW(snapshot, &mut entry) != 0;
        }
        CloseHandle(snapshot);
    }
    table
}

// Unix spawns Hermes directly; only the exact child PID is accepted there.
#[cfg(not(windows))]
fn parent_pid(_pid: u32) -> Option<u32> {
    None
}

// The caller may be in a Tauri async command or a blocking updater. A dedicated
// bounded HTTP worker avoids nesting runtimes or dropping one on an async worker.
fn on_worker<T: Send + 'static>(
    work: impl FnOnce(tokio::runtime::Runtime) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    std::thread::spawn(move || {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .map_err(|_| "Hermes retirement worker is unavailable.".to_string())?;
        work(runtime)
    })
    .join()
    .map_err(|_| "Hermes retirement worker failed; the process was preserved.".to_string())?
}

pub fn prepare(base: &str, bearer: &str, pid: u32) -> Result<Option<String>, String> {
    let (base, bearer) = (base.to_string(), bearer.to_string());
    on_worker(move |runtime| {
        runtime.block_on(async {
            let Some(identity) = request(&base, &bearer, "/api/host/identity", None).await? else {
                return Ok(None);
            };
            if identity["ok"] != true
                || identity["protocolVersion"] != 1
                || !owns_reported_pid(pid, identity["pid"].as_u64())
                || !matches!(identity["role"].as_str(), Some("serve" | "desktop-serve"))
            {
                return Err(
                    "Hermes retirement process identity did not match; the process was preserved."
                        .into(),
                );
            }
            let Some(reply) = request(
                &base,
                &bearer,
                "/api/health/retirement",
                Some(json!({"action":"prepare"})),
            )
            .await?
            else {
                return Ok(None);
            };
            if reply["ok"] == false {
                return Ok(None);
            }
            let permit = reply["token"]
                .as_str()
                .filter(|value| !value.is_empty() && value.len() <= 256 && value.is_ascii());
            if reply["ok"] != true || reply["idle"] != true || permit.is_none() {
                return Err(
                    "Hermes did not prove retirement safe; the process was preserved.".into(),
                );
            }
            Ok(permit.map(str::to_string))
        })
    })
}

pub fn finish(base: &str, bearer: &str, permit: &str, commit: bool) -> Result<bool, String> {
    let (base, bearer, permit) = (base.to_string(), bearer.to_string(), permit.to_string());
    on_worker(move |runtime| {
        runtime.block_on(async {
            let reply = request(
                &base,
                &bearer,
                "/api/health/retirement",
                Some(json!({"action":if commit {"commit"} else {"cancel"},"token":permit})),
            )
            .await?;
            Ok(reply.is_some_and(|reply| reply["ok"] == true))
        })
    })
}

/// Read-only, bounded startup observation. A spawned executable or version on
/// disk cannot prove the selected generation actually serves the native API.
pub fn verify_ready(base: &str, bearer: &str, pid: u32, version: &str) -> Result<(), String> {
    let (base, bearer, version) = (base.to_string(), bearer.to_string(), version.to_string());
    on_worker(move |runtime| {
        runtime.block_on(async {
        let deadline = std::time::Instant::now() + Duration::from_secs(15);
        loop {
            match request(&base, &bearer, "/api/host/identity", None).await {
                Ok(Some(identity)) => {
                    if identity["ok"] != true || identity["protocolVersion"] != 1
                        || !owns_reported_pid(pid, identity["pid"].as_u64())
                        || !matches!(identity["role"].as_str(), Some("serve" | "desktop-serve"))
                    { return Err("Hermes replacement health identity did not match its owned process.".into()); }
                    let health = request(&base, &bearer, "/api/health", None).await?
                        .ok_or("Hermes replacement health API is unavailable.")?;
                    if health["ok"] != true || health["version"].as_str() != Some(version.as_str()) {
                        return Err("Hermes replacement health did not confirm the selected version.".into());
                    }
                    return Ok(());
                },
                Ok(None) => return Err("Hermes replacement health identity API is unsupported.".into()),
                Err(_) if std::time::Instant::now() < deadline => {
                    tokio::time::sleep(Duration::from_millis(100)).await;
                },
                Err(_) => return Err("Hermes replacement health could not be verified. Recovery state was preserved.".into()),
            }
        }
    })
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        io::{Read, Write},
        net::TcpListener,
        thread,
    };

    fn fixture_server(replies: Vec<(u16, String)>) -> (String, thread::JoinHandle<Vec<String>>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        listener.set_nonblocking(true).unwrap();
        let handle = thread::spawn(move || {
            let mut requests = Vec::new();
            for (status, body) in replies {
                let deadline = std::time::Instant::now() + Duration::from_secs(5);
                let (mut socket, _) = loop {
                    match listener.accept() {
                        Ok(socket) => break socket,
                        Err(error)
                            if error.kind() == std::io::ErrorKind::WouldBlock
                                && std::time::Instant::now() < deadline =>
                        {
                            thread::sleep(Duration::from_millis(5))
                        }
                        error => panic!("Expected bounded fixture request: {error:?}"),
                    }
                };
                // macOS accepted sockets can inherit the listener's nonblocking
                // mode. The bounded request reader needs a blocking stream.
                socket.set_nonblocking(false).unwrap();
                socket
                    .set_read_timeout(Some(Duration::from_secs(3)))
                    .unwrap();
                let mut bytes = Vec::new();
                loop {
                    let mut next = [0; 2048];
                    let size = socket.read(&mut next).unwrap();
                    if size == 0 {
                        break;
                    }
                    bytes.extend_from_slice(&next[..size]);
                    if let Some(header) = bytes.windows(4).position(|s| s == b"\r\n\r\n") {
                        let text = String::from_utf8_lossy(&bytes[..header]);
                        let length = text
                            .lines()
                            .find_map(|line| {
                                line.to_ascii_lowercase()
                                    .strip_prefix("content-length:")
                                    .and_then(|s| s.trim().parse::<usize>().ok())
                            })
                            .unwrap_or(0);
                        if bytes.len() >= header + 4 + length {
                            break;
                        }
                    }
                }
                requests.push(String::from_utf8(bytes).unwrap());
                write!(socket, "HTTP/1.1 {status} Fixture\r\nContent-Length: {}\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
            }
            requests
        });
        (url, handle)
    }

    fn identity() -> (u16, String) {
        (
            200,
            json!({"ok":true,"protocolVersion":1,"pid":42,"role":"desktop-serve"}).to_string(),
        )
    }

    #[test]
    fn exact_owned_generation_gets_a_correlated_commit() {
        let (url, server) = fixture_server(vec![
            identity(),
            (
                200,
                json!({"ok":true,"idle":true,"token":"fixture-permit"}).to_string(),
            ),
            (200, "{\"ok\":true}".into()),
        ]);
        let permit = prepare(&url, "fixture-bearer", 42).unwrap().unwrap();
        assert!(finish(&url, "fixture-bearer", &permit, true).unwrap());
        let requests = server.join().unwrap();
        assert!(requests[0].starts_with("GET /api/host/identity "));
        assert!(requests[1].contains("\"action\":\"prepare\""));
        assert!(requests[2].contains("\"action\":\"commit\""));
        assert!(requests[2].contains("\"token\":\"fixture-permit\""));
        assert!(requests.iter().all(|r| r
            .to_ascii_lowercase()
            .contains("authorization: bearer fixture-bearer")));
    }

    #[test]
    fn busy_or_indeterminate_never_grants_a_permit() {
        for idle in [json!(false), Value::Null] {
            let (url, server) = fixture_server(vec![
                identity(),
                (200, json!({"ok":false,"idle":idle}).to_string()),
            ]);
            assert_eq!(prepare(&url, "fixture-bearer", 42).unwrap(), None);
            assert_eq!(server.join().unwrap().len(), 2);
        }
    }

    #[test]
    fn launcher_descendants_are_owned_but_unrelated_or_deep_processes_are_not() {
        // owned hermes.exe 10 -> venv python 11 -> base python 12 (reports 12)
        let tree = |pid: u32| match pid { 12 => Some(11), 11 => Some(10), 10 => Some(1), 30 => Some(1), _ => None };
        assert!(descends_through_launchers(10, 12, tree));
        assert!(descends_through_launchers(10, 11, tree));
        assert!(!descends_through_launchers(10, 30, tree));
        assert!(!descends_through_launchers(10, 99, tree));
        let deep = |pid: u32| (pid > 10 && pid <= 20).then(|| pid - 1);
        assert!(descends_through_launchers(10, 13, deep));
        assert!(!descends_through_launchers(10, 14, deep));
        let cycle = |pid: u32| Some(pid);
        assert!(!descends_through_launchers(10, 12, cycle));
        assert!(!owns_reported_pid(10, None));
        assert!(!owns_reported_pid(10, Some(u64::MAX)));
        assert!(owns_reported_pid(10, Some(10)));
    }

    #[cfg(windows)]
    #[test]
    fn windows_parent_chain_reaches_the_spawned_child() {
        // Inherit the test console: a hidden console would add a conhost.exe child
        // of cmd that the search below could pick instead of ping.
        let mut child = std::process::Command::new("cmd")
            .args(["/C", "ping -n 30 127.0.0.1 >NUL"])
            .spawn()
            .unwrap();
        let owned = child.id();
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        let grandchild = loop {
            let found = process_parents().into_iter()
                .find(|(pid, parent)| *parent == owned && *pid != owned).map(|(pid, _)| pid);
            if found.is_some() || std::time::Instant::now() > deadline { break found; }
            std::thread::sleep(Duration::from_millis(100));
        };
        let _ = child.kill();
        let grandchild = grandchild.expect("cmd starts ping as its child");
        assert!(owns_reported_pid(owned, Some(grandchild as u64)));
        assert!(!owns_reported_pid(grandchild, Some(owned as u64)));
    }

    #[test]
    fn wrong_pid_and_old_api_never_reach_prepare() {
        let (url, server) = fixture_server(vec![identity()]);
        assert!(prepare(&url, "fixture-bearer", 43)
            .unwrap_err()
            .contains("identity"));
        assert_eq!(server.join().unwrap().len(), 1);
        let (url, server) = fixture_server(vec![(404, "{}".into())]);
        assert_eq!(prepare(&url, "fixture-bearer", 42).unwrap(), None);
        server.join().unwrap();
    }

    #[test]
    fn malformed_oversize_or_denied_replies_preserve_the_process() {
        for body in [
            "{}".into(),
            json!({"ok":true,"idle":false,"token":"fixture"}).to_string(),
            "x".repeat(LIMIT + 1),
        ] {
            let (url, server) = fixture_server(vec![identity(), (200, body)]);
            assert!(prepare(&url, "fixture-bearer", 42).is_err());
            server.join().unwrap();
        }
        let (url, server) = fixture_server(vec![(200, "{\"ok\":false}".into())]);
        assert!(!finish(&url, "fixture-bearer", "fixture-permit", true).unwrap());
        server.join().unwrap();
    }

    #[test]
    fn cancel_is_distinct_and_no_credential_can_leave_loopback() {
        let (url, server) = fixture_server(vec![(200, "{\"ok\":true}".into())]);
        assert!(finish(&url, "fixture-bearer", "fixture-permit", false).unwrap());
        assert!(server.join().unwrap()[0].contains("\"action\":\"cancel\""));
        assert!(prepare("https://example.com", "private-bearer", 42).is_err());
    }

    #[test]
    fn readiness_requires_the_owned_process_and_the_selected_serving_version() {
        for (health, accepted) in [
            (json!({"ok":true,"version":"0.21.5"}), true),
            (json!({"ok":true,"version":"0.21.4"}), false),
            (json!({"ok":false,"version":"0.21.5"}), false),
        ] {
            let (url, server) = fixture_server(vec![identity(), (200, health.to_string())]);
            assert_eq!(
                verify_ready(&url, "fixture-bearer", 42, "0.21.5").is_ok(),
                accepted
            );
            let requests = server.join().unwrap();
            assert!(requests[1].starts_with("GET /api/health "));
            assert!(requests.iter().all(|r| r
                .to_ascii_lowercase()
                .contains("authorization: bearer fixture-bearer")));
        }
        let (url, server) = fixture_server(vec![identity()]);
        assert!(verify_ready(&url, "fixture-bearer", 43, "0.21.5").is_err());
        assert_eq!(server.join().unwrap().len(), 1);
    }
}
