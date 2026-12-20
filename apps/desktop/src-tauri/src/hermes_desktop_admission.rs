//! Admission for the shared physical desktop, never an input executor.
//! Hermes/CUA still owns actions, approvals, cancellation and human takeover.
use rusqlite::{Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::path::Path;

#[derive(Clone, PartialEq, Eq, Hash, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Execution {
    pub profile: String,
    pub session: String,
    pub run: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct DesktopAdmissionRequest {
    pub session_id: String,
    pub request_id: String,
    pub operation: String,
    pub permit: Option<String>,
}

#[derive(Default)]
pub(crate) struct DesktopAdmission {
    active: HashSet<Execution>,
    retired: HashSet<Execution>,
    owner: Option<Execution>,
    in_flight: Option<String>,
    // One unresolved delivery receipt, not an input log or another executor.
    // Persist before acknowledging admission; only a matching return retires it.
    receipt: Option<Connection>,
    recovered: bool,
}
impl DesktopAdmission {
    pub fn persistent(path: &Path) -> Result<Self, String> {
        let unavailable =
            || "Desktop delivery receipt is unavailable. No input was admitted.".to_string();
        let parent = path.parent().ok_or_else(unavailable)?;
        if !parent.is_absolute() {
            return Err(unavailable());
        }
        if !parent.exists() {
            let mut builder = std::fs::DirBuilder::new();
            #[cfg(unix)]
            {
                use std::os::unix::fs::DirBuilderExt;
                builder.mode(0o700);
            }
            builder.create(parent).map_err(|_| unavailable())?;
        }
        let metadata = std::fs::symlink_metadata(parent).map_err(|_| unavailable())?;
        if !metadata.is_dir() {
            return Err(unavailable());
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if metadata.permissions().mode() & 0o077 != 0 {
                return Err(unavailable());
            }
        }
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let created = match options.open(path) {
            Ok(file) => {
                file.sync_all().map_err(|_| unavailable())?;
                true
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => false,
            Err(_) => return Err(unavailable()),
        };
        let metadata = std::fs::symlink_metadata(path).map_err(|_| unavailable())?;
        if !metadata.is_file() {
            return Err(unavailable());
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if metadata.permissions().mode() & 0o077 != 0 {
                return Err(unavailable());
            }
        }
        // macOS exposes /var through /private/var. Resolve the verified parent
        // alias while keeping NOFOLLOW on the actual receipt, never its symlink.
        let sqlite_path = std::fs::canonicalize(parent)
            .map_err(|_| unavailable())?
            .join(path.file_name().ok_or_else(unavailable)?);
        let receipt = Connection::open_with_flags(
            sqlite_path,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE | rusqlite::OpenFlags::SQLITE_OPEN_NOFOLLOW,
        )
        .map_err(|_| unavailable())?;
        receipt
            .busy_timeout(std::time::Duration::from_secs(1))
            .map_err(|_| unavailable())?;
        // DELETE journaling + FULL fsync retains either pending or finished
        // across a crash. Never erase a receipt to repair corrupt storage.
        receipt
            .execute_batch("PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL;")
            .map_err(|_| unavailable())?;
        if created {
            receipt
                .execute_batch(
                    "BEGIN IMMEDIATE; CREATE TABLE pending_input (
                slot INTEGER PRIMARY KEY CHECK(slot=1),
                execution TEXT NOT NULL, permit TEXT NOT NULL
            ); PRAGMA user_version=1; COMMIT;",
                )
                .map_err(|_| unavailable())?;
        }
        if receipt
            .query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0))
            .map_err(|_| unavailable())?
            != 1
        {
            return Err(unavailable());
        }
        #[cfg(unix)]
        if created {
            // The initial file and its private directory must survive too,
            // even if this host crashes immediately after its first admission.
            std::fs::File::open(parent)
                .and_then(|file| file.sync_all())
                .map_err(|_| unavailable())?;
            std::fs::File::open(parent.parent().ok_or_else(unavailable)?)
                .and_then(|file| file.sync_all())
                .map_err(|_| unavailable())?;
        }
        let pending: Option<(String, String)> = receipt
            .query_row(
                "SELECT execution, permit FROM pending_input WHERE slot=1",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .map_err(|_| unavailable())?;
        let mut desktop = Self {
            receipt: Some(receipt),
            ..Self::default()
        };
        if let Some((execution, permit)) = pending {
            let execution: Execution =
                serde_json::from_str(&execution).map_err(|_| unavailable())?;
            if !execution.valid() || uuid::Uuid::parse_str(&permit).is_err() {
                return Err(unavailable());
            }
            desktop.owner = Some(execution);
            desktop.in_flight = Some(permit);
            desktop.recovered = true;
        }
        Ok(desktop)
    }
    pub fn started(&mut self, execution: Execution) {
        if execution.valid()
            && self.active.len() < 128
            && self.retired.len() < 4096
            && !self.retired.contains(&execution)
        {
            self.active.insert(execution);
        }
    }
    pub fn ended(&mut self, execution: &Execution) {
        self.active.remove(execution);
        if self.retired.len() < 4096 {
            self.retired.insert(execution.clone());
        }
        // Cancellation does not prove that an already admitted driver call has
        // stopped. Keep the desktop occupied until that same call returns.
        if self.owner.as_ref() == Some(execution) && self.in_flight.is_none() {
            self.owner = None;
        }
    }
    pub fn admit(&mut self, execution: &Execution) -> Result<String, String> {
        if !self.active.contains(execution) {
            return Err("Desktop execution is no longer owned.".into());
        }
        if self.recovered {
            return Err("An earlier desktop input has an unknown outcome after restart. Inspect actual state and Hermes evidence; do not repeat input.".into());
        }
        if self.in_flight.is_some() || self.owner.as_ref().is_some_and(|owner| owner != execution) {
            return Err("Desktop is busy with another computer-use call or execution. No action was dispatched.".into());
        }
        self.owner = Some(execution.clone());
        let permit = uuid::Uuid::new_v4().to_string();
        if let Some(receipt) = &self.receipt {
            let encoded = serde_json::to_string(execution)
                .map_err(|_| "Cannot encode desktop delivery receipt.")?;
            receipt.execute(
                "INSERT INTO pending_input(slot, execution, permit) VALUES(1, ?1, ?2)",
                rusqlite::params![encoded, permit],
            ).map_err(|_| "Desktop input has an unresolved delivery receipt. Inspect current state without repeating input.")?;
        }
        self.in_flight = Some(permit.clone());
        Ok(permit)
    }
    pub fn observe(&self, execution: &Execution) -> Result<(), String> {
        if !self.active.contains(execution) {
            return Err("Desktop execution is no longer owned.".into());
        }
        Ok(())
    }
    pub fn finish(&mut self, execution: &Execution, permit: &str) -> Result<(), String> {
        if self.owner.as_ref() != Some(execution) || self.in_flight.as_deref() != Some(permit) {
            return Err("Desktop completion does not match its admitted call.".into());
        }
        if let Some(receipt) = &self.receipt {
            let encoded = serde_json::to_string(execution)
                .map_err(|_| "Cannot encode desktop delivery receipt.")?;
            let changed = receipt
                .execute(
                    "DELETE FROM pending_input WHERE slot=1 AND execution=?1 AND permit=?2",
                    rusqlite::params![encoded, permit],
                )
                .map_err(|_| {
                    "Desktop completion receipt could not be committed. Input remains occupied."
                })?;
            if changed != 1 {
                return Err("Desktop completion does not match its durable receipt.".into());
            }
        }
        self.in_flight = None;
        self.recovered = false;
        if !self.active.contains(execution) {
            self.owner = None;
        }
        Ok(())
    }
    pub fn unresolved(&self) -> Option<serde_json::Value> {
        let owner = self.owner.as_ref()?;
        self.in_flight.as_ref()?;
        Some(serde_json::json!({
            "state": if self.recovered { "unknown_after_restart" } else { "pending" },
            "profileId": owner.profile, "sessionId": owner.session, "runId": owner.run,
            "instruction": "Inspect the actual state and Hermes evidence. Do not repeat the prior input or infer success from a restart."
        }))
    }
}
impl Execution {
    fn valid(&self) -> bool {
        [&self.profile, &self.session, &self.run]
            .iter()
            .all(|value| {
                !value.is_empty() && value.len() <= 1024 && !value.chars().any(char::is_control)
            })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn pending_delivery_survives_reopen_and_only_its_exact_return_can_retire_it() {
        if let Some(path) = std::env::var_os("ASSISTANT_TEST_PENDING_DESKTOP_RECEIPT") {
            let mut restarted = DesktopAdmission::persistent(Path::new(&path)).unwrap();
            let execution = Execution {
                profile: "assistant-researcher".into(),
                session: "new-process".into(),
                run: "new-process-run".into(),
            };
            restarted.started(execution.clone());
            assert!(
                restarted.admit(&execution).is_err(),
                "A fresh process must not dispatch input over an unresolved receipt"
            );
            assert!(restarted.observe(&execution).is_ok());
            assert_eq!(
                restarted.unresolved().unwrap()["state"],
                "unknown_after_restart"
            );
            return;
        }
        let root = tempfile::tempdir().unwrap();
        let path = root
            .path()
            .join("desktop-delivery")
            .join("pending-input.sqlite");
        let first = Execution {
            profile: "default".into(),
            session: "original-session".into(),
            run: "original-run".into(),
        };
        let next = Execution {
            profile: "assistant-coder".into(),
            session: "next-session".into(),
            run: "next-run".into(),
        };
        let permit = {
            let mut desktop = DesktopAdmission::persistent(&path).unwrap();
            desktop.started(first.clone());
            let permit = desktop.admit(&first).unwrap();
            desktop.ended(&first);
            permit
        };
        let child = crate::hidden_process::command(std::env::current_exe().unwrap())
            .args(["--exact", "hermes_desktop_admission::tests::pending_delivery_survives_reopen_and_only_its_exact_return_can_retire_it"])
            .env("ASSISTANT_TEST_PENDING_DESKTOP_RECEIPT", &path).output().unwrap();
        assert!(
            child.status.success(),
            "Independent native process lost the pending receipt: {}{}",
            String::from_utf8_lossy(&child.stdout),
            String::from_utf8_lossy(&child.stderr)
        );
        let mut restored = DesktopAdmission::persistent(&path).unwrap();
        restored.started(next.clone());
        assert!(
            restored.admit(&next).is_err(),
            "Restart cannot make possibly dispatched input disappear"
        );
        assert!(
            restored.observe(&next).is_ok(),
            "Fresh inspection is permitted without replaying input"
        );
        let pending = restored.unresolved().unwrap();
        assert_eq!(pending["state"], "unknown_after_restart");
        assert_eq!(pending["runId"], "original-run");
        assert!(
            !pending.to_string().contains(&permit),
            "Inspection cannot expose a completion permit"
        );
        assert!(restored.finish(&next, &permit).is_err());
        assert!(restored.finish(&first, "guessed-permit").is_err());
        // An actual matching return can still finish after its native owner
        // retired. Neither observations nor unrelated completions do so.
        restored.finish(&first, &permit).unwrap();
        drop(restored);
        let mut clean = DesktopAdmission::persistent(&path).unwrap();
        assert!(clean.unresolved().is_none());
        clean.started(next.clone());
        let next_permit = clean.admit(&next).unwrap();
        assert!(
            clean.finish(&first, &permit).is_err(),
            "A stale finish cannot erase a later receipt"
        );
        clean.finish(&next, &next_permit).unwrap();
        drop(clean);
        let incompatible = Connection::open(&path).unwrap();
        incompatible.pragma_update(None, "user_version", 2).unwrap();
        drop(incompatible);
        assert!(
            DesktopAdmission::persistent(&path).is_err(),
            "A future receipt schema cannot be reset or guessed"
        );
        let incompatible = Connection::open(&path).unwrap();
        assert_eq!(
            incompatible
                .query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0))
                .unwrap(),
            2
        );
        incompatible.pragma_update(None, "user_version", 1).unwrap();
        drop(incompatible);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                std::fs::metadata(&path).unwrap().permissions().mode() & 0o777,
                0o600
            );
            assert_eq!(
                std::fs::metadata(path.parent().unwrap())
                    .unwrap()
                    .permissions()
                    .mode()
                    & 0o777,
                0o700
            );
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();
            assert!(
                DesktopAdmission::persistent(&path).is_err(),
                "Public receipts are refused rather than repaired"
            );
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
        }
        for damaged in [b"".as_slice(), b"not a database".as_slice()] {
            std::fs::write(&path, damaged).unwrap();
            assert!(
                DesktopAdmission::persistent(&path).is_err(),
                "Damaged storage must not be silently reset"
            );
            assert_eq!(std::fs::read(&path).unwrap(), damaged);
        }
        #[cfg(unix)]
        {
            std::fs::remove_file(&path).unwrap();
            std::os::unix::fs::symlink(root.path().join("outside"), &path).unwrap();
            assert!(DesktopAdmission::persistent(&path).is_err());
            assert!(!root.path().join("outside").exists());
        }
    }
    #[test]
    fn cancelled_execution_keeps_desktop_until_its_actual_call_returns() {
        let first = Execution {
            profile: "default".into(),
            session: "actual-session".into(),
            run: "run-one".into(),
        };
        let second = Execution {
            profile: "assistant-researcher".into(),
            session: "research".into(),
            run: "run-two".into(),
        };
        let mut desktop = DesktopAdmission::default();
        assert!(desktop.admit(&first).is_err());
        desktop.started(first.clone());
        desktop.started(second.clone());
        let permit = desktop.admit(&first).unwrap();
        assert!(
            desktop.admit(&first).is_err(),
            "Parallel tool batches cannot interleave input even within a run"
        );
        assert!(desktop.admit(&second).is_err());
        desktop.ended(&first);
        assert!(
            desktop.admit(&second).is_err(),
            "Cancelled does not mean the driver call has returned"
        );
        assert!(
            desktop.observe(&second).is_ok(),
            "Research and fresh observation need no input claim"
        );
        assert!(desktop.finish(&second, &permit).is_err());
        assert!(desktop.finish(&first, "guessed-permit").is_err());
        desktop.finish(&first, &permit).unwrap();
        assert!(
            desktop.finish(&first, &permit).is_err(),
            "Late completion cannot release a later call"
        );
        assert!(desktop.admit(&first).is_err());
        let next = desktop.admit(&second).unwrap();
        desktop.finish(&second, &next).unwrap();
        desktop.started(first.clone());
        assert!(
            desktop.admit(&first).is_err(),
            "Retired executions cannot resurrect through late callbacks"
        );
        let third = Execution {
            run: "run-three".into(),
            ..first
        };
        desktop.started(third.clone());
        assert!(
            desktop.admit(&third).is_err(),
            "Ownership spans the current execution between individual steps"
        );
        desktop.ended(&second);
        assert!(desktop.admit(&third).is_ok());
    }
}
