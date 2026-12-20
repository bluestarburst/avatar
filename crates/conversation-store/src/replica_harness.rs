//! Test-only seams for `examples/replica_harness.rs`: open a real migrated
//! database and seed its paired devices. Compiled only with the
//! `replica-harness` feature; the apps never enable it.

use std::path::Path;

use rusqlite::{params, Connection};
use serde_json::{json, Value};

pub fn open(path: &Path, client: bool) -> Result<Connection, String> {
    let repository = if client { crate::Repository::open_client(path) } else { crate::Repository::open(path) }
        .map_err(|error| error.to_string())?;
    Ok(repository.connection)
}

/// A device that signed in after the database was seeded: the row the host's
/// pairing repository writes when it enrolls it.
pub fn pair_device(conn: &Connection, host: &str, peer: &str, key: &Value) -> Result<(), String> {
    let record = json!({"deviceId": peer, "displayName": peer, "platform": "ios"});
    conn.execute(
        "INSERT INTO paired_devices(device_id, host_device_id, signing_public_key, paired_at, pairing_epoch, record_json)
         VALUES (?1, ?2, ?3, '2026-11-05T00:00:00.000Z', 'epoch', ?4)",
        params![peer, host, key.to_string(), record.to_string()],
    )
    .map(|_| ())
    .map_err(|error| error.to_string())
}

/// A host database as the shipping app creates it: the host and the
/// devices it has paired.
pub fn seed_host(conn: &Connection, host: &str, peers: &[(String, Value)]) -> Result<(), String> {
    let run = || -> rusqlite::Result<()> {
        crate::initialize_workspace_metadata(conn)?;
        conn.execute("UPDATE workspace_metadata SET host_device_id = ?1", params![host])?;
        for (peer, key) in peers {
            let record = json!({"deviceId": peer, "displayName": peer, "platform": "ios"});
            conn.execute(
                "INSERT INTO paired_devices(device_id, host_device_id, signing_public_key, paired_at, pairing_epoch, record_json)
                 VALUES (?1, ?2, ?3, '2026-11-01T00:00:00.000Z', 'epoch', ?4)",
                params![peer, host, key.to_string(), record.to_string()],
            )?;
        }
        Ok(())
    };
    run().map_err(|error| error.to_string())
}
