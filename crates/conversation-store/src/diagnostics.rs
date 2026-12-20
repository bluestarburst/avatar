use std::{
    collections::{HashMap, VecDeque},
    hash::Hash,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex, OnceLock,
    },
    time::{Duration, Instant},
};

use rusqlite::{ffi, Error, ErrorCode};
use serde::{Deserialize, Serialize};

const DEFAULT_MINIMUM_FREE_BYTES: u64 = 64 * 1024 * 1024;
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;
const CAPACITY_CHECK_INTERVAL: Duration = Duration::from_secs(5);
const MAX_RECENT_OPERATIONAL_EVENTS: usize = 128;

static STATES: OnceLock<Mutex<HashMap<StateKey, Arc<DiagnosticsState>>>> = OnceLock::new();

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum RepositoryMode {
    Host,
    Client,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum MigrationStep {
    OpenDatabase,
    ReadSchemaVersion,
    VerifyPreMigration,
    CreateBackup,
    ApplyMigrations,
    MigrateClientProjection,
    MigrateLegacySessions,
    VerifyPostMigration,
    SecurePermissions,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum DatabaseHealth {
    Healthy,
    Degraded,
    ReadOnly,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum MigrationState {
    Current,
    UpgradeRequired,
    Failed,
    DowngradeRefused,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum MigrationOutcome {
    Started,
    Succeeded,
    Failed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum QueryLatencyBucket {
    Under5Ms,
    Under20Ms,
    Under100Ms,
    Under500Ms,
    AtLeast500Ms,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum OutboxTraceState {
    Pending,
    Leased,
    RetryScheduled,
    DeadLetter,
    Acknowledged,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case", rename_all_fields = "camelCase", deny_unknown_fields)]
enum OperationalEvent {
    Migration {
        occurred_at: String,
        step: MigrationStep,
        outcome: MigrationOutcome,
        count: u64,
    },
    QueryLatency {
        occurred_at: String,
        bucket: QueryLatencyBucket,
        count: u64,
    },
    DatabaseBusy {
        occurred_at: String,
        count: u64,
    },
    DatabaseFull {
        occurred_at: String,
        count: u64,
    },
    SnapshotCreated {
        occurred_at: String,
        count: u64,
    },
    SnapshotRejected {
        occurred_at: String,
        count: u64,
    },
    DuplicateCommand {
        occurred_at: String,
        count: u64,
    },
    OutboxStateTransition {
        occurred_at: String,
        state: OutboxTraceState,
        count: u64,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum FailureCode {
    None,
    DatabaseBusy,
    DatabaseCorrupt,
    DatabaseFull,
    LowStorage,
    MigrationFailed,
    NewerSchema,
    IoError,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct StateKey {
    path: PathBuf,
    mode: RepositoryMode,
}

#[derive(Debug, Clone)]
struct OpenStatus {
    schema_version: usize,
    health: DatabaseHealth,
    quick_check_ok: bool,
    migration_state: MigrationState,
    migration_step: Option<MigrationStep>,
    failure_code: FailureCode,
}

impl Default for OpenStatus {
    fn default() -> Self {
        Self {
            schema_version: 0,
            health: DatabaseHealth::Degraded,
            quick_check_ok: false,
            migration_state: MigrationState::UpgradeRequired,
            migration_step: None,
            failure_code: FailureCode::None,
        }
    }
}

#[derive(Debug, Default)]
struct QueryLatencyCounters {
    under_5_ms: AtomicU64,
    under_20_ms: AtomicU64,
    under_100_ms: AtomicU64,
    under_500_ms: AtomicU64,
    at_least_500_ms: AtomicU64,
}

#[derive(Debug)]
pub(crate) struct DiagnosticsState {
    path: PathBuf,
    mode: RepositoryMode,
    open: Mutex<OpenStatus>,
    query_latency: QueryLatencyCounters,
    busy_count: AtomicU64,
    storage_full_count: AtomicU64,
    snapshot_created_count: AtomicU64,
    snapshot_rejected_count: AtomicU64,
    duplicate_command_count: AtomicU64,
    minimum_free_bytes_override: AtomicU64,
    capacity: Mutex<CapacityCheck>,
    recent_events: Mutex<VecDeque<OperationalEvent>>,
}

#[derive(Debug, Default)]
struct CapacityCheck {
    checked_at: Option<Instant>,
    sufficient: bool,
}

#[derive(Debug, Default)]
pub(crate) struct RepositoryCounts {
    pub current_cursor: u64,
    pub oldest_retained_cursor: u64,
    pub cursor_lag: Option<u64>,
    pub retained_snapshot_count: u64,
    pub retained_snapshot_bytes: u64,
    pub outbox_pending: u64,
    pub outbox_leased: u64,
    pub outbox_retry_scheduled: u64,
    pub outbox_dead_letter: u64,
    pub client_projection: Option<ClientProjectionCounts>,
}

#[derive(Debug, Default)]
pub(crate) struct ClientProjectionCounts {
    pub rebuild_required: bool,
    pub conversation_count: u64,
    pub draft_count: u64,
    pub queued_command_count: u64,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct WorkspaceDiagnostics {
    diagnostics_version: u8,
    captured_at: String,
    repository_mode: RepositoryMode,
    database: DatabaseDiagnostics,
    synchronization: SynchronizationDiagnostics,
    outbox: OutboxDiagnostics,
    client_projection: Option<ClientProjectionDiagnostics>,
    recent_events: Vec<OperationalEvent>,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DatabaseDiagnostics {
    schema_version: usize,
    health: DatabaseHealth,
    quick_check_ok: bool,
    migration_state: MigrationState,
    migration_step: Option<MigrationStep>,
    failure_code: FailureCode,
    query_latency: QueryLatencyDiagnostics,
    busy_count: u64,
    storage_full_count: u64,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct QueryLatencyDiagnostics {
    under_5_ms: u64,
    under_20_ms: u64,
    under_100_ms: u64,
    under_500_ms: u64,
    at_least_500_ms: u64,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SynchronizationDiagnostics {
    current_cursor: String,
    oldest_retained_cursor: String,
    cursor_lag: Option<u64>,
    retained_snapshot_count: u64,
    retained_snapshot_bytes: u64,
    snapshot_created_count: u64,
    snapshot_rejected_count: u64,
    duplicate_command_count: u64,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct OutboxDiagnostics {
    pending: u64,
    leased: u64,
    retry_scheduled: u64,
    dead_letter: u64,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ClientProjectionDiagnostics {
    rebuild_required: bool,
    conversation_count: u64,
    draft_count: u64,
    queued_command_count: u64,
}

pub(crate) fn state_for(path: &Path, mode: RepositoryMode) -> Arc<DiagnosticsState> {
    let states = STATES.get_or_init(|| Mutex::new(HashMap::new()));
    let mut states = states
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    Arc::clone(
        states
            .entry(StateKey {
                path: path.to_path_buf(),
                mode,
            })
            .or_insert_with(|| {
                Arc::new(DiagnosticsState {
                    path: path.to_path_buf(),
                    mode,
                    open: Mutex::new(OpenStatus::default()),
                    query_latency: QueryLatencyCounters::default(),
                    busy_count: AtomicU64::new(0),
                    storage_full_count: AtomicU64::new(0),
                    snapshot_created_count: AtomicU64::new(0),
                    snapshot_rejected_count: AtomicU64::new(0),
                    duplicate_command_count: AtomicU64::new(0),
                    minimum_free_bytes_override: AtomicU64::new(0),
                    capacity: Mutex::new(CapacityCheck::default()),
                    recent_events: Mutex::new(VecDeque::with_capacity(
                        MAX_RECENT_OPERATIONAL_EVENTS,
                    )),
                })
            }),
    )
}

pub(crate) fn existing_state(path: &Path, mode: RepositoryMode) -> Option<Arc<DiagnosticsState>> {
    STATES
        .get()
        .and_then(|states| states.lock().ok())
        .and_then(|states| {
            states
                .get(&StateKey {
                    path: path.to_path_buf(),
                    mode,
                })
                .cloned()
        })
}

impl DiagnosticsState {
    pub(crate) fn record_open_step(&self, step: MigrationStep, schema_version: usize) {
        let mut open = self
            .open
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        open.schema_version = schema_version;
        open.migration_step = Some(step);
        open.migration_state = MigrationState::UpgradeRequired;
        open.health = DatabaseHealth::Degraded;
        open.failure_code = FailureCode::None;
        drop(open);
        self.push_event(OperationalEvent::Migration {
            occurred_at: diagnostic_timestamp(),
            step,
            outcome: MigrationOutcome::Started,
            count: 1,
        });
    }

    pub(crate) fn record_quick_check(&self, ok: bool) {
        let mut open = self
            .open
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        open.quick_check_ok = ok;
    }

    pub(crate) fn record_open_success(&self, schema_version: usize) {
        let mut open = self
            .open
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *open = OpenStatus {
            schema_version,
            health: DatabaseHealth::Healthy,
            quick_check_ok: true,
            migration_state: MigrationState::Current,
            migration_step: None,
            failure_code: FailureCode::None,
        };
        drop(open);
        self.push_event(OperationalEvent::Migration {
            occurred_at: diagnostic_timestamp(),
            step: MigrationStep::SecurePermissions,
            outcome: MigrationOutcome::Succeeded,
            count: 1,
        });
    }

    pub(crate) fn record_open_failure(&self, error: &Error) {
        let mut open = self
            .open
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let code = classify_error(error, open.migration_step);
        open.health = DatabaseHealth::ReadOnly;
        open.quick_check_ok = false;
        open.failure_code = code;
        open.migration_state = if code == FailureCode::NewerSchema {
            MigrationState::DowngradeRefused
        } else {
            MigrationState::Failed
        };
        let step = open.migration_step.unwrap_or(MigrationStep::OpenDatabase);
        drop(open);
        self.push_event(OperationalEvent::Migration {
            occurred_at: diagnostic_timestamp(),
            step,
            outcome: MigrationOutcome::Failed,
            count: 1,
        });
    }

    pub(crate) fn record_operation(
        &self,
        elapsed: Duration,
        result: &rusqlite::Result<serde_json::Value>,
    ) {
        let millis = elapsed.as_millis();
        let (counter, bucket) = if millis < 5 {
            (&self.query_latency.under_5_ms, QueryLatencyBucket::Under5Ms)
        } else if millis < 20 {
            (
                &self.query_latency.under_20_ms,
                QueryLatencyBucket::Under20Ms,
            )
        } else if millis < 100 {
            (
                &self.query_latency.under_100_ms,
                QueryLatencyBucket::Under100Ms,
            )
        } else if millis < 500 {
            (
                &self.query_latency.under_500_ms,
                QueryLatencyBucket::Under500Ms,
            )
        } else {
            (
                &self.query_latency.at_least_500_ms,
                QueryLatencyBucket::AtLeast500Ms,
            )
        };
        increment(counter);
        self.push_event(OperationalEvent::QueryLatency {
            occurred_at: diagnostic_timestamp(),
            bucket,
            count: 1,
        });
        if let Err(error) = result {
            self.record_runtime_failure(error);
        } else {
            let mut open = self
                .open
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if open.health == DatabaseHealth::Degraded
                && open.failure_code == FailureCode::DatabaseBusy
            {
                open.health = DatabaseHealth::Healthy;
                open.failure_code = FailureCode::None;
            }
        }
    }

    pub(crate) fn record_duplicate(&self) {
        increment(&self.duplicate_command_count);
        self.push_event(OperationalEvent::DuplicateCommand {
            occurred_at: diagnostic_timestamp(),
            count: 1,
        });
    }

    pub(crate) fn record_storage_full(&self) {
        self.record_runtime_failure(&sqlite_full("conversation storage is full"));
    }

    pub(crate) fn is_writable(&self) -> bool {
        self.open
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .health
            == DatabaseHealth::Healthy
    }

    pub(crate) fn ensure_write_capacity(&self) -> rusqlite::Result<()> {
        {
            let open = self
                .open
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if open.health == DatabaseHealth::ReadOnly {
                return Err(read_only(
                    "conversation storage recovery must succeed before durable writes resume",
                ));
            }
        }
        let now = Instant::now();
        {
            let capacity = self
                .capacity
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if capacity.sufficient
                && capacity.checked_at.is_some_and(|checked| {
                    now.saturating_duration_since(checked) < CAPACITY_CHECK_INTERVAL
                })
            {
                return Ok(());
            }
        }
        let minimum = self.minimum_free_bytes();
        let directory = self.path.parent().unwrap_or_else(|| Path::new("."));
        match fs2::available_space(directory) {
            Ok(available) if available < minimum => {
                let mut capacity = self
                    .capacity
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                capacity.checked_at = Some(now);
                capacity.sufficient = false;
                let mut open = self
                    .open
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                open.health = DatabaseHealth::ReadOnly;
                open.failure_code = FailureCode::LowStorage;
                increment(&self.storage_full_count);
                self.push_event(OperationalEvent::DatabaseFull {
                    occurred_at: diagnostic_timestamp(),
                    count: 1,
                });
                Err(sqlite_full(
                    "conversation storage is below the safe free-space threshold",
                ))
            }
            Ok(_) => {
                let mut capacity = self
                    .capacity
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                capacity.checked_at = Some(now);
                capacity.sufficient = true;
                Ok(())
            }
            Err(_) => {
                let mut open = self
                    .open
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                open.health = DatabaseHealth::Degraded;
                open.failure_code = FailureCode::IoError;
                Err(rusqlite::Error::InvalidQuery)
            }
        }
    }

    /// Re-enables writes only for capacity failures after both free-space and
    /// database-integrity checks succeed. Migration, schema, and corruption
    /// failures remain fail-closed and require operator recovery plus restart.
    pub(crate) fn recover_writable_storage(&self, quick_check_ok: bool) -> rusqlite::Result<bool> {
        let failure = self
            .open
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .failure_code;
        if !matches!(failure, FailureCode::LowStorage | FailureCode::DatabaseFull) {
            return Ok(false);
        }
        let minimum = self.minimum_free_bytes();
        let directory = self.path.parent().unwrap_or_else(|| Path::new("."));
        let available =
            fs2::available_space(directory).map_err(|_| rusqlite::Error::InvalidQuery)?;
        if available < minimum || !quick_check_ok {
            return Ok(false);
        }
        {
            let mut capacity = self
                .capacity
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            capacity.checked_at = Some(Instant::now());
            capacity.sufficient = true;
        }
        let mut open = self
            .open
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        open.health = DatabaseHealth::Healthy;
        open.quick_check_ok = true;
        open.failure_code = FailureCode::None;
        Ok(true)
    }

    pub(crate) fn snapshot(&self, counts: RepositoryCounts) -> WorkspaceDiagnostics {
        let open = self
            .open
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone();
        WorkspaceDiagnostics {
            diagnostics_version: 1,
            captured_at: chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
            repository_mode: self.mode,
            database: DatabaseDiagnostics {
                schema_version: open.schema_version,
                health: open.health,
                quick_check_ok: open.quick_check_ok,
                migration_state: open.migration_state,
                migration_step: open.migration_step,
                failure_code: open.failure_code,
                query_latency: QueryLatencyDiagnostics {
                    under_5_ms: load(&self.query_latency.under_5_ms),
                    under_20_ms: load(&self.query_latency.under_20_ms),
                    under_100_ms: load(&self.query_latency.under_100_ms),
                    under_500_ms: load(&self.query_latency.under_500_ms),
                    at_least_500_ms: load(&self.query_latency.at_least_500_ms),
                },
                busy_count: load(&self.busy_count),
                storage_full_count: load(&self.storage_full_count),
            },
            synchronization: SynchronizationDiagnostics {
                current_cursor: counts.current_cursor.to_string(),
                oldest_retained_cursor: counts.oldest_retained_cursor.to_string(),
                cursor_lag: counts.cursor_lag.map(clamp),
                retained_snapshot_count: clamp(counts.retained_snapshot_count),
                retained_snapshot_bytes: clamp(counts.retained_snapshot_bytes),
                snapshot_created_count: load(&self.snapshot_created_count),
                snapshot_rejected_count: load(&self.snapshot_rejected_count),
                duplicate_command_count: load(&self.duplicate_command_count),
            },
            outbox: OutboxDiagnostics {
                pending: clamp(counts.outbox_pending),
                leased: clamp(counts.outbox_leased),
                retry_scheduled: clamp(counts.outbox_retry_scheduled),
                dead_letter: clamp(counts.outbox_dead_letter),
            },
            client_projection: counts.client_projection.map(|projection| {
                ClientProjectionDiagnostics {
                    rebuild_required: projection.rebuild_required,
                    conversation_count: clamp(projection.conversation_count),
                    draft_count: clamp(projection.draft_count),
                    queued_command_count: clamp(projection.queued_command_count),
                }
            }),
            recent_events: self
                .recent_events
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .iter()
                .cloned()
                .collect(),
        }
    }

    fn record_runtime_failure(&self, error: &Error) {
        let code = classify_error(error, None);
        match code {
            FailureCode::DatabaseBusy => {
                increment(&self.busy_count);
                self.push_event(OperationalEvent::DatabaseBusy {
                    occurred_at: diagnostic_timestamp(),
                    count: 1,
                });
            }
            FailureCode::DatabaseFull => {
                increment(&self.storage_full_count);
                self.push_event(OperationalEvent::DatabaseFull {
                    occurred_at: diagnostic_timestamp(),
                    count: 1,
                });
                let mut capacity = self
                    .capacity
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                capacity.checked_at = Some(Instant::now());
                capacity.sufficient = false;
            }
            _ => {}
        }
        if code == FailureCode::DatabaseBusy {
            let mut open = self
                .open
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            open.health = DatabaseHealth::Degraded;
            open.failure_code = code;
        }
        if matches!(
            code,
            FailureCode::DatabaseCorrupt
                | FailureCode::DatabaseFull
                | FailureCode::MigrationFailed
                | FailureCode::NewerSchema
        ) {
            let mut open = self
                .open
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            open.health = DatabaseHealth::ReadOnly;
            open.failure_code = code;
            if code == FailureCode::DatabaseCorrupt {
                open.quick_check_ok = false;
            }
        }
    }

    fn minimum_free_bytes(&self) -> u64 {
        match self.minimum_free_bytes_override.load(Ordering::Relaxed) {
            0 => std::env::var("ASSISTANT_CONVERSATION_MIN_FREE_BYTES")
                .ok()
                .and_then(|value| value.parse::<u64>().ok())
                .unwrap_or(DEFAULT_MINIMUM_FREE_BYTES),
            override_bytes => override_bytes,
        }
    }

    fn push_event(&self, event: OperationalEvent) {
        let mut events = self
            .recent_events
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if events.len() == MAX_RECENT_OPERATIONAL_EVENTS {
            events.pop_front();
        }
        events.push_back(event);
    }
}

fn diagnostic_timestamp() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

fn classify_error(error: &Error, migration_step: Option<MigrationStep>) -> FailureCode {
    if error.to_string().contains("newer Assistant version") {
        return FailureCode::NewerSchema;
    }
    if matches!(
        migration_step,
        Some(MigrationStep::CreateBackup)
            | Some(MigrationStep::ApplyMigrations)
            | Some(MigrationStep::MigrateClientProjection)
            | Some(MigrationStep::MigrateLegacySessions)
    ) {
        return FailureCode::MigrationFailed;
    }
    if matches!(
        migration_step,
        Some(MigrationStep::VerifyPreMigration | MigrationStep::VerifyPostMigration)
    ) {
        return FailureCode::DatabaseCorrupt;
    }
    match error {
        Error::SqliteFailure(code, _) => match code.code {
            ErrorCode::DatabaseBusy | ErrorCode::DatabaseLocked => FailureCode::DatabaseBusy,
            ErrorCode::DatabaseCorrupt | ErrorCode::NotADatabase => FailureCode::DatabaseCorrupt,
            ErrorCode::DiskFull => FailureCode::DatabaseFull,
            ErrorCode::SystemIoFailure | ErrorCode::CannotOpen => FailureCode::IoError,
            _ => FailureCode::IoError,
        },
        _ => FailureCode::IoError,
    }
}

fn sqlite_full(message: &str) -> Error {
    Error::SqliteFailure(
        ffi::Error {
            code: ErrorCode::DiskFull,
            extended_code: ffi::SQLITE_FULL,
        },
        Some(message.to_string()),
    )
}

fn read_only(message: &str) -> Error {
    Error::SqliteFailure(
        ffi::Error {
            code: ErrorCode::ReadOnly,
            extended_code: ffi::SQLITE_READONLY,
        },
        Some(message.to_string()),
    )
}

fn increment(counter: &AtomicU64) {
    let _ = counter.fetch_update(Ordering::Relaxed, Ordering::Relaxed, |value| {
        Some(value.saturating_add(1).min(MAX_SAFE_INTEGER))
    });
}

fn load(counter: &AtomicU64) -> u64 {
    clamp(counter.load(Ordering::Relaxed))
}

fn clamp(value: u64) -> u64 {
    value.min(MAX_SAFE_INTEGER)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_open_failures_redacted_and_available_without_a_repository() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("conversations.sqlite3");
        let state = state_for(&path, RepositoryMode::Host);
        state.record_open_step(MigrationStep::ReadSchemaVersion, 99);
        state.record_open_failure(&rusqlite::Error::InvalidQuery);

        let value = serde_json::to_value(state.snapshot(RepositoryCounts::default())).unwrap();
        assert_eq!(
            value.pointer("/database/health"),
            Some(&serde_json::json!("read_only"))
        );
        assert!(value.get("path").is_none());
        let encoded = serde_json::to_string(&value).unwrap();
        assert!(!encoded.contains(path.to_string_lossy().as_ref()));
    }

    #[test]
    fn bounds_latency_and_duplicate_counters_without_content_fields() {
        let directory = tempfile::tempdir().unwrap();
        let state = state_for(
            &directory.path().join("client.sqlite3"),
            RepositoryMode::Client,
        );
        state.record_open_success(6);
        state.record_duplicate();
        state.record_operation(Duration::from_millis(20), &Ok(serde_json::json!({})));
        let value = serde_json::to_value(state.snapshot(RepositoryCounts::default())).unwrap();
        assert_eq!(
            value.pointer("/database/queryLatency/under100Ms"),
            Some(&serde_json::json!(1)),
        );
        assert_eq!(
            value.pointer("/synchronization/duplicateCommandCount"),
            Some(&serde_json::json!(1)),
        );
        assert!(value.get("payload").is_none());
    }

    #[test]
    fn bounds_recent_operational_events_to_fixed_enums_and_numeric_counts() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("bounded-events.sqlite3");
        let state = state_for(&path, RepositoryMode::Host);
        state.record_open_success(7);
        for _ in 0..(MAX_RECENT_OPERATIONAL_EVENTS + 32) {
            state.record_duplicate();
        }
        let value = serde_json::to_value(state.snapshot(RepositoryCounts::default())).unwrap();
        let events = value
            .get("recentEvents")
            .and_then(serde_json::Value::as_array)
            .unwrap();
        assert_eq!(events.len(), MAX_RECENT_OPERATIONAL_EVENTS);
        // The app rejects the whole report when an event uses other field names.
        assert!(events[0].get("occurredAt").is_some() && events[0].get("occurred_at").is_none());
        let encoded = serde_json::to_string(events).unwrap();
        assert!(!encoded.contains(path.to_string_lossy().as_ref()));
        assert!(!encoded.contains("prompt"));
        assert!(!encoded.contains("payload"));
        assert!(!encoded.contains("message"));
    }

    #[test]
    fn reports_fixed_failed_migration_and_integrity_steps_without_error_text() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("migration.sqlite3");
        let state = state_for(&path, RepositoryMode::Host);
        state.record_open_step(MigrationStep::ApplyMigrations, 5);
        state.record_open_failure(&rusqlite::Error::InvalidQuery);
        let migration = serde_json::to_value(state.snapshot(RepositoryCounts::default())).unwrap();
        assert_eq!(
            migration.pointer("/database/failureCode"),
            Some(&serde_json::json!("migration_failed")),
        );
        assert_eq!(
            migration.pointer("/database/migrationStep"),
            Some(&serde_json::json!("apply_migrations")),
        );
        let encoded = serde_json::to_string(&migration).unwrap();
        assert!(!encoded.contains(path.to_string_lossy().as_ref()));

        let integrity_path = directory.path().join("integrity.sqlite3");
        let integrity = state_for(&integrity_path, RepositoryMode::Client);
        integrity.record_open_step(MigrationStep::VerifyPreMigration, 7);
        integrity.record_open_failure(&rusqlite::Error::InvalidQuery);
        let value = serde_json::to_value(integrity.snapshot(RepositoryCounts::default())).unwrap();
        assert_eq!(
            value.pointer("/database/failureCode"),
            Some(&serde_json::json!("database_corrupt")),
        );
    }

    #[test]
    fn capacity_failure_stays_read_only_until_explicit_integrity_checked_recovery() {
        let directory = tempfile::tempdir().unwrap();
        let state = state_for(
            &directory.path().join("recovery.sqlite3"),
            RepositoryMode::Host,
        );
        state.record_open_success(6);
        let full = Err(sqlite_full("synthetic full"));
        state.record_operation(Duration::from_millis(1), &full);

        assert!(state.ensure_write_capacity().is_err());
        assert!(!state.recover_writable_storage(false).unwrap());
        assert!(state.ensure_write_capacity().is_err());
        assert!(state.recover_writable_storage(true).unwrap());
        assert!(state.ensure_write_capacity().is_ok());

        let value = serde_json::to_value(state.snapshot(RepositoryCounts::default())).unwrap();
        assert_eq!(
            value.pointer("/database/health"),
            Some(&serde_json::json!("healthy"))
        );
        assert_eq!(
            value.pointer("/database/failureCode"),
            Some(&serde_json::json!("none"))
        );
        assert_eq!(
            value.pointer("/database/storageFullCount"),
            Some(&serde_json::json!(1)),
        );
    }
}
