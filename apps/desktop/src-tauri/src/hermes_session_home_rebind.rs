//! Rewrite frozen Hermes session policy homes after a product data-directory rename.
//!
//! Hermes stamps Bot Chat `config_secret_ref` with the absolute profile home. When Avatar
//! renames its data directory (`app.openrtc.assistant.desktop` → `app.openrtc.avatar.desktop`)
//! and reuses that profile store, every turn fails with `launch_credentials_unavailable[home]`
//! until the stamped path matches the live home. Assistant owns the rename; Hermes refuses to
//! recover secrets from another home.

use rusqlite::{Connection, OpenFlags};
use std::fs;
use std::path::Path;

/// Predecessor bundle ids whose Hermes profile paths may appear in frozen session policies.
const PREDECESSOR_BUNDLES: &[(&str, &str)] = &[("app.openrtc.avatar.desktop", "app.openrtc.assistant.desktop")];

pub(crate) fn rebind_predecessor_homes(hermes_home: &Path, current_bundle: &str) -> Result<usize, String> {
    let Some(old_bundle) = predecessor_for(current_bundle) else {
        return Ok(0);
    };
    let mut changed = 0;
    for home in profile_homes(hermes_home)? {
        changed += rebind_profile_store(&home, old_bundle, current_bundle)?;
    }
    Ok(changed)
}

fn predecessor_for(current_bundle: &str) -> Option<&'static str> {
    PREDECESSOR_BUNDLES
        .iter()
        .find_map(|(current, old)| (*current == current_bundle).then_some(*old))
}

fn profile_homes(hermes_home: &Path) -> Result<Vec<std::path::PathBuf>, String> {
    let mut homes = vec![hermes_home.to_path_buf()];
    let profiles = hermes_home.join("profiles");
    let entries = match fs::read_dir(&profiles) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(homes),
        Err(error) => return Err(error.to_string()),
    };
    let mut nested = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|error| error.to_string())?;
        if entry.file_name().to_string_lossy().starts_with('.') {
            continue;
        }
        let file_type = entry.file_type().map_err(|error| error.to_string())?;
        if file_type.is_dir() {
            nested.push(entry.path());
        }
    }
    nested.sort();
    homes.extend(nested);
    Ok(homes)
}

fn rebind_profile_store(home: &Path, old_bundle: &str, new_bundle: &str) -> Result<usize, String> {
    let db = home.join("state.db");
    if !db.is_file() {
        return Ok(0);
    }
    let connection = Connection::open_with_flags(
        &db,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|error| error.to_string())?;
    let mut statement = connection
        .prepare("SELECT key, value FROM state_meta WHERE value LIKE ?1")
        .map_err(|error| error.to_string())?;
    let needle = format!("%{old_bundle}%");
    let rows = statement
        .query_map([&needle], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })
        .map_err(|error| error.to_string())?;
    let mut updates = Vec::new();
    for row in rows {
        let (key, value) = row.map_err(|error| error.to_string())?;
        let next = value.replace(old_bundle, new_bundle);
        if next != value {
            // Refuse to write non-JSON blobs that merely mention the bundle id.
            if key.starts_with("gateway.local_policy.v1:")
                || key.starts_with("gateway.local_legacy.v1:")
            {
                let _: serde_json::Value =
                    serde_json::from_str(&next).map_err(|error| error.to_string())?;
                updates.push((key, next));
            }
        }
    }
    drop(statement);
    let count = updates.len();
    for (key, value) in updates {
        connection
            .execute(
                "UPDATE state_meta SET value = ?1 WHERE key = ?2",
                rusqlite::params![value, key],
            )
            .map_err(|error| error.to_string())?;
    }
    Ok(count)
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;
    use tempfile::tempdir;

    #[test]
    fn rewrites_avatar_predecessor_policy_homes() {
        let root = tempdir().unwrap();
        let hermes_home = root.path().join("hermes/home");
        let profile = hermes_home.join("profiles/assistant-companion");
        fs::create_dir_all(&profile).unwrap();
        let db = profile.join("state.db");
        let connection = Connection::open(&db).unwrap();
        connection
            .execute_batch(
                "CREATE TABLE state_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);",
            )
            .unwrap();
        let old_home = "/Users/x/Library/Application Support/app.openrtc.assistant.desktop/hermes/home/profiles/assistant-companion";
        let policy = serde_json::json!({
            "profile_id": old_home,
            "policy": {
                "config_secret_ref": format!(
                    "profile-config-v1:{}",
                    serde_json::json!({
                        "home": old_home,
                        "profile": old_home,
                        "bound": [],
                        "entries": [],
                        "session": "9ba93113-dd99-4743-88f8-2cb611c1ffd4",
                        "policy": "abc"
                    })
                )
            }
        });
        connection
            .execute(
                "INSERT INTO state_meta (key, value) VALUES (?1, ?2)",
                rusqlite::params![
                    "gateway.local_policy.v1:9ba93113-dd99-4743-88f8-2cb611c1ffd4",
                    policy.to_string()
                ],
            )
            .unwrap();
        connection
            .execute(
                "INSERT INTO state_meta (key, value) VALUES (?1, ?2)",
                rusqlite::params![
                    "gateway.local_legacy.v1:9ba93113-dd99-4743-88f8-2cb611c1ffd4",
                    serde_json::json!({"profile_id": old_home, "session_id": "9ba93113"}).to_string()
                ],
            )
            .unwrap();
        // Unrelated mention must stay.
        connection
            .execute(
                "INSERT INTO state_meta (key, value) VALUES (?1, ?2)",
                rusqlite::params![
                    "notes",
                    "mentions app.openrtc.assistant.desktop but is not a policy"
                ],
            )
            .unwrap();

        let changed = rebind_predecessor_homes(&hermes_home, "app.openrtc.avatar.desktop").unwrap();
        assert_eq!(changed, 2);

        let value: String = connection
            .query_row(
                "SELECT value FROM state_meta WHERE key = ?1",
                ["gateway.local_policy.v1:9ba93113-dd99-4743-88f8-2cb611c1ffd4"],
                |row| row.get(0),
            )
            .unwrap();
        assert!(!value.contains("assistant.desktop"));
        assert!(value.contains("avatar.desktop"));
        let note: String = connection
            .query_row("SELECT value FROM state_meta WHERE key = 'notes'", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert!(note.contains("assistant.desktop"));
    }

    #[test]
    fn ignores_unrelated_bundles() {
        let root = tempdir().unwrap();
        let hermes_home = root.path().join("hermes/home");
        fs::create_dir_all(&hermes_home).unwrap();
        assert_eq!(
            rebind_predecessor_homes(&hermes_home, "app.openrtc.avatar.preview").unwrap(),
            0
        );
    }
}
