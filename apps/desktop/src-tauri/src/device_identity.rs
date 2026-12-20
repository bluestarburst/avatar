use rusqlite::{Connection, OpenFlags, OptionalExtension};
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::Manager;
use uuid::Uuid;

const DEVICE_ID_FILE: &str = "assistant-device-id";
const CONVERSATION_DATABASE_FILE: &str = "assistant-conversations.sqlite3";
const MAX_DEVICE_ID_BYTES: usize = 128;

static IDENTITY_WRITE: Mutex<()> = Mutex::new(());

pub fn load_or_create(app: &tauri::AppHandle) -> Result<String, String> {
    resolve(app, None, false)?
        .ok_or_else(|| "OpenRTC has not initialized the Assistant device identity yet.".into())
}

pub fn resolve(
    app: &tauri::AppHandle,
    preferred_device_id: Option<&str>,
    existing_only: bool,
) -> Result<Option<String>, String> {
    if let Some(configured) = std::env::var("VITE_OPENRTC_DEVICE_ID")
        .ok()
        .filter(|value| !value.trim().is_empty())
    {
        validate_device_id(&configured)?;
        return Ok(Some(configured));
    }

    let _identity_write = IDENTITY_WRITE.lock().unwrap_or_else(|error| error.into_inner());
    let directory = app
        .path()
        .app_data_dir()
        .map_err(|error| format!("resolve Assistant app data directory: {error}"))?;
    std::fs::create_dir_all(&directory)
        .map_err(|error| format!("create Assistant app data directory: {error}"))?;
    protect_directory(&directory)?;

    let identity_path = directory.join(DEVICE_ID_FILE);
    // OpenRTC's persistent installation id (`devices.localId()`) is the only
    // Assistant device identity. An install still on an older app-minted id is
    // cut over once: its local stores are re-keyed and its pairings dropped.
    let previous = stored(&directory)?;
    let Some(openrtc_device_id) = preferred_device_id else {
        let sdk_configured = !crate::assistant_openrtc_config().api_key.trim().is_empty();
        if previous.is_some() || existing_only || sdk_configured {
            return Ok(previous);
        }
        // No OpenRTC configuration: a local-only install still needs an id.
        let device_id = Uuid::new_v4().to_string();
        write_identity(&identity_path, &device_id)?;
        return Ok(Some(device_id));
    };
    validate_device_id(openrtc_device_id)?;
    if let Some(previous) = previous.as_deref().filter(|previous| *previous != openrtc_device_id) {
        let local_directory = app
            .path()
            .app_local_data_dir()
            .map_err(|error| format!("resolve Assistant local data directory: {error}"))?;
        cut_over(&directory, &local_directory, previous, openrtc_device_id)?;
    }
    if previous.as_deref() != Some(openrtc_device_id) || !identity_path.is_file() {
        write_identity(&identity_path, openrtc_device_id)?;
    }
    Ok(Some(openrtc_device_id.to_owned()))
}

/// The id this device already uses: its identity file, or its conversations.
pub(crate) fn stored(directory: &Path) -> Result<Option<String>, String> {
    match std::fs::read_to_string(directory.join(DEVICE_ID_FILE)) {
        Ok(device_id) => {
            let device_id = device_id.trim().to_string();
            validate_device_id(&device_id)?;
            Ok(Some(device_id))
        }
        Err(error) if error.kind() == ErrorKind::NotFound => existing_workspace_host(directory),
        Err(error) => Err(format!("read durable Assistant device identity: {error}")),
    }
}

const HARNESS_DATABASE_FILE: &str = "assistant-harness-fleet.sqlite3";
const CLIENT_ENROLLMENT_FILES: [&str; 2] = ["assistant.desktop.enrolled-host.v1", "assistant.desktop.host-suspend.v1"];

/// Re-key every stored reference from `previous` to `current`, then drop what
/// can't survive an identity change: device pairings and client enrollment.
/// Every step is idempotent, and the identity file is written afterwards, so an
/// interrupted cutover simply runs again on the next launch.
fn cut_over(data: &Path, local: &Path, previous: &str, current: &str) -> Result<(), String> {
    let conversations = data.join(CONVERSATION_DATABASE_FILE);
    if conversations.is_file() {
        rekey_database(&conversations, previous, current, &["paired_devices"])?;
    }
    let harness = local.join(HARNESS_DATABASE_FILE);
    if harness.is_file() {
        rekey_database(&harness, previous, current, &[])?;
    }
    for file in CLIENT_ENROLLMENT_FILES {
        match std::fs::remove_file(local.join(file)) {
            Ok(()) => {}
            Err(error) if error.kind() == ErrorKind::NotFound => {}
            Err(error) => return Err(format!("remove pre-cutover client enrollment: {error}")),
        }
    }
    crate::pairing_identity::delete(local, previous)
}

fn rekey_database(path: &Path, previous: &str, current: &str, cleared_tables: &[&str]) -> Result<(), String> {
    let mut connection = Connection::open(path).map_err(|error| format!("open store for device id cutover: {error}"))?;
    let transaction = connection.transaction().map_err(|error| format!("begin device id cutover: {error}"))?;
    let tables = {
        let mut statement = transaction
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
            .map_err(|error| format!("list tables for device id cutover: {error}"))?;
        let rows = statement.query_map([], |row| row.get::<_, String>(0))
            .map_err(|error| format!("list tables for device id cutover: {error}"))?;
        rows.collect::<Result<Vec<_>, _>>().map_err(|error| format!("list tables for device id cutover: {error}"))?
    };
    for table in tables {
        let quoted_table = format!("\"{}\"", table.replace('"', "\"\""));
        if cleared_tables.contains(&table.as_str()) {
            transaction.execute(&format!("DELETE FROM {quoted_table}"), [])
                .map_err(|error| format!("clear {table} for device id cutover: {error}"))?;
            continue;
        }
        let columns = {
            let mut statement = transaction.prepare(&format!("PRAGMA table_info({quoted_table})"))
                .map_err(|error| format!("read {table} columns for device id cutover: {error}"))?;
            let rows = statement.query_map([], |row| row.get::<_, String>(1))
                .map_err(|error| format!("read {table} columns for device id cutover: {error}"))?;
            rows.collect::<Result<Vec<_>, _>>().map_err(|error| format!("read {table} columns for device id cutover: {error}"))?
        };
        for column in columns {
            let quoted_column = format!("\"{}\"", column.replace('"', "\"\""));
            // A row already keyed by `current` (left by an earlier identity
            // change) must not abort the cutover: the row being re-keyed is the
            // live one, so it replaces the stale duplicate.
            transaction.execute(
                &format!("UPDATE OR REPLACE {quoted_table} SET {quoted_column} = replace({quoted_column}, ?1, ?2)                           WHERE typeof({quoted_column}) = 'text' AND instr({quoted_column}, ?1) > 0"),
                rusqlite::params![previous, current],
            ).map_err(|error| format!("re-key {table}.{column} for device id cutover: {error}"))?;
        }
    }
    transaction.commit().map_err(|error| format!("commit device id cutover: {error}"))
}

fn existing_workspace_host(directory: &Path) -> Result<Option<String>, String> {
    let path = directory.join(CONVERSATION_DATABASE_FILE);
    if !path.is_file() {
        return Ok(None);
    }
    let connection = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|error| format!("open existing conversation workspace identity: {error}"))?;
    let device_id = connection
        .query_row(
            "SELECT host_device_id FROM workspace_metadata WHERE singleton = 1",
            [],
            |row| row.get::<_, Option<String>>(0),
        )
        .optional()
        .map_err(|error| format!("read existing conversation workspace identity: {error}"))?
        .flatten()
        .filter(|value| !value.trim().is_empty());
    if let Some(device_id) = device_id.as_deref() {
        validate_device_id(device_id)?;
    }
    Ok(device_id)
}

fn write_identity(path: &Path, device_id: &str) -> Result<(), String> {
    let temporary = temporary_path(path);
    std::fs::write(&temporary, format!("{device_id}\n"))
        .map_err(|error| format!("write temporary Assistant device identity: {error}"))?;
    protect_file(&temporary)?;
    std::fs::rename(&temporary, path)
        .map_err(|error| format!("commit durable Assistant device identity: {error}"))?;
    protect_file(path)
}

fn temporary_path(path: &Path) -> PathBuf {
    path.with_extension(format!("tmp-{}", std::process::id()))
}

fn validate_device_id(device_id: &str) -> Result<(), String> {
    if device_id.trim().is_empty()
        || device_id.len() > MAX_DEVICE_ID_BYTES
        || !device_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b':'))
    {
        return Err("durable Assistant device identity is invalid".into());
    }
    Ok(())
}

#[cfg(unix)]
fn protect_directory(path: &Path) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700))
        .map_err(|error| format!("protect Assistant app data directory: {error}"))
}

#[cfg(not(unix))]
fn protect_directory(_path: &Path) -> Result<(), String> {
    Ok(())
}

#[cfg(unix)]
fn protect_file(path: &Path) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))
        .map_err(|error| format!("protect durable Assistant device identity: {error}"))
}

#[cfg(not(unix))]
fn protect_file(_path: &Path) -> Result<(), String> {
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cutover_rekeys_text_references_and_clears_pairings() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join(CONVERSATION_DATABASE_FILE);
        let connection = Connection::open(&path).unwrap();
        connection.execute_batch(
            "CREATE TABLE workspace_metadata(singleton INTEGER, host_device_id TEXT, host_epoch TEXT);
             INSERT INTO workspace_metadata VALUES (1, 'desktop-0e4a5577-85f4-411c-82f7-c879a632b65c', 'epoch-1');
             CREATE TABLE sync_log(payload_json TEXT, payload BLOB);
             INSERT INTO sync_log VALUES ('{\"hostDeviceId\":\"desktop-0e4a5577-85f4-411c-82f7-c879a632b65c\",\"other\":\"mobile-0c19e21b-unrelated\"}', X'00');
             CREATE TABLE conversations(host_device_id TEXT, title TEXT, normalized TEXT);
             INSERT INTO conversations VALUES ('desktop-0e4a5577-85f4-411c-82f7-c879a632b65c', 'Hello', NULL);
             CREATE TABLE paired_devices(device_id TEXT, host_device_id TEXT);
             INSERT INTO paired_devices VALUES ('mobile-1', 'desktop-0e4a5577-85f4-411c-82f7-c879a632b65c');",
        ).unwrap();
        drop(connection);

        rekey_database(&path, "desktop-0e4a5577-85f4-411c-82f7-c879a632b65c", "openrtc-new", &["paired_devices"]).unwrap();
        // Idempotent: a rerun after an interrupted cutover changes nothing further.
        rekey_database(&path, "desktop-0e4a5577-85f4-411c-82f7-c879a632b65c", "openrtc-new", &["paired_devices"]).unwrap();

        let connection = Connection::open(&path).unwrap();
        let host: String = connection.query_row("SELECT host_device_id FROM workspace_metadata", [], |row| row.get(0)).unwrap();
        let payload: String = connection.query_row("SELECT payload_json FROM sync_log", [], |row| row.get(0)).unwrap();
        let pairings: i64 = connection.query_row("SELECT count(*) FROM paired_devices", [], |row| row.get(0)).unwrap();
        assert_eq!(host, "openrtc-new");
        assert_eq!(payload, "{\"hostDeviceId\":\"openrtc-new\",\"other\":\"mobile-0c19e21b-unrelated\"}");
        assert_eq!(pairings, 0);
        let conversation_host: String = connection.query_row("SELECT host_device_id FROM conversations", [], |row| row.get(0)).unwrap();
        assert_eq!(conversation_host, "openrtc-new");
    }

    #[test]
    fn cutover_replaces_rows_already_keyed_by_the_new_id() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join(CONVERSATION_DATABASE_FILE);
        let connection = Connection::open(&path).unwrap();
        connection.execute_batch(
            "CREATE TABLE replica_profile_migration(workspace_id TEXT NOT NULL, device_id TEXT NOT NULL, PRIMARY KEY(workspace_id, device_id)) WITHOUT ROWID;
             INSERT INTO replica_profile_migration VALUES ('aw-1', 'openrtc-old'), ('aw-1', 'app-minted');
             CREATE TABLE replica_workspace(singleton INTEGER PRIMARY KEY, workspace_id TEXT, local_device_id TEXT);
             INSERT INTO replica_workspace VALUES (1, 'aw-1', 'app-minted');",
        ).unwrap();
        drop(connection);

        rekey_database(&path, "app-minted", "openrtc-old", &[]).unwrap();

        let connection = Connection::open(&path).unwrap();
        let markers: Vec<String> = connection
            .prepare("SELECT device_id FROM replica_profile_migration").unwrap()
            .query_map([], |row| row.get(0)).unwrap()
            .collect::<Result<_, _>>().unwrap();
        let local: String = connection.query_row("SELECT local_device_id FROM replica_workspace", [], |row| row.get(0)).unwrap();
        assert_eq!(markers, vec!["openrtc-old".to_string()]);
        assert_eq!(local, "openrtc-old");
    }

    #[test]
    fn accepts_product_device_ids_and_rejects_unsafe_values() {
        assert!(validate_device_id("desktop-22e3c3f5-f872-45aa-9197-6a2a3e64c52f").is_ok());
        assert!(validate_device_id("").is_err());
        assert!(validate_device_id("../desktop").is_err());
        assert!(validate_device_id("desktop\nother").is_err());
    }
}
