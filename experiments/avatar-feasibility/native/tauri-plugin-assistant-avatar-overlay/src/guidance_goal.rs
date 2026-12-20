//! A durable presentation bookmark. Hermes alone owns the goal and its state.
use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::{Read, Write},
    path::Path,
};

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct SelectedGoal {
    schema_version: u8,
    pub task: String,
    pub delivery: String,
}
impl SelectedGoal {
    pub fn new(task: String, delivery: String) -> Result<Self, String> {
        let goal = Self {
            schema_version: 1,
            task,
            delivery,
        };
        goal.validate()?;
        Ok(goal)
    }
    fn validate(&self) -> Result<(), String> {
        if self.schema_version != 1
            || self.task.is_empty()
            || self.task.len() > 128
            || !self
                .task
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"-_".contains(&c))
            || !(32..=64).contains(&self.delivery.len())
            || !self
                .delivery
                .bytes()
                .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
        {
            return Err(
                "Saved guidance goal is invalid; inspect native Avatar preferences.".into(),
            );
        }
        Ok(())
    }
    pub fn id(&self) -> String {
        format!("goal:{}", self.delivery)
    }
}

#[derive(Default)]
pub(crate) struct GoalSelection {
    loaded: bool,
    selected: Option<SelectedGoal>,
}
impl GoalSelection {
    pub fn load(&mut self, path: &Path) -> Result<(), String> {
        if self.loaded {
            return Ok(());
        }
        let metadata = match fs::symlink_metadata(path) {
            Ok(value) => value,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                self.loaded = true;
                return Ok(());
            }
            Err(_) => return Err("Saved guidance goal cannot be inspected.".into()),
        };
        if !metadata.is_file() || metadata.len() > 4096 {
            return Err("Saved guidance goal is not a bounded native bookmark.".into());
        }
        let mut bytes = Vec::new();
        fs::File::open(path)
            .and_then(|f| f.take(4097).read_to_end(&mut bytes))
            .map_err(|_| "Saved guidance goal cannot be read.")?;
        if bytes.len() > 4096 {
            return Err("Saved guidance goal is too large.".into());
        }
        let goal: SelectedGoal = serde_json::from_slice(&bytes)
            .map_err(|_| "Saved guidance goal is invalid; inspect native Avatar preferences.")?;
        goal.validate()?;
        self.selected = Some(goal);
        self.loaded = true;
        Ok(())
    }
    pub fn current(&self) -> Option<&SelectedGoal> {
        self.selected.as_ref()
    }
    pub fn select(&mut self, path: &Path, goal: SelectedGoal) -> Result<(), String> {
        self.load(path)?;
        goal.validate()?;
        if let Some(previous) = &self.selected {
            if previous.task != goal.task || previous.delivery != goal.delivery {
                return Err("Another presented goal still owns these controls.".into());
            }
            return Ok(());
        }
        let parent = path
            .parent()
            .ok_or("Native guidance storage unavailable.")?;
        fs::create_dir_all(parent).map_err(|_| "Native guidance storage unavailable.")?;
        let nonce = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_err(|_| "Native guidance storage unavailable.")?
            .as_nanos();
        let temporary = parent.join(format!(
            ".avatar-guidance-{}-{nonce}.tmp",
            std::process::id()
        ));
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let result = (|| {
            let mut file = options
                .open(&temporary)
                .map_err(|_| "Guidance goal cannot be saved.")?;
            file.write_all(&serde_json::to_vec(&goal).map_err(|_| "Invalid guidance goal.")?)
                .and_then(|_| file.sync_all())
                .map_err(|_| "Guidance goal cannot be saved.")?;
            fs::rename(&temporary, path).map_err(|_| "Guidance goal cannot be committed.")?;
            sync_directory(parent)?;
            Ok::<_, String>(())
        })();
        if result.is_err() {
            let _ = fs::remove_file(&temporary);
            // A failed fsync may follow a successful rename. Reinspect that
            // bookmark before any later selection; never overwrite uncertainty.
            self.loaded = false;
        }
        result?;
        self.selected = Some(goal);
        Ok(())
    }
    /// Only the caller's confirmed terminal Hermes read permits retirement.
    pub fn clear(&mut self, path: &Path) -> Result<(), String> {
        match fs::remove_file(path) {
            Ok(()) => sync_directory(
                path.parent()
                    .ok_or("Native guidance storage unavailable.")?,
            )?,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => return Err("Terminal guidance goal cannot be retired from storage.".into()),
        }
        self.selected = None;
        self.loaded = true;
        Ok(())
    }
}
fn sync_directory(path: &Path) -> Result<(), String> {
    #[cfg(unix)]
    fs::File::open(path)
        .and_then(|f| f.sync_all())
        .map_err(|_| "Guidance storage commit could not be confirmed.")?;
    #[cfg(not(unix))]
    let _ = path;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn native_bookmark_survives_owner_replacement_and_terminal_retirement() {
        if let Some(path) = std::env::var_os("ASSISTANT_GOAL_BOOKMARK_CONTRACT") {
            // A fresh test process has no producer-side memory or Tauri state.
            // This test-only entry exercises the same native file owner.
            let mut owner = GoalSelection::default();
            owner.load(Path::new(&path)).unwrap();
            let goal = owner.current().expect("App restart lost the selected goal");
            assert_eq!(goal.task, "t_01234567");
            assert_eq!(goal.id(), format!("goal:{}", "d".repeat(64)));
            return;
        }
        let dir = std::env::temp_dir().join(format!(
            "avatar-goal-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir(&dir).unwrap();
        let path = dir.join("goal.json");
        let delivery = "d".repeat(64);
        let mut first = GoalSelection::default();
        first
            .select(
                &path,
                SelectedGoal::new("t_01234567".into(), delivery.clone()).unwrap(),
            )
            .unwrap();
        let original = fs::read(&path).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(&path).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
        drop(first);
        let child = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "guidance_goal::tests::native_bookmark_survives_owner_replacement_and_terminal_retirement", "--nocapture"])
            .env("ASSISTANT_GOAL_BOOKMARK_CONTRACT", &path)
            .output().unwrap();
        assert!(
            child.status.success(),
            "Fresh native reader failed: {}{}",
            String::from_utf8_lossy(&child.stdout),
            String::from_utf8_lossy(&child.stderr)
        );
        let mut replacement = GoalSelection::default();
        replacement.load(&path).unwrap();
        let restored = replacement
            .current()
            .expect("App restart lost the selected goal");
        assert_eq!(
            (&*restored.task, restored.id()),
            ("t_01234567", format!("goal:{delivery}"))
        );
        assert!(replacement
            .select(
                &path,
                SelectedGoal::new("t_87654321".into(), "e".repeat(64)).unwrap()
            )
            .is_err());
        assert_eq!(
            fs::read(&path).unwrap(),
            original,
            "An unrelated presentation replaced the bookmark"
        );
        replacement.clear(&path).unwrap();
        let mut third = GoalSelection::default();
        third.load(&path).unwrap();
        assert!(
            third.current().is_none(),
            "A terminal bookmark resurrected after restart"
        );
        for invalid in [b"{".as_slice(), br#"{"schemaVersion":2,"task":"t_01234567","delivery":"dddd"}"#,
            br#"{"schemaVersion":1,"task":"../other","delivery":"dddddddddddddddddddddddddddddddd"}"#] {
            fs::write(&path, invalid).unwrap();
            let mut damaged = GoalSelection::default();
            assert!(damaged.load(&path).is_err());
            assert!(damaged.current().is_none());
            assert_eq!(fs::read(&path).unwrap(), invalid, "Invalid evidence was silently replaced");
        }
        fs::write(&path, vec![b' '; 4097]).unwrap();
        assert!(GoalSelection::default().load(&path).is_err());
        fs::remove_dir_all(dir).unwrap();
    }
}
