//! Physical ownership of the local Hermes management server and cleanup of
//! legacy macOS LaunchAgents. Hermes remains the sole execution/scheduling owner.
use std::{
    path::Path,
    process::{Child, Stdio},
    time::Duration,
};
use wait_timeout::ChildExt;

pub(crate) enum HostProcess {
    Child(Child),
}

impl HostProcess {
    pub fn id(&self) -> u32 {
        match self {
            Self::Child(child) => child.id(),
        }
    }

    pub fn has_exited(&mut self) -> Result<bool, String> {
        match self {
            Self::Child(child) => child
                .try_wait()
                .map(|status| status.is_some())
                .map_err(|_| "Inspect Hermes child process.".into()),
        }
    }

    /// Stop an idle, native-committed management server before runtime activation.
    pub fn retire(&mut self) -> Result<(), String> {
        match self {
            Self::Child(child) => {
                if child
                    .try_wait()
                    .map_err(|_| "Inspect retiring Hermes process.")?
                    .is_some()
                {
                    return Ok(());
                }
                #[cfg(unix)]
                {
                    let status = crate::hidden_process::command("/bin/kill")
                        .args(["-TERM", &child.id().to_string()])
                        .stdout(Stdio::null())
                        .stderr(Stdio::null())
                        .status()
                        .map_err(|_| "Signal retiring Hermes process.")?;
                    if !status.success()
                        && child
                            .try_wait()
                            .map_err(|_| "Inspect retiring Hermes process.")?
                            .is_none()
                    {
                        return Err(
                            "Hermes retirement could not stop its owned process.".into(),
                        );
                    }
                }
                #[cfg(not(unix))]
                child
                    .kill()
                    .map_err(|_| "Stop retiring Hermes process.")?;
                if child
                    .wait_timeout(Duration::from_secs(15))
                    .map_err(|_| "Wait for retiring Hermes process.")?
                    .is_none()
                {
                    return Err(
                        "Hermes retirement is still stopping; activation was deferred.".into(),
                    );
                }
                Ok(())
            }
        }
    }

    /// Send a graceful termination signal without blocking, for parallel shutdown.
    pub fn signal_stop(&mut self) {
        match self {
            Self::Child(child) => {
                if child.try_wait().ok().flatten().is_some() {
                    return;
                }
                #[cfg(unix)]
                {
                    let _ = crate::hidden_process::command("/bin/kill")
                        .args(["-TERM", &child.id().to_string()])
                        .stdin(Stdio::null())
                        .stdout(Stdio::null())
                        .stderr(Stdio::null())
                        .status();
                }
            }
        }
    }

    /// Finish stopping the owned Hermes management server by `deadline`.
    pub fn finish_stop(&mut self, deadline: std::time::Instant) {
        match self {
            Self::Child(child) => {
                if child.try_wait().ok().flatten().is_some() {
                    return;
                }
                #[cfg(unix)]
                {
                    let remaining = deadline.saturating_duration_since(std::time::Instant::now());
                    if !remaining.is_zero() && matches!(child.wait_timeout(remaining), Ok(Some(_))) {
                        return;
                    }
                }
                #[cfg(not(unix))]
                let _ = deadline;
                let _ = child.kill();
                let _ = child.wait();
            }
        }
    }

    /// Stop the owned Hermes management server in tests.
    #[cfg(test)]
    pub fn stop(&mut self) {
        self.signal_stop();
        self.finish_stop(std::time::Instant::now() + Duration::from_secs(2));
    }
}

/// Match a `launchctl print` description strictly to one `HERMES_HOME`.
pub(crate) fn launchctl_description_matches_home(description: &str, hermes_home: &Path) -> bool {
    let Some(home) = hermes_home.to_str().filter(|value| !value.is_empty()) else {
        return false;
    };
    let expected_env = format!("HERMES_HOME => {home}");
    let expected_logs_prefix = format!("path = {home}/logs/.");
    let expected_working_dir = format!("working directory = {home}");
    description.lines().any(|line| {
        let trimmed = line.trim();
        trimmed == expected_env
            || trimmed == expected_working_dir
            || trimmed.starts_with(&expected_logs_prefix)
    })
}

/// Check whether a LaunchAgent plist file belongs to `hermes_home`.
pub(crate) fn plist_matches_home(contents: &str, hermes_home: &Path) -> bool {
    let Some(home) = hermes_home.to_str().filter(|value| !value.is_empty()) else {
        return false;
    };
    let exact_value = format!("<string>{home}</string>");
    let sub_path = format!("{home}/");
    contents.contains(&exact_value) || contents.contains(&sub_path)
}

/// Check whether a `hermes gateway status` output names a Launchd plist that
/// belongs to `hermes_home` (never an unrelated standalone Hermes service).
pub(crate) fn gateway_status_plist_belongs_to_home(status: &str, hermes_home: &Path) -> bool {
    let Some(plist_line) = status
        .lines()
        .find_map(|line| line.trim().strip_prefix("Launchd plist:"))
    else {
        return false;
    };
    let raw = plist_line.trim();
    if raw.is_empty() {
        return false;
    }
    let path = if let Some(rest) = raw.strip_prefix("~/") {
        let Some(user_home) = dirs::home_dir() else {
            return false;
        };
        user_home.join(rest)
    } else {
        Path::new(raw).to_path_buf()
    };
    let Ok(contents) = std::fs::read_to_string(&path) else {
        return false;
    };
    plist_matches_home(&contents, hermes_home)
}

#[cfg(target_os = "macos")]
fn current_uid() -> Option<String> {
    let output = crate::hidden_process::command("/usr/bin/id")
        .arg("-u")
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let uid = String::from_utf8_lossy(&output.stdout).trim().to_string();
    (!uid.is_empty() && uid.bytes().all(|b| b.is_ascii_digit())).then_some(uid)
}

#[cfg(target_os = "macos")]
fn launchctl_print(domain_target: &str) -> Option<String> {
    let output = crate::hidden_process::command("/bin/launchctl")
        .args(["print", domain_target])
        .output()
        .ok()?;
    output
        .status
        .success()
        .then(|| String::from_utf8_lossy(&output.stdout).into_owned())
}

#[cfg(target_os = "macos")]
fn bootout_launchd_job(uid: &str, label: &str) {
    let target = format!("gui/{uid}/{label}");
    let booted = crate::hidden_process::command("/bin/launchctl")
        .args(["bootout", &target])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|status| status.success());
    if !booted {
        let _ = crate::hidden_process::command("/bin/launchctl")
            .args(["remove", label])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
}

#[cfg(target_os = "macos")]
fn parse_launchd_pid(description: &str) -> Option<u32> {
    description.lines().find_map(|line| {
        line.trim()
            .strip_prefix("pid = ")?
            .trim()
            .parse::<u32>()
            .ok()
            .filter(|pid| *pid > 1)
    })
}

#[cfg(target_os = "macos")]
fn wait_for_pid_exit(pid: u32, timeout: Duration) -> bool {
    let deadline = std::time::Instant::now() + timeout;
    while std::time::Instant::now() < deadline {
        let alive = crate::hidden_process::command("/bin/kill")
            .args(["-0", &pid.to_string()])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok_and(|status| status.success());
        if !alive {
            return true;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    false
}

/// Remove any stale `<bundle_identifier>.hermes-host` KeepAlive LaunchAgent left
/// behind by earlier macOS builds so Hermes never outlives or respawns after Avatar.
#[cfg(target_os = "macos")]
pub(crate) fn cleanup_stale_host_launch_agent(hermes_home: &Path, label: &str) {
    let record_path = hermes_home.join("assistant-host-service.json");
    let plist_path = dirs::home_dir()
        .map(|home| home.join("Library/LaunchAgents").join(format!("{label}.plist")));

    let record_value: Option<serde_json::Value> = std::fs::read(&record_path)
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok());
    let record_owned = record_value.as_ref().is_some_and(|value| {
        value["label"].as_str() == Some(label)
            && value["home"].as_str() == hermes_home.to_str()
    });
    let record_pid = record_value
        .as_ref()
        .filter(|_| record_owned)
        .and_then(|value| value["pid"].as_u64())
        .filter(|pid| *pid > 1 && *pid <= u32::MAX as u64)
        .map(|pid| pid as u32);

    let plist_owned = plist_path.as_ref().is_some_and(|path| {
        std::fs::read_to_string(path)
            .ok()
            .is_some_and(|contents| plist_matches_home(&contents, hermes_home))
    });

    let Some(uid) = current_uid() else {
        return;
    };
    let target = format!("gui/{uid}/{label}");
    let live_desc = launchctl_print(&target);
    let live_owned = live_desc.as_deref().is_some_and(|desc| {
        record_owned
            || plist_owned
            || launchctl_description_matches_home(desc, hermes_home)
    });

    if !record_owned && !plist_owned && !live_owned {
        return;
    }

    let live_pid = live_desc.as_deref().and_then(parse_launchd_pid);
    if live_desc.is_some() {
        bootout_launchd_job(&uid, label);
    }
    // Clear any legacy disabled override so launchd keeps no stale state for this label.
    let _ = crate::hidden_process::command("/bin/launchctl")
        .args(["enable", &target])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();

    if let Some(path) = plist_path.filter(|_| plist_owned || record_owned) {
        let _ = std::fs::remove_file(path);
    }
    if record_path.exists() {
        let _ = std::fs::remove_file(&record_path);
    }

    for pid in [live_pid, record_pid].into_iter().flatten() {
        if !wait_for_pid_exit(pid, Duration::from_secs(3)) {
            let output = crate::hidden_process::command("/bin/ps")
                .args(["-p", &pid.to_string(), "-o", "command="])
                .output()
                .ok();
            let command = output
                .as_ref()
                .filter(|out| out.status.success())
                .map(|out| String::from_utf8_lossy(&out.stdout).into_owned())
                .unwrap_or_default();
            if command.contains("hermes") && command.contains("serve") {
                let _ = crate::hidden_process::command("/bin/kill")
                    .args(["-TERM", &pid.to_string()])
                    .status();
                if !wait_for_pid_exit(pid, Duration::from_secs(3)) {
                    let _ = crate::hidden_process::command("/bin/kill")
                        .args(["-KILL", &pid.to_string()])
                        .status();
                    let _ = wait_for_pid_exit(pid, Duration::from_secs(2));
                }
            }
        }
    }
}

#[cfg(not(target_os = "macos"))]
pub(crate) fn cleanup_stale_host_launch_agent(_hermes_home: &Path, _label: &str) {}

/// Boot out and remove any one-off `com.nousresearch.hermes.runtime.*` launchd
/// jobs that Hermes spawned for `hermes_home`. Unrelated Hermes homes are never touched.
#[cfg(target_os = "macos")]
pub(crate) fn cleanup_hermes_runtime_launchd_jobs(hermes_home: &Path) {
    let Some(uid) = current_uid() else {
        return;
    };
    let Ok(output) = crate::hidden_process::command("/bin/launchctl")
        .arg("list")
        .output()
    else {
        return;
    };
    if !output.status.success() {
        return;
    }
    let listing = String::from_utf8_lossy(&output.stdout);
    let mut matched_pids = Vec::new();
    for line in listing.lines() {
        let Some(label) = line.split_whitespace().nth(2) else {
            continue;
        };
        if !label.starts_with("com.nousresearch.hermes.runtime.") {
            continue;
        }
        let target = format!("gui/{uid}/{label}");
        let Some(desc) = launchctl_print(&target) else {
            continue;
        };
        if !launchctl_description_matches_home(&desc, hermes_home) {
            continue;
        }
        if let Some(pid) = parse_launchd_pid(&desc) {
            matched_pids.push(pid);
        }
        bootout_launchd_job(&uid, label);
    }
    for pid in matched_pids {
        let _ = wait_for_pid_exit(pid, Duration::from_secs(3));
    }
}

#[cfg(not(target_os = "macos"))]
pub(crate) fn cleanup_hermes_runtime_launchd_jobs(_hermes_home: &Path) {}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    #[test]
    fn launchctl_description_matches_only_exact_hermes_home() {
        let avatar_home = Path::new("/Users/tester/Library/Application Support/app.openrtc.avatar.desktop/hermes/home");
        let assistant_home = Path::new("/Users/tester/Library/Application Support/app.openrtc.assistant.desktop/hermes/home");
        let prefix_home = Path::new("/Users/tester/Library/Application Support/app.openrtc.avatar.desktop/hermes/home-2");

        let runtime_desc = "\tpath = /Users/tester/Library/Application Support/app.openrtc.avatar.desktop/hermes/home/logs/.com.nousresearch.hermes.runtime.1ceee0ab1ac1.plist\n\t\tHERMES_HOME => /Users/tester/Library/Application Support/app.openrtc.avatar.desktop/hermes/home\n";
        assert!(launchctl_description_matches_home(runtime_desc, avatar_home));
        assert!(!launchctl_description_matches_home(runtime_desc, assistant_home));
        assert!(!launchctl_description_matches_home(runtime_desc, prefix_home));

        let prefix_desc = "\t\tHERMES_HOME => /Users/tester/Library/Application Support/app.openrtc.avatar.desktop/hermes/home-2\n";
        assert!(!launchctl_description_matches_home(prefix_desc, avatar_home));
    }

    #[test]
    fn gateway_status_plist_check_requires_matching_hermes_home() {
        let dir = tempfile::tempdir().unwrap();
        let avatar_home = dir.path().join("app.openrtc.avatar.desktop/hermes/home");
        let other_home = dir.path().join("standalone/hermes");
        let plist = dir.path().join("ai.hermes.gateway.plist");
        std::fs::write(
            &plist,
            format!(
                "<plist><dict><key>HERMES_HOME</key><string>{}</string></dict></plist>",
                avatar_home.display()
            ),
        )
        .unwrap();
        let status = format!("Launchd plist: {}\nService definition matches\n", plist.display());
        assert!(gateway_status_plist_belongs_to_home(&status, &avatar_home));
        assert!(!gateway_status_plist_belongs_to_home(&status, &other_home));
        assert!(!gateway_status_plist_belongs_to_home("Gateway is not running", &avatar_home));
    }
}
