use std::{
    fs,
    io::{ErrorKind, Write},
    path::{Component, Path, PathBuf},
    process::Command,
    thread,
    time::Duration,
};

use serde::{Deserialize, Serialize};

const RECORD_NAME: &str = "assistant-management-server.json";

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct ManagementProcessRecord {
    pid: u32,
    owner_pid: u32,
    port: u16,
    executable: PathBuf,
}

fn record_path(hermes_home: &Path) -> PathBuf {
    hermes_home.join(RECORD_NAME)
}

fn read_record(hermes_home: &Path) -> Result<Option<ManagementProcessRecord>, String> {
    let path = record_path(hermes_home);
    let metadata = match fs::metadata(&path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(format!("Inspect Hermes management record: {error}")),
    };
    if !metadata.is_file() || metadata.len() > 4096 {
        return Err("Hermes management record is invalid.".into());
    }
    let bytes =
        fs::read(&path).map_err(|error| format!("Read Hermes management record: {error}"))?;
    serde_json::from_slice(&bytes)
        .map(Some)
        .map_err(|_| "Hermes management record is invalid.".to_string())
}

fn validate_record(record: &ManagementProcessRecord, hermes_home: &Path, selected_executable: Option<&Path>) -> Result<(), String> {
    let managed_root = hermes_home
        .parent()
        .ok_or("Hermes home has no managed root.")?;
    if record.pid <= 1
        || record.owner_pid <= 1
        || record.port == 0
        || !record.executable.is_absolute()
        || (!record.executable.starts_with(managed_root)
            && selected_executable != Some(record.executable.as_path()))
        || record
            .executable
            .components()
            .any(|part| matches!(part, Component::CurDir | Component::ParentDir))
        || record.executable.file_name().and_then(|name| name.to_str()) != Some("hermes")
    {
        return Err("Hermes management record is invalid.".into());
    }
    Ok(())
}

fn expected_command(record: &ManagementProcessRecord) -> String {
    format!(
        "{} serve --host 127.0.0.1 --port {} --skip-build",
        record.executable.display(),
        record.port,
    )
}

#[derive(Debug, PartialEq, Eq)]
enum ProcessOwnership {
    Orphan,
    LiveOwner,
    StalePid,
    UnexpectedParent,
}

fn classify_process(
    record: &ManagementProcessRecord,
    parent: u32,
    command: &str,
    current_pid: u32,
) -> ProcessOwnership {
    if !command.contains(&expected_command(record)) {
        return ProcessOwnership::StalePid;
    }
    if parent == 1 || (parent == current_pid && record.owner_pid == current_pid) {
        return ProcessOwnership::Orphan;
    }
    if parent == record.owner_pid {
        return ProcessOwnership::LiveOwner;
    }
    ProcessOwnership::UnexpectedParent
}

#[cfg(unix)]
fn process_info(pid: u32) -> Result<Option<(u32, String)>, String> {
    let output = crate::hidden_process::command("/bin/ps")
        .args(["-p", &pid.to_string(), "-o", "ppid=", "-o", "command="])
        .output()
        .map_err(|error| format!("Inspect managed Hermes process: {error}"))?;
    if !output.status.success() {
        return Ok(None);
    }
    let line = String::from_utf8_lossy(&output.stdout);
    let mut fields = line.trim().splitn(2, char::is_whitespace);
    let parent = fields
        .next()
        .and_then(|value| value.parse::<u32>().ok())
        .ok_or("Managed Hermes process parent is unavailable.")?;
    let command = fields
        .next()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or("Managed Hermes process command is unavailable.")?;
    Ok(Some((parent, command.to_string())))
}

#[cfg(unix)]
fn signal(pid: u32, kind: &str) -> Result<(), String> {
    let status = crate::hidden_process::command("/bin/kill")
        .args([kind, &pid.to_string()])
        .status()
        .map_err(|error| format!("Stop orphaned Hermes management process: {error}"))?;
    if status.success() || process_info(pid)?.is_none() {
        Ok(())
    } else {
        Err("Could not stop orphaned Hermes management process.".into())
    }
}

#[cfg(unix)]
fn wait_for_exit(pid: u32) -> Result<bool, String> {
    for _ in 0..20 {
        if process_info(pid)?.is_none() {
            return Ok(true);
        }
        thread::sleep(Duration::from_millis(50));
    }
    Ok(false)
}

/// Reclaim only a recorded Assistant-owned process after its owning app exits.
/// A still-owned process blocks another writer for the same Hermes profile.
/// External paths require the independently selected runtime, never the record alone.
pub fn reclaim(hermes_home: &Path, selected_executable: &Path) -> Result<(), String> {
    let Some(record) = read_record(hermes_home)? else {
        return Ok(());
    };
    validate_record(&record, hermes_home, Some(selected_executable))?;
    #[cfg(unix)]
    {
        let Some((parent, command)) = process_info(record.pid)? else {
            return clear(hermes_home, record.pid);
        };
        match classify_process(&record, parent, &command, std::process::id()) {
            ProcessOwnership::StalePid => return clear(hermes_home, record.pid),
            ProcessOwnership::LiveOwner => {
                return Err(
                    "Another Assistant process still owns the Hermes management server.".into(),
                );
            }
            ProcessOwnership::UnexpectedParent => {
                return Err("Hermes management ownership changed unexpectedly.".into());
            }
            ProcessOwnership::Orphan => {}
        }
        signal(record.pid, "-TERM")?;
        if !wait_for_exit(record.pid)? {
            // Recheck identity before escalating: a PID may be reused after TERM.
            if process_info(record.pid)?.is_some_and(|(current_parent, current_command)| {
                current_parent == parent && current_command.contains(&expected_command(&record))
            }) {
                signal(record.pid, "-KILL")?;
            }
            if !wait_for_exit(record.pid)? {
                return Err("Orphaned Hermes management process is still running.".into());
            }
        }
        clear(hermes_home, record.pid)
    }
    #[cfg(not(unix))]
    {
        let _ = record;
        // Windows still relies on the normal Tauri Exit path for child cleanup.
        Ok(())
    }
}

#[cfg(unix)]
pub fn register(hermes_home: &Path, pid: u32, executable: &Path, port: u16) -> Result<(), String> {
    let record = ManagementProcessRecord {
        pid,
        owner_pid: std::process::id(),
        port,
        executable: executable.to_path_buf(),
    };
    validate_record(&record, hermes_home, Some(executable))?;
    let bytes = serde_json::to_vec(&record)
        .map_err(|error| format!("Encode Hermes management record: {error}"))?;
    let path = record_path(hermes_home);
    let temporary = hermes_home.join(format!("{RECORD_NAME}.{}.tmp", std::process::id()));
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options
        .open(&temporary)
        .map_err(|error| format!("Create Hermes management record: {error}"))?;
    let result = file
        .write_all(&bytes)
        .and_then(|()| file.sync_all())
        .and_then(|()| fs::rename(&temporary, &path));
    if result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    result.map_err(|error| format!("Save Hermes management record: {error}"))
}

#[cfg(not(unix))]
pub fn register(
    _hermes_home: &Path,
    _pid: u32,
    _executable: &Path,
    _port: u16,
) -> Result<(), String> {
    // The normal Tauri Exit path still stops the child on Windows. An orphan
    // record is not persisted until there is a Windows process-identity check.
    Ok(())
}

pub fn clear(hermes_home: &Path, pid: u32) -> Result<(), String> {
    let Some(record) = read_record(hermes_home)? else {
        return Ok(());
    };
    if record.pid != pid {
        return Ok(());
    }
    match fs::remove_file(record_path(hermes_home)) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
        Err(error) => Err(format!("Remove Hermes management record: {error}")),
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::{
        classify_process, expected_command, read_record, register, validate_record,
        ManagementProcessRecord, ProcessOwnership,
    };

    #[test]
    fn records_only_a_managed_or_explicitly_selected_hermes_executable() {
        let home = std::path::Path::new("/tmp/assistant/hermes/home");
        let managed = ManagementProcessRecord {
            pid: 42,
            owner_pid: 17,
            port: 59420,
            executable: "/tmp/assistant/hermes/releases/current/venv/bin/hermes".into(),
        };
        assert!(validate_record(&managed, home, None).is_ok());
        assert_eq!(
            expected_command(&managed),
            "/tmp/assistant/hermes/releases/current/venv/bin/hermes serve --host 127.0.0.1 --port 59420 --skip-build"
        );
        let mut unrelated = managed;
        unrelated.executable = "/usr/local/bin/hermes".into();
        assert!(validate_record(&unrelated, home, None).is_err());
        assert!(validate_record(&unrelated, home, Some(std::path::Path::new("/usr/local/bin/hermes"))).is_ok());
        assert!(validate_record(&unrelated, home, Some(std::path::Path::new("/other/venv/bin/hermes"))).is_err(),
            "A different external installation is not authorized by the current selection");
        unrelated.executable = "/tmp/assistant/hermes/../other/hermes".into();
        assert!(validate_record(&unrelated, home, None).is_err());
    }

    #[test]
    fn never_reclaims_a_live_or_reused_process() {
        let record = ManagementProcessRecord {
            pid: 42,
            owner_pid: 17,
            port: 59420,
            executable: "/tmp/assistant/hermes/releases/current/venv/bin/hermes".into(),
        };
        let command = expected_command(&record);
        assert_eq!(
            classify_process(&record, 17, &command, 99),
            ProcessOwnership::LiveOwner
        );
        assert_eq!(
            classify_process(&record, 1, &command, 99),
            ProcessOwnership::Orphan
        );
        assert_eq!(
            classify_process(&record, 1, "/bin/sleep 1000", 99),
            ProcessOwnership::StalePid
        );
        assert_eq!(
            classify_process(&record, 88, &command, 99),
            ProcessOwnership::UnexpectedParent
        );
    }

    #[test]
    fn writes_bounded_process_record_without_a_session_token() {
        let directory = tempfile::tempdir().unwrap();
        let home = directory.path().join("hermes/home");
        std::fs::create_dir_all(&home).unwrap();
        // Existing installations live outside Avatar's managed state tree.
        let executable = directory.path().join("external/venv/bin/hermes");
        register(&home, 42, &executable, 59420).unwrap();
        let record = read_record(&home).unwrap().unwrap();
        assert_eq!(record.pid, 42);
        assert_eq!(record.port, 59420);
        assert_eq!(record.executable, executable);
        let bytes = std::fs::read(home.join("assistant-management-server.json")).unwrap();
        assert!(!String::from_utf8_lossy(&bytes).contains("session-token"));
    }
}
