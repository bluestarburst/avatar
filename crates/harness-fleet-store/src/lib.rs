use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, OnceLock},
};
use tauri::Manager;

const MAX_RECORD_BYTES: usize = 256 * 1024;
const MAX_EVENTS_PER_TARGET: i64 = 2_000;
static STORES: OnceLock<Mutex<HashMap<PathBuf, Arc<Mutex<Store>>>>> = OnceLock::new();

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum HarnessStoreRequest {
    Initialize,
    GetOrCreateAuthority {
        host_device_id: String,
    },
    RotateAuthority {
        host_device_id: String,
    },
    Enqueue {
        message: Value,
    },
    Pending {
        target_device_id: Option<String>,
    },
    RecordAttempt {
        message_id: String,
        at: String,
    },
    Discard {
        message_id: String,
        reason: String,
        at: String,
    },
    Acknowledge {
        ack: Value,
    },
    Result {
        command_id: String,
    },
    ClaimExecution {
        key: String,
    },
    RecordResult {
        result: Value,
    },
    NextEventPosition,
    AppendEvent {
        event: Value,
    },
    EventsAfter {
        target_device_id: String,
        cursor: Option<String>,
    },
    LoadProjection {
        host_device_id: String,
        authority_epoch: String,
    },
    SaveProjection {
        host_device_id: String,
        authority_epoch: String,
        projection: Value,
    },
    SaveMigration {
        migration: Value,
    },
    LoadMigration {
        migration_id: String,
    },
    RecoverableMigrations,
    LoadRoleRouting,
    SaveRoleRouting {
        routing: Value,
    },
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HarnessStoreResponse {
    pub payload: Value,
}

pub fn execute(
    app: &tauri::AppHandle,
    request: HarnessStoreRequest,
) -> Result<HarnessStoreResponse, String> {
    let directory = harness_store_directory(app)?;
    std::fs::create_dir_all(&directory).map_err(|error| error.to_string())?;
    execute_path(&directory.join("assistant-harness-fleet.sqlite3"), request)
}

fn harness_store_directory(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    if std::env::var("VITE_ASSISTANT_E2E").ok().as_deref() == Some("1") {
        let configured = std::env::var_os("ASSISTANT_E2E_HARNESS_DIR")
            .filter(|value| !value.is_empty())
            .ok_or_else(|| "ASSISTANT_E2E_HARNESS_DIR is required in native E2E".to_string())?;
        let path = PathBuf::from(configured);
        if !path.is_absolute() {
            return Err("ASSISTANT_E2E_HARNESS_DIR must be absolute".to_string());
        }
        return Ok(path);
    }
    app.path()
        .app_local_data_dir()
        .map_err(|error| error.to_string())
}

pub fn execute_path(
    path: &Path,
    request: HarnessStoreRequest,
) -> Result<HarnessStoreResponse, String> {
    let stores = STORES.get_or_init(|| Mutex::new(HashMap::new()));
    let store = {
        let mut guard = stores
            .lock()
            .map_err(|_| "harness store registry poisoned".to_string())?;
        if let Some(store) = guard.get(path) {
            Arc::clone(store)
        } else {
            let store = Arc::new(Mutex::new(
                Store::open(path).map_err(|error| error.to_string())?,
            ));
            guard.insert(path.to_path_buf(), Arc::clone(&store));
            store
        }
    };
    let payload = store
        .lock()
        .map_err(|_| "harness store poisoned".to_string())?
        .execute(request)
        .map_err(|error| error.to_string())?;
    Ok(HarnessStoreResponse { payload })
}

struct Store {
    connection: Connection,
}

impl Store {
    fn open(path: &Path) -> rusqlite::Result<Self> {
        let connection = Connection::open(path)?;
        connection.busy_timeout(std::time::Duration::from_secs(5))?;
        connection.pragma_update(None, "journal_mode", "WAL")?;
        connection.pragma_update(None, "synchronous", "FULL")?;
        connection.execute_batch(
            r#"
          CREATE TABLE IF NOT EXISTS authority (
            host_device_id TEXT PRIMARY KEY,
            authority_epoch TEXT NOT NULL,
            generation INTEGER NOT NULL CHECK(generation > 0),
            updated_at TEXT NOT NULL
          ) WITHOUT ROWID;
          CREATE TABLE IF NOT EXISTS outbox (
            message_id TEXT PRIMARY KEY,
            command_id TEXT NOT NULL UNIQUE,
            target_device_id TEXT NOT NULL,
            action TEXT NOT NULL,
            message_json TEXT NOT NULL CHECK(length(message_json) <= 262144),
            attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0),
            last_attempt_at TEXT
          ) WITHOUT ROWID;
          CREATE INDEX IF NOT EXISTS outbox_target ON outbox(target_device_id, message_id);
          CREATE TABLE IF NOT EXISTS dead_letters (
            message_id TEXT PRIMARY KEY,
            command_id TEXT NOT NULL,
            reason TEXT NOT NULL CHECK(reason IN ('expired', 'revoked', 'cancelled')),
            discarded_at TEXT NOT NULL,
            message_json TEXT NOT NULL CHECK(length(message_json) <= 262144)
          ) WITHOUT ROWID;
          CREATE TABLE IF NOT EXISTS executions (
            execution_key TEXT PRIMARY KEY CHECK(length(execution_key) BETWEEN 1 AND 4096)
          ) WITHOUT ROWID;
          CREATE TABLE IF NOT EXISTS results (
            command_id TEXT PRIMARY KEY,
            result_json TEXT NOT NULL CHECK(length(result_json) <= 262144)
          ) WITHOUT ROWID;
          CREATE TABLE IF NOT EXISTS event_clock (
            singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
            sequence INTEGER NOT NULL CHECK(sequence >= 0)
          );
          INSERT OR IGNORE INTO event_clock(singleton, sequence) VALUES (1, 0);
          CREATE TABLE IF NOT EXISTS events (
            event_id TEXT PRIMARY KEY,
            target_device_id TEXT NOT NULL,
            sequence INTEGER NOT NULL UNIQUE CHECK(sequence > 0),
            event_json TEXT NOT NULL CHECK(length(event_json) <= 262144)
          ) WITHOUT ROWID;
          CREATE INDEX IF NOT EXISTS events_target_sequence ON events(target_device_id, sequence);
          CREATE TABLE IF NOT EXISTS projections (
            host_device_id TEXT NOT NULL,
            authority_epoch TEXT NOT NULL,
            projection_json TEXT NOT NULL CHECK(length(projection_json) <= 262144),
            PRIMARY KEY(host_device_id, authority_epoch)
          ) WITHOUT ROWID;
          CREATE TABLE IF NOT EXISTS job_migrations (
            migration_id TEXT PRIMARY KEY,
            state TEXT NOT NULL,
            revision INTEGER NOT NULL CHECK(revision >= 0),
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            migration_json TEXT NOT NULL CHECK(length(migration_json) <= 262144)
          ) WITHOUT ROWID;
          CREATE TABLE IF NOT EXISTS role_routing (
            slot INTEGER PRIMARY KEY CHECK(slot = 1),
            routing_json TEXT NOT NULL CHECK(length(routing_json) <= 262144)
          );
          CREATE INDEX IF NOT EXISTS job_migrations_recovery
            ON job_migrations(state, updated_at, migration_id);
        "#,
        )?;
        secure_owner_only(path)?;
        Ok(Self { connection })
    }

    fn execute(&mut self, request: HarnessStoreRequest) -> rusqlite::Result<Value> {
        match request {
            HarnessStoreRequest::Initialize => Ok(json!({ "ready": true })),
            HarnessStoreRequest::GetOrCreateAuthority { host_device_id } => {
                self.authority(&host_device_id, false)
            }
            HarnessStoreRequest::RotateAuthority { host_device_id } => {
                self.authority(&host_device_id, true)
            }
            HarnessStoreRequest::Enqueue { message } => self.enqueue(message),
            HarnessStoreRequest::Pending { target_device_id } => {
                self.pending(target_device_id.as_deref())
            }
            HarnessStoreRequest::RecordAttempt { message_id, at } => {
                let changed = self.connection.execute(
                    "UPDATE outbox SET attempts = attempts + 1, last_attempt_at = ?2 WHERE message_id = ?1",
                    params![message_id, at],
                )?;
                if changed != 1 {
                    return Err(invalid("unknown harness outbox message"));
                }
                Ok(json!({ "recorded": true }))
            }
            HarnessStoreRequest::Discard {
                message_id,
                reason,
                at,
            } => self.discard(&message_id, &reason, &at),
            HarnessStoreRequest::Acknowledge { ack } => self.acknowledge(ack),
            HarnessStoreRequest::Result { command_id } => {
                let encoded: Option<String> = self
                    .connection
                    .query_row(
                        "SELECT result_json FROM results WHERE command_id = ?1",
                        [command_id],
                        |row| row.get(0),
                    )
                    .optional()?;
                encoded
                    .map(|value| decode(&value))
                    .transpose()
                    .map(|value| json!({ "result": value }))
            }
            HarnessStoreRequest::ClaimExecution { key } => self.claim_execution(&key),
            HarnessStoreRequest::RecordResult { result } => self.record_result(result),
            HarnessStoreRequest::NextEventPosition => self.next_event_position(),
            HarnessStoreRequest::AppendEvent { event } => self.append_event(event),
            HarnessStoreRequest::EventsAfter {
                target_device_id,
                cursor,
            } => self.events_after(&target_device_id, cursor.as_deref()),
            HarnessStoreRequest::LoadProjection {
                host_device_id,
                authority_epoch,
            } => {
                let encoded: Option<String> = self.connection.query_row(
                    "SELECT projection_json FROM projections WHERE host_device_id = ?1 AND authority_epoch = ?2",
                    params![host_device_id, authority_epoch], |row| row.get(0),
                ).optional()?;
                encoded
                    .map(|value| decode(&value))
                    .transpose()
                    .map(|value| json!({ "projection": value }))
            }
            HarnessStoreRequest::SaveProjection {
                host_device_id,
                authority_epoch,
                projection,
            } => {
                let encoded = encode(&projection)?;
                self.connection.execute(
                    "INSERT INTO projections(host_device_id, authority_epoch, projection_json) VALUES (?1, ?2, ?3)
                     ON CONFLICT(host_device_id, authority_epoch) DO UPDATE SET projection_json = excluded.projection_json",
                    params![host_device_id, authority_epoch, encoded],
                )?;
                Ok(json!({ "stored": true }))
            }
            HarnessStoreRequest::LoadRoleRouting => {
                let encoded: Option<String> = self
                    .connection
                    .query_row("SELECT routing_json FROM role_routing WHERE slot = 1", [], |row| row.get(0))
                    .optional()?;
                encoded
                    .map(|value| decode(&value))
                    .transpose()
                    .map(|value| json!({ "routing": value }))
            }
            HarnessStoreRequest::SaveRoleRouting { routing } => {
                let encoded = encode(&routing)?;
                self.connection.execute(
                    "INSERT INTO role_routing(slot, routing_json) VALUES (1, ?1)
                     ON CONFLICT(slot) DO UPDATE SET routing_json = excluded.routing_json",
                    params![encoded],
                )?;
                Ok(json!({ "stored": true }))
            }
            HarnessStoreRequest::SaveMigration { migration } => self.save_migration(migration),
            HarnessStoreRequest::LoadMigration { migration_id } => {
                self.load_migration(&migration_id)
            }
            HarnessStoreRequest::RecoverableMigrations => self.recoverable_migrations(),
        }
    }

    fn authority(&mut self, host_device_id: &str, rotate: bool) -> rusqlite::Result<Value> {
        if host_device_id.is_empty() {
            return Err(invalid("host device id is required"));
        }
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let current: Option<(String, i64)> = transaction
            .query_row(
                "SELECT authority_epoch, generation FROM authority WHERE host_device_id = ?1",
                [host_device_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;
        let (epoch, generation) = match current {
            Some(value) if !rotate => value,
            Some((_, generation)) => (
                format!("authority-{}", uuid::Uuid::new_v4()),
                generation + 1,
            ),
            None => (format!("authority-{}", uuid::Uuid::new_v4()), 1),
        };
        transaction.execute(
            "INSERT INTO authority(host_device_id, authority_epoch, generation, updated_at) VALUES (?1, ?2, ?3, datetime('now'))
             ON CONFLICT(host_device_id) DO UPDATE SET authority_epoch = excluded.authority_epoch, generation = excluded.generation, updated_at = excluded.updated_at",
            params![host_device_id, epoch, generation],
        )?;
        transaction.commit()?;
        Ok(json!({ "authorityEpoch": epoch, "generation": generation }))
    }

    fn enqueue(&mut self, message: Value) -> rusqlite::Result<Value> {
        let message_id = field(&message, "messageId")?;
        let command = message
            .get("command")
            .ok_or_else(|| invalid("command is required"))?;
        let command_id = field(command, "commandId")?;
        let target = field(&message, "targetDeviceId")?;
        let action = field(command, "action")?;
        let encoded = encode(&message)?;
        self.connection.execute(
            "INSERT OR IGNORE INTO outbox(message_id, command_id, target_device_id, action, message_json) VALUES (?1, ?2, ?3, ?4, ?5)",
            params![message_id, command_id, target, action, encoded],
        )?;
        Ok(json!({ "stored": true }))
    }

    fn pending(&self, target: Option<&str>) -> rusqlite::Result<Value> {
        let sql = if target.is_some() {
            "SELECT message_json, attempts, last_attempt_at FROM outbox WHERE target_device_id = ?1 ORDER BY message_id"
        } else {
            "SELECT message_json, attempts, last_attempt_at FROM outbox ORDER BY message_id"
        };
        let mut statement = self.connection.prepare(sql)?;
        let map = |row: &rusqlite::Row<'_>| -> rusqlite::Result<Value> {
            let encoded: String = row.get(0)?;
            Ok(
                json!({ "message": decode(&encoded)?, "attemptCount": row.get::<_, i64>(1)?, "lastAttemptAt": row.get::<_, Option<String>>(2)? }),
            )
        };
        let rows = if let Some(target) = target {
            statement
                .query_map([target], map)?
                .collect::<rusqlite::Result<Vec<_>>>()?
        } else {
            statement
                .query_map([], map)?
                .collect::<rusqlite::Result<Vec<_>>>()?
        };
        Ok(json!({ "entries": rows }))
    }

    fn acknowledge(&mut self, ack: Value) -> rusqlite::Result<Value> {
        let acked = field(&ack, "ackedMessageId")?;
        let encoded: Option<String> = self
            .connection
            .query_row(
                "SELECT message_json FROM outbox WHERE message_id = ?1",
                [&acked],
                |row| row.get(0),
            )
            .optional()?;
        let Some(encoded) = encoded else {
            return Ok(json!({ "acknowledged": false }));
        };
        let message = decode(&encoded)?;
        let command = message
            .get("command")
            .ok_or_else(|| invalid("stored command missing"))?;
        let bound = field(&ack, "targetDeviceId")? == field(&message, "senderDeviceId")?
            && field(&ack, "senderDeviceId")? == field(&message, "targetDeviceId")?
            && field(&ack, "harnessId")? == field(&message, "harnessId")?
            && field(&ack, "authorityEpoch")? == field(&message, "authorityEpoch")?
            && field(&ack, "commandId")? == field(command, "commandId")?
            && field(&ack, "action")? == field(command, "action")?;
        if bound {
            self.connection
                .execute("DELETE FROM outbox WHERE message_id = ?1", [&acked])?;
        }
        Ok(json!({ "acknowledged": bound }))
    }

    fn discard(&mut self, message_id: &str, reason: &str, at: &str) -> rusqlite::Result<Value> {
        if !matches!(reason, "expired" | "revoked" | "cancelled") {
            return Err(invalid("invalid harness discard reason"));
        }
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let stored: Option<(String, String)> = transaction
            .query_row(
                "SELECT command_id, message_json FROM outbox WHERE message_id = ?1",
                [message_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;
        let Some((command_id, message_json)) = stored else {
            transaction.commit()?;
            return Ok(json!({ "discarded": false }));
        };
        transaction.execute(
            "INSERT OR IGNORE INTO dead_letters(message_id, command_id, reason, discarded_at, message_json) VALUES (?1, ?2, ?3, ?4, ?5)",
            params![message_id, command_id, reason, at, message_json],
        )?;
        transaction.execute("DELETE FROM outbox WHERE message_id = ?1", [message_id])?;
        transaction.commit()?;
        Ok(json!({ "discarded": true }))
    }

    fn claim_execution(&mut self, key: &str) -> rusqlite::Result<Value> {
        let changed = self.connection.execute(
            "INSERT OR IGNORE INTO executions(execution_key) VALUES (?1)",
            [key],
        )?;
        Ok(json!({ "claimed": changed == 1 }))
    }

    fn record_result(&mut self, result: Value) -> rusqlite::Result<Value> {
        let command_id = field(&result, "commandId")?;
        let encoded = encode(&result)?;
        let changed = self.connection.execute(
            "INSERT OR IGNORE INTO results(command_id, result_json) VALUES (?1, ?2)",
            params![command_id, encoded],
        )?;
        Ok(json!({ "status": if changed == 1 { "stored" } else { "duplicate" } }))
    }

    fn next_event_position(&mut self) -> rusqlite::Result<Value> {
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        transaction.execute(
            "UPDATE event_clock SET sequence = sequence + 1 WHERE singleton = 1",
            [],
        )?;
        let sequence: i64 = transaction.query_row(
            "SELECT sequence FROM event_clock WHERE singleton = 1",
            [],
            |row| row.get(0),
        )?;
        transaction.commit()?;
        Ok(json!({ "sequence": sequence, "cursor": format!("event:{sequence}") }))
    }

    fn append_event(&mut self, event: Value) -> rusqlite::Result<Value> {
        let event_id = field(&event, "eventId")?;
        let target = field(&event, "targetDeviceId")?;
        let sequence = event
            .get("sequence")
            .and_then(Value::as_i64)
            .filter(|value| *value > 0)
            .ok_or_else(|| invalid("event sequence is required"))?;
        if field(&event, "cursor")? != format!("event:{sequence}") {
            return Err(invalid("event cursor is not bound to its sequence"));
        }
        let encoded = encode(&event)?;
        let changed = self.connection.execute(
            "INSERT OR IGNORE INTO events(event_id, target_device_id, sequence, event_json) VALUES (?1, ?2, ?3, ?4)",
            params![event_id, target, sequence, encoded],
        )?;
        if changed == 1 {
            self.connection.execute(
                "DELETE FROM events
                 WHERE target_device_id = ?1
                   AND sequence NOT IN (
                     SELECT sequence FROM events
                     WHERE target_device_id = ?1
                     ORDER BY sequence DESC
                     LIMIT ?2
                   )",
                params![target, MAX_EVENTS_PER_TARGET],
            )?;
        }
        Ok(json!({ "status": if changed == 1 { "stored" } else { "duplicate" } }))
    }

    fn events_after(&self, target: &str, cursor: Option<&str>) -> rusqlite::Result<Value> {
        let after = cursor.map(parse_event_cursor).transpose()?.unwrap_or(0);
        let mut statement = self.connection.prepare(
            "SELECT event_json FROM events WHERE target_device_id = ?1 AND sequence > ?2 ORDER BY sequence LIMIT 1000",
        )?;
        let events = statement
            .query_map(params![target, after], |row| {
                let encoded: String = row.get(0)?;
                decode(&encoded)
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(json!({ "events": events }))
    }

    fn save_migration(&mut self, migration: Value) -> rusqlite::Result<Value> {
        let migration_id = field(&migration, "migrationId")?;
        let state = field(&migration, "state")?;
        if !matches!(
            state.as_str(),
            "requested"
                | "source_paused"
                | "target_prepared"
                | "committed"
                | "rolling_back"
                | "rolled_back"
                | "failed"
        ) {
            return Err(invalid("invalid job migration state"));
        }
        let revision = migration
            .get("revision")
            .and_then(Value::as_i64)
            .filter(|value| *value >= 0)
            .ok_or_else(|| invalid("job migration revision is required"))?;
        let created_at = field(&migration, "createdAt")?;
        let updated_at = field(&migration, "updatedAt")?;
        let encoded = encode(&migration)?;
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let current: Option<(i64, String)> = transaction
            .query_row(
                "SELECT revision, created_at FROM job_migrations WHERE migration_id = ?1",
                [&migration_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;
        if let Some((current_revision, current_created_at)) = current {
            if revision < current_revision {
                return Err(invalid("job migration revision moved backwards"));
            }
            if created_at != current_created_at {
                return Err(invalid(
                    "job migration identity was reused with a different creation time",
                ));
            }
        }
        transaction.execute(
            "INSERT INTO job_migrations(migration_id, state, revision, created_at, updated_at, migration_json)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT(migration_id) DO UPDATE SET
               state = excluded.state,
               revision = excluded.revision,
               updated_at = excluded.updated_at,
               migration_json = excluded.migration_json",
            params![migration_id, state, revision, created_at, updated_at, encoded],
        )?;
        transaction.commit()?;
        Ok(json!({ "stored": true }))
    }

    fn load_migration(&self, migration_id: &str) -> rusqlite::Result<Value> {
        if migration_id.is_empty() {
            return Err(invalid("job migration id is required"));
        }
        let encoded: Option<String> = self
            .connection
            .query_row(
                "SELECT migration_json FROM job_migrations WHERE migration_id = ?1",
                [migration_id],
                |row| row.get(0),
            )
            .optional()?;
        encoded
            .map(|value| decode(&value))
            .transpose()
            .map(|migration| json!({ "migration": migration }))
    }

    fn recoverable_migrations(&self) -> rusqlite::Result<Value> {
        let mut statement = self.connection.prepare(
            "SELECT migration_json FROM job_migrations
             WHERE state NOT IN ('committed', 'rolled_back')
             ORDER BY created_at, migration_id",
        )?;
        let migrations = statement
            .query_map([], |row| {
                let encoded: String = row.get(0)?;
                decode(&encoded)
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(json!({ "migrations": migrations }))
    }
}

fn parse_event_cursor(value: &str) -> rusqlite::Result<i64> {
    value
        .strip_prefix("event:")
        .and_then(|value| value.parse::<i64>().ok())
        .filter(|value| *value >= 0)
        .ok_or_else(|| invalid("invalid event cursor"))
}

fn field(value: &Value, name: &str) -> rusqlite::Result<String> {
    value
        .get(name)
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
        .ok_or_else(|| invalid(&format!("{name} is required")))
}
fn encode(value: &Value) -> rusqlite::Result<String> {
    let encoded = serde_json::to_string(value).map_err(|error| invalid(&error.to_string()))?;
    if encoded.len() > MAX_RECORD_BYTES {
        return Err(invalid("harness record exceeds size limit"));
    }
    Ok(encoded)
}
fn decode(value: &str) -> rusqlite::Result<Value> {
    serde_json::from_str(value).map_err(|error| invalid(&error.to_string()))
}
fn invalid(message: &str) -> rusqlite::Error {
    rusqlite::Error::InvalidParameterName(message.to_string())
}

fn secure_owner_only(path: &Path) -> rusqlite::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mut permissions = std::fs::metadata(path)
            .map_err(|error| invalid(&error.to_string()))?
            .permissions();
        permissions.set_mode(0o600);
        std::fs::set_permissions(path, permissions).map_err(|error| invalid(&error.to_string()))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn command() -> Value {
        json!({
            "messageId":"message-1", "senderDeviceId":"phone", "targetDeviceId":"host", "harnessId":"harness:host:default", "authorityEpoch":"authority-one",
            "command": { "commandId":"command-1", "action":"jobs.list" }
        })
    }
    fn ack(action: &str) -> Value {
        json!({
            "ackedMessageId":"message-1", "commandId":"command-1", "action":action,
            "senderDeviceId":"host", "targetDeviceId":"phone", "harnessId":"harness:host:default", "authorityEpoch":"authority-one"
        })
    }

    #[test]
    fn persists_outbox_and_requires_action_bound_ack() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("fleet.sqlite3");
        let mut store = Store::open(&path).unwrap();
        store.enqueue(command()).unwrap();
        assert_eq!(
            store.pending(None).unwrap()["entries"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        assert_eq!(
            store.acknowledge(ack("jobs.run")).unwrap()["acknowledged"],
            false
        );
        assert_eq!(
            store.pending(None).unwrap()["entries"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        assert_eq!(
            store.acknowledge(ack("jobs.list")).unwrap()["acknowledged"],
            true
        );
        drop(store);
        assert_eq!(
            Store::open(&path).unwrap().pending(None).unwrap()["entries"]
                .as_array()
                .unwrap()
                .len(),
            0
        );
    }

    #[test]
    fn role_routing_survives_reopen_and_replaces_in_place() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("fleet.sqlite3");
        let mut store = Store::open(&path).unwrap();
        assert_eq!(store.execute(HarnessStoreRequest::LoadRoleRouting).unwrap()["routing"], Value::Null);
        for model in ["first", "second"] {
            let routing = json!({ "version": 1, "profiles": { "default": { "primary": { "deviceId": "desk", "model": { "version": 1, "provider": "llamacpp", "model": model, "connectionId": "llamacpp" } } } } });
            store.execute(HarnessStoreRequest::SaveRoleRouting { routing }).unwrap();
        }
        drop(store);
        let mut reopened = Store::open(&path).unwrap();
        let loaded = reopened.execute(HarnessStoreRequest::LoadRoleRouting).unwrap();
        assert_eq!(loaded["routing"]["profiles"]["default"]["primary"]["model"]["model"], "second");
    }

    #[test]
    fn authority_is_stable_until_explicit_rotation() {
        let directory = tempfile::tempdir().unwrap();
        let mut store = Store::open(&directory.path().join("fleet.sqlite3")).unwrap();
        let first = store.authority("host", false).unwrap();
        let second = store.authority("host", false).unwrap();
        let rotated = store.authority("host", true).unwrap();
        assert_eq!(first, second);
        assert_ne!(first["authorityEpoch"], rotated["authorityEpoch"]);
        assert_eq!(rotated["generation"], 2);
    }

    #[test]
    fn expired_commands_move_to_dead_letters_atomically() {
        let directory = tempfile::tempdir().unwrap();
        let mut store = Store::open(&directory.path().join("fleet.sqlite3")).unwrap();
        store.enqueue(command()).unwrap();
        assert_eq!(
            store
                .discard("message-1", "expired", "2026-08-09T12:06:00Z")
                .unwrap()["discarded"],
            true
        );
        assert!(store.pending(None).unwrap()["entries"]
            .as_array()
            .unwrap()
            .is_empty());
        let count: i64 = store.connection.query_row(
            "SELECT COUNT(*) FROM dead_letters WHERE message_id = 'message-1' AND reason = 'expired'",
            [],
            |row| row.get(0),
        ).unwrap();
        assert_eq!(count, 1);
    }

    #[test]
    fn replays_events_after_a_durable_cursor() {
        let directory = tempfile::tempdir().unwrap();
        let mut store = Store::open(&directory.path().join("fleet.sqlite3")).unwrap();
        let first = store.next_event_position().unwrap();
        let second = store.next_event_position().unwrap();
        for position in [&first, &second] {
            store
                .append_event(json!({
                    "eventId": format!("event-{}", position["sequence"]),
                    "targetDeviceId": "phone",
                    "sequence": position["sequence"],
                    "cursor": position["cursor"]
                }))
                .unwrap();
        }
        let replay = store
            .events_after("phone", first["cursor"].as_str())
            .unwrap();
        assert_eq!(replay["events"].as_array().unwrap().len(), 1);
        assert_eq!(replay["events"][0]["sequence"], second["sequence"]);
    }

    #[test]
    fn bounds_durable_events_per_controller() {
        let directory = tempfile::tempdir().unwrap();
        let mut store = Store::open(&directory.path().join("fleet.sqlite3")).unwrap();
        for index in 1..=(MAX_EVENTS_PER_TARGET + 1) {
            store
                .append_event(json!({
                    "eventId": format!("event-{index}"),
                    "targetDeviceId": "phone",
                    "sequence": index,
                    "cursor": format!("event:{index}")
                }))
                .unwrap();
        }
        let count: i64 = store
            .connection
            .query_row(
                "SELECT COUNT(*) FROM events WHERE target_device_id = 'phone'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        let oldest: i64 = store
            .connection
            .query_row(
                "SELECT MIN(sequence) FROM events WHERE target_device_id = 'phone'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(count, MAX_EVENTS_PER_TARGET);
        assert_eq!(oldest, 2);
    }

    #[test]
    fn persists_recoverable_job_migrations_and_fences_revision_regressions() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("fleet.sqlite3");
        let mut store = Store::open(&path).unwrap();
        let requested = json!({
            "migrationId": "migration-1",
            "state": "requested",
            "revision": 0,
            "createdAt": "2026-08-09T12:00:00Z",
            "updatedAt": "2026-08-09T12:00:00Z"
        });
        store.save_migration(requested.clone()).unwrap();
        assert_eq!(
            store.load_migration("migration-1").unwrap()["migration"],
            requested
        );
        assert_eq!(
            store.recoverable_migrations().unwrap()["migrations"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        let committed = json!({
            "migrationId": "migration-1",
            "state": "committed",
            "revision": 1,
            "createdAt": "2026-08-09T12:00:00Z",
            "updatedAt": "2026-08-09T12:01:00Z"
        });
        store.save_migration(committed).unwrap();
        assert!(store.recoverable_migrations().unwrap()["migrations"]
            .as_array()
            .unwrap()
            .is_empty());
        assert!(store.save_migration(requested).is_err());
        drop(store);
        assert_eq!(
            Store::open(&path)
                .unwrap()
                .load_migration("migration-1")
                .unwrap()["migration"]["state"],
            "committed"
        );
    }
    #[test]
    fn execution_claim_survives_reopen_without_a_result() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("fleet.sqlite3");
        let mut first = Store::open(&path).unwrap();
        assert_eq!(
            first.claim_execution("create:draft-1").unwrap()["claimed"],
            true
        );
        let mut second = Store::open(&path).unwrap();
        assert_eq!(
            second.claim_execution("create:draft-1").unwrap()["claimed"],
            false
        );
        drop(first);
        drop(second);
        let mut reopened = Store::open(&path).unwrap();
        assert_eq!(
            reopened.claim_execution("create:draft-1").unwrap()["claimed"],
            false
        );
        assert_eq!(
            reopened.claim_execution("create:draft-2").unwrap()["claimed"],
            true
        );
    }
}
