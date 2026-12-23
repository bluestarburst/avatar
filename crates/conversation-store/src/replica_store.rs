//! Authorization and durability boundary for replicated history.
//!
//! `replica_log` verifies one origin chain against a key its caller trusts.
//! This module is that caller. It owns:
//!
//! - the account roster. A device's key is learned first-hand over OpenRTC's
//!   admitted same-account channel, or from that device's own `roster_add`
//!   relayed by a device already trusted. There is no anchor or introducer.
//! - stream access. Every device on the roster reads and writes every stream;
//!   the roster and revocation are the only access control.
//! - revocation cuts, applied on ingest and on relay.
//! - the materialized projection, updated in the same transaction as the log.
//! - authoring: local signing, restore detection and self-enrollment.
//!
//! A device id is permanent. The log a device writes is named by its *writer*
//! id, carried in the signed `originDeviceId` field. A device's first writer id
//! is its device id. If its database is restored from a backup, or its log
//! forks, it retires that writer and continues as `<device id>~<suffix>`, signed
//! with the same device key. Nothing else about the device changes.
//!
//! Every mutating function commits its transaction before it returns, so a
//! caller may acknowledge exactly what it was told was applied.

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use p256::ecdsa::{signature::Signer, signature::Verifier, Signature, SigningKey, VerifyingKey};
use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::replica_log::{signing_bytes, Frontier, Log, LogError, ReplicaEntry};
use crate::replica_projection::{canonical_order, project_removing, settle_queued, SpineTurn};

pub(crate) const SCHEMA: &str = "
    CREATE TABLE IF NOT EXISTS replica_workspace (
      singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
      workspace_id TEXT NOT NULL,
      local_device_id TEXT NOT NULL,
      writer_id TEXT,
      authoring_blocked INTEGER NOT NULL DEFAULT 0 CHECK(authoring_blocked IN (0, 1)),
      hlc_wall_ms INTEGER NOT NULL DEFAULT 0,
      hlc_counter INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS replica_roster (
      workspace_id TEXT NOT NULL,
      device_id TEXT NOT NULL,
      public_key_json TEXT NOT NULL,
      display_name TEXT NOT NULL,
      name_clock TEXT NOT NULL DEFAULT '[0,0,\"\"]',
      platform TEXT,
      introduced_by TEXT,
      revoked INTEGER NOT NULL DEFAULT 0 CHECK(revoked IN (0, 1)),
      PRIMARY KEY(workspace_id, device_id)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS replica_revocation_cuts (
      workspace_id TEXT NOT NULL,
      device_id TEXT NOT NULL,
      stream_id TEXT NOT NULL,
      last_accepted_seq INTEGER NOT NULL CHECK(last_accepted_seq >= 0),
      PRIMARY KEY(workspace_id, device_id, stream_id)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS replica_turn_outbox (
      workspace_id TEXT NOT NULL,
      turn_id TEXT NOT NULL,
      executor_device_id TEXT NOT NULL,
      intent_json TEXT NOT NULL,
      PRIMARY KEY(workspace_id, turn_id)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS replica_projections (
      workspace_id TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      projection_digest TEXT NOT NULL,
      transcript_json TEXT NOT NULL,
      PRIMARY KEY(workspace_id, conversation_id)
    ) WITHOUT ROWID;
";

pub const ACCOUNT_STREAM: &str = "account";
const MAX_BATCH: usize = 250;

/// A device the local store trusts without a `roster_add`: the enrolled host on
/// a client, or the host itself at migration genesis.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RosterSeed {
    pub device_id: String,
    pub signing_public_key: Value,
    pub display_name: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Head {
    pub stream_id: String,
    pub origin_device_id: String,
    pub head_seq: String,
    pub head_digest: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IngestOutcome {
    pub outcome: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rejection: Option<&'static str>,
    pub head: Option<Head>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub authoring_blocked: bool,
}

impl IngestOutcome {
    fn rejected(code: &'static str, head: Option<Head>) -> Self {
        Self {
            outcome: "rejected",
            rejection: Some(code),
            head,
            authoring_blocked: false,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportPage {
    pub entries: Vec<Value>,
    pub complete: bool,
}

#[derive(Debug, PartialEq, Eq)]
pub enum StoreError {
    NotInitialized,
    Unauthorized,
    AuthoringBlocked,
    RestoredDatabase,
    Invalid(String),
    Sqlite(String),
}

impl std::fmt::Display for StoreError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::NotInitialized => f.write_str("replicated history is not initialized"),
            Self::Unauthorized => f.write_str("replication peer is not authorized"),
            Self::AuthoringBlocked => f.write_str(
                "this device's history was restored from a backup or copied, and other devices hold later entries it authored; it continues in a new log when history opens again",
            ),
            Self::RestoredDatabase => f.write_str(
                "this device's history database is behind its keychain high-water mark",
            ),
            Self::Invalid(message) => f.write_str(message),
            Self::Sqlite(message) => write!(f, "replicated history storage failed: {message}"),
        }
    }
}

impl From<rusqlite::Error> for StoreError {
    fn from(error: rusqlite::Error) -> Self {
        Self::Sqlite(error.to_string())
    }
}

type Result<T> = std::result::Result<T, StoreError>;

/// Not a valid character in a device id, so a writer id names its device.
const WRITER_SEPARATOR: char = '~';

/// The device that writes the log `origin`.
pub fn device_of(origin: &str) -> &str {
    origin.split_once(WRITER_SEPARATOR).map_or(origin, |(device, _)| device)
}

fn new_writer_id(device_id: &str) -> String {
    format!("{device_id}{WRITER_SEPARATOR}{}", &uuid::Uuid::new_v4().simple().to_string()[..12])
}

/// A profile's GPU memory cap: null (use the computer's limit) or 1–512 GB.
pub(crate) fn valid_max_vram_gb(value: &Value) -> bool {
    value.is_null() || value.as_f64().is_some_and(|gb| gb.is_finite() && (1.0..=512.0).contains(&gb))
}

/// A background profile's policy: its purpose is its template ID, and its owner
/// desktop is its only spawn device. Mirrors `backgroundPolicyProblem` in core.
pub fn valid_background_policy(template_id: &str, spawn_device_ids: &Value, policy: &Value) -> bool {
    let Some(object) = policy.as_object() else { return false };
    let whole = |key: &str, min: u64, max: u64| object.get(key).and_then(Value::as_u64).is_some_and(|n| (min..=max).contains(&n));
    let owner = object.get("ownerDeviceId").and_then(Value::as_str).filter(|id| !id.is_empty() && id.len() <= 128);
    object.len() == 5
        && matches!(object.get("purpose").and_then(Value::as_str), Some(purpose @ ("curiosity" | "personality")) if purpose == template_id)
        && object.get("enabled").is_some_and(Value::is_boolean)
        && owner.is_some_and(|owner| spawn_device_ids.as_array().is_some_and(|ids| ids.len() == 1 && ids[0].as_str() == Some(owner)))
        && whole("idleSeconds", 60, 3600)
        && whole("intervalMinutes", 30, 1440)
}

fn invalid(message: &str) -> StoreError {
    StoreError::Invalid(message.to_owned())
}

const ACCOUNT_WORKSPACE_DOMAIN: &str = "assistant.account-workspace/1\n";

/// Lowercase hex workspace id derived from the signed-in account, so every
/// device of the account is in the same workspace with nothing to join.
pub fn account_workspace_id(account_id: &str) -> String {
    let digest = format!("{:x}", Sha256::digest(format!("{ACCOUNT_WORKSPACE_DOMAIN}{account_id}").as_bytes()));
    format!("aw-{}", &digest[..32])
}

const REPLICA_TABLES: [&str; 14] = [
    "replica_workspace", "replica_roster", "replica_revocation_cuts", "replica_turn_outbox", "replica_projections",
    "replica_entries", "replica_streams", "replica_harness_lineage", "replica_profile_templates",
    "replica_profile_migration", "replica_profile_materialized", "replica_cloud_providers",
    "replica_model_configs", "replica_device_runtime_states",
];

pub(crate) fn ensure_device_runtime_states(conn: &mut Connection) -> rusqlite::Result<()> {
    if crate::table_exists(conn, "replica_device_runtime_states")? {
        return Ok(());
    }
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    if crate::table_exists(&tx, "replica_device_runtime_states")? {
        return Ok(());
    }
    tx.execute_batch(
        "CREATE TABLE replica_device_runtime_states (
            workspace_id TEXT NOT NULL, device_id TEXT NOT NULL,
            clock_json TEXT NOT NULL, event_json TEXT NOT NULL,
            PRIMARY KEY(workspace_id, device_id)
        ) WITHOUT ROWID;",
    )?;
    // Older builds relayed this kind without applying it. Backfill only entries
    // from accepted chain prefixes when adding the projection to an old store.
    if crate::table_exists(&tx, "replica_entries")? {
        let mut statement = tx.prepare(
            "SELECT e.workspace_id, e.origin_id, e.entry_json
               FROM replica_entries e JOIN replica_streams s USING(workspace_id, stream_id, origin_id)
              WHERE e.stream_id = 'profiles' AND e.origin_seq <= s.head_seq
                AND (s.equivocation_seq IS NULL OR e.origin_seq < s.equivocation_seq)
                AND json_extract(e.entry_json, '$.event.kind') = 'device_runtime_state'",
        )?;
        let rows = statement.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?)))?;
        for row in rows {
            let (workspace_id, origin, raw) = row?;
            let entry = serde_json::from_str(&raw).map_err(|_| crate::invalid("stored entry is malformed"))?;
            project_device_runtime_state(&tx, &workspace_id, device_of(&origin), &entry)?;
        }
    }
    tx.commit()?;
    Ok(())
}

/// Added in schema 23. Null means the device still writes its first log.
pub(crate) fn ensure_writer_id(conn: &Connection) -> rusqlite::Result<()> {
    if !crate::table_exists(conn, "replica_workspace")?
        || conn.prepare("SELECT 1 FROM pragma_table_info('replica_workspace') WHERE name = 'writer_id'")?.exists([])?
    {
        return Ok(());
    }
    conn.execute_batch("ALTER TABLE replica_workspace ADD COLUMN writer_id TEXT")
}

pub(crate) fn ensure_cloud_providers(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS replica_cloud_providers (
            workspace_id TEXT NOT NULL, provider_id TEXT NOT NULL,
            clock_json TEXT NOT NULL, event_json TEXT NOT NULL,
            PRIMARY KEY(workspace_id, provider_id)
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS replica_model_configs (
            workspace_id TEXT NOT NULL, config_id TEXT NOT NULL,
            clock_json TEXT NOT NULL, event_json TEXT NOT NULL,
            PRIMARY KEY(workspace_id, config_id)
        ) WITHOUT ROWID;",
    )
}

pub fn verifying_key_from_jwk(jwk: &Value) -> Result<VerifyingKey> {
    let jwk = match jwk {
        Value::String(encoded) => {
            serde_json::from_str(encoded).map_err(|_| invalid("signing key is malformed"))?
        }
        other => other.clone(),
    };
    if jwk["kty"] != "EC" || jwk["crv"] != "P-256" {
        return Err(invalid("signing key must be P-256"));
    }
    let coordinate = |name: &str| -> Result<Vec<u8>> {
        let bytes = URL_SAFE_NO_PAD
            .decode(jwk[name].as_str().unwrap_or_default())
            .map_err(|_| invalid("signing key is malformed"))?;
        if bytes.len() != 32 {
            return Err(invalid("signing key is malformed"));
        }
        Ok(bytes)
    };
    let mut sec1 = vec![4u8];
    sec1.extend(coordinate("x")?);
    sec1.extend(coordinate("y")?);
    VerifyingKey::from_sec1_bytes(&sec1).map_err(|_| invalid("signing key is malformed"))
}

pub fn signing_key_from_jwk(jwk: &Value) -> Result<SigningKey> {
    let d = URL_SAFE_NO_PAD
        .decode(jwk["d"].as_str().unwrap_or_default())
        .map_err(|_| invalid("private signing key is malformed"))?;
    SigningKey::from_slice(&d).map_err(|_| invalid("private signing key is malformed"))
}

pub fn public_jwk(key: &SigningKey) -> Value {
    let point = key.verifying_key().to_encoded_point(false);
    json!({
        "kty": "EC", "crv": "P-256",
        "x": URL_SAFE_NO_PAD.encode(point.x().expect("uncompressed point")),
        "y": URL_SAFE_NO_PAD.encode(point.y().expect("uncompressed point")),
    })
}

struct Workspace {
    id: String,
    local_device_id: String,
    /// The log this device writes now.
    writer_id: String,
    blocked: bool,
}

fn workspace(conn: &Connection) -> Result<Workspace> {
    conn.query_row(
        "SELECT workspace_id, local_device_id, authoring_blocked, COALESCE(writer_id, local_device_id) FROM replica_workspace WHERE singleton = 1",
        [],
        |row| {
            Ok(Workspace {
                id: row.get(0)?,
                local_device_id: row.get(1)?,
                blocked: row.get::<_, i64>(2)? == 1,
                writer_id: row.get(3)?,
            })
        },
    )
    .optional()?
    .ok_or(StoreError::NotInitialized)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub account_workspace_id: String,
    pub local_device_id: String,
    pub writer_id: String,
    pub authoring_blocked: bool,
}

pub fn status(conn: &Connection) -> Result<Option<Status>> {
    match workspace(conn) {
        Ok(ws) => Ok(Some(Status {
            account_workspace_id: ws.id,
            local_device_id: ws.local_device_id,
            writer_id: ws.writer_id,
            authoring_blocked: ws.blocked,
        })),
        Err(StoreError::NotInitialized) => Ok(None),
        Err(error) => Err(error),
    }
}

/// A key exchanged first-hand over OpenRTC's admitted same-account channel, or
/// carried by the device's own entry. The first key for a device id is kept.
fn trust_key(conn: &Connection, ws: &str, seed: &RosterSeed, platform: Option<&str>, introduced_by: &str) -> Result<()> {
    verifying_key_from_jwk(&seed.signing_public_key)?;
    conn.execute(
        "INSERT INTO replica_roster(workspace_id, device_id, public_key_json, display_name, platform, introduced_by, revoked)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6,
           EXISTS(SELECT 1 FROM replica_revocation_cuts WHERE workspace_id = ?1 AND device_id = ?2 AND stream_id = ''))
         ON CONFLICT(workspace_id, device_id) DO NOTHING",
        params![ws, seed.device_id, canonical_key(&seed.signing_public_key)?, seed.display_name, platform, introduced_by],
    )?;
    Ok(())
}

/// Self-enrollment: [`join`], then [`enroll_self`]. Idempotent.
#[cfg(test)]
pub fn initialize(
    conn: &mut Connection,
    key: &SigningKey,
    device_id: &str,
    account_id: &str,
    display_name: &str,
    trusted: &[RosterSeed],
    now_ms: u64,
) -> Result<RosterReport> {
    join(conn, key, device_id, account_id, display_name, trusted)?;
    enroll_self(conn, key, display_name, now_ms)
}

/// Join the account's workspace and trust the keys held first-hand. History
/// that belongs to another account or device identity is dropped. Writes no
/// entry, so the caller can check for a restored database first.
fn join(
    conn: &mut Connection,
    key: &SigningKey,
    device_id: &str,
    account_id: &str,
    display_name: &str,
    trusted: &[RosterSeed],
) -> Result<()> {
    if account_id.is_empty() {
        return Err(invalid("an account is required"));
    }
    let mut workspace_id = account_workspace_id(account_id);
    let local = RosterSeed {
        device_id: device_id.into(),
        signing_public_key: public_jwk(key),
        display_name: display_name.into(),
    };
    let local_key = canonical_key(&local.signing_public_key)?;
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    if let Some(existing) = status(&tx)? {
        let same_key = roster_row(&tx, &existing.account_workspace_id, device_id)?
            .is_some_and(|row| row.key == local_key);
        if account_id.starts_with("local:") && existing.local_device_id == device_id && same_key {
            // Preserve the device's existing signed-in workspace when opening
            // in local fallback mode (e.g. offline startup) instead of wiping
            // replicated history, profiles, and model configs.
            workspace_id = existing.account_workspace_id;
        } else if existing.account_workspace_id != workspace_id || existing.local_device_id != device_id || !same_key {
            for table in REPLICA_TABLES {
                tx.execute(&format!("DELETE FROM {table}"), [])?;
            }
        }
    }
    tx.execute(
        "INSERT OR IGNORE INTO replica_workspace(singleton, workspace_id, local_device_id) VALUES (1, ?1, ?2)",
        params![workspace_id, device_id],
    )?;
    trust_key(&tx, &workspace_id, &local, Some(std::env::consts::OS), device_id)?;
    for seed in trusted {
        trust_key(&tx, &workspace_id, seed, None, "paired")?;
    }
    tx.commit()?;
    Ok(())
}

/// Write this device's own `roster_add` once, apply its pairings to the roster
/// and refresh transcripts that can still change.
fn enroll_self(conn: &mut Connection, key: &SigningKey, display_name: &str, now_ms: u64) -> Result<RosterReport> {
    let ws = workspace(conn)?;
    let workspace_id = ws.id.clone();
    let mut tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    // A build that did not know `roster_restore` stored it without applying it.
    let restored = {
        let mut statement = tx.prepare(
            "SELECT DISTINCT json_extract(entry_json, '$.event.deviceId') FROM replica_entries
             WHERE workspace_id = ?1 AND stream_id = ?2 AND json_extract(entry_json, '$.event.kind') = 'roster_restore'",
        )?;
        let rows = statement.query_map(params![workspace_id, ACCOUNT_STREAM], |row| row.get::<_, Option<String>>(0))?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };
    for device in restored.into_iter().flatten() {
        project_restored_access(&tx, &workspace_id, &device)?;
    }
    let mut roster_devices = 0;
    if !ws.blocked {
        let mut writer = HostWriter::new(key, &workspace_id, &ws.writer_id);
        roster_devices = sync_roster_in(&tx, &mut writer, display_name, now_ms)?;
        writer.flush(&mut tx)?;
    }
    // Rebuild partial transcripts from the signed log so they show the
    // available turns immediately, including on an offline restart. A transcript
    // that still holds a part being written is rebuilt too: the projection settles
    // the parts of replies that can no longer change, which heals one stored
    // before it did.
    let incomplete = {
        let mut statement = tx.prepare(
            "SELECT conversation_id FROM replica_projections WHERE workspace_id = ?1
             AND (json_extract(transcript_json, '$.completeness') = 'incomplete'
                  OR instr(transcript_json, '\"status\":\"streaming\"') > 0
                  OR instr(transcript_json, '\"status\":\"pending\"') > 0)",
        )?;
        let rows = statement.query_map(params![workspace_id], |row| row.get::<_, String>(0))?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };
    for conversation in incomplete {
        rebuild_projection(&tx, &workspace_id, &conversation)?;
    }
    tx.commit()?;
    Ok(RosterReport { account_workspace_id: workspace_id, roster_devices })
}

/// Whether this database lacks entries this device is known to have signed.
/// A retired thread was purged on purpose, so its old mark is not a restore;
/// every check that compares heads with the keychain marks goes through here.
fn behind_authored_marks(heads: &BTreeMap<String, i64>, marks: &BTreeMap<String, i64>) -> bool {
    marks.iter().any(|(stream, mark)| {
        !crate::profile_lifecycle::is_retired_stream(stream) && heads.get(stream).copied().unwrap_or(0) < *mark
    })
}

/// Continue under a new writer id after this device's log was restored from a
/// backup or forked. The device id, signing key, pairings and settings stay.
///
/// The new log starts at sequence one. Everything already stored stays in place
/// and keeps relaying; `writer_retired` tells other devices to ignore the old
/// log past a fork, and local user turns behind the fork are written again.
/// `retire_marks` runs before the commit: it records the new writer next to the
/// signing key, so an older copy of this database is recognized from then on.
fn renew_writer(
    conn: &mut Connection,
    key: &SigningKey,
    display_name: &str,
    now_ms: u64,
    retire_marks: impl FnOnce(&str, &str) -> Result<()>,
) -> Result<usize> {
    let mut tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let Workspace { id, local_device_id: device_id, writer_id: previous, blocked } = workspace(&tx)?;
    let workspace_id = id.as_str();
    let own = roster_row(&tx, workspace_id, &device_id)?.ok_or(StoreError::Unauthorized)?;
    if !blocked || own.revoked || own.key != canonical_key(&public_jwk(key))? {
        return Err(StoreError::Unauthorized);
    }
    let fork_cuts: Vec<ForkCut> = {
        let mut statement = tx.prepare(&format!(
            "SELECT origin_id, stream_id, equivocation_seq FROM replica_streams AS stream
             WHERE workspace_id = ?1 AND {} ORDER BY origin_id, stream_id",
            open_fork_of("?2"),
        ))?;
        let rows = statement.query_map(params![workspace_id, device_id], |row| {
            Ok(ForkCut { origin: row.get(0)?, stream: row.get(1)?, seq: (row.get::<_, i64>(2)? - 1).max(0) })
        })?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };
    // Nothing typed here is lost with the dropped side of a fork.
    let unsent = collect_unsent_local_turns(&tx, workspace_id, &fork_cuts)?;

    let writer_id = new_writer_id(&device_id);
    tx.execute(
        "UPDATE replica_workspace SET writer_id = ?1, authoring_blocked = 0 WHERE singleton = 1",
        params![writer_id],
    )?;
    let mut writer = HostWriter::new(key, workspace_id, &writer_id);
    sync_roster_in(&tx, &mut writer, display_name, now_ms)?;
    let cuts: Vec<Value> = fork_cuts
        .iter()
        .map(|cut| {
            let mut value = json!({"streamId": cut.stream, "lastAcceptedSeq": cut.seq.to_string()});
            if cut.origin != previous {
                value["originDeviceId"] = json!(cut.origin);
            }
            value
        })
        .collect();
    writer.push(&tx, ACCOUNT_STREAM, json!({"kind": "writer_retired", "writerId": previous, "cuts": cuts}), now_ms)?;
    writer.flush(&mut tx)?;

    let mut writer = HostWriter::new(key, workspace_id, &writer_id);
    let mut wall = now_ms;
    let mut next_parents: BTreeMap<String, Vec<String>> = BTreeMap::new();
    let mut reauthored = 0;
    for mut turn in unsent {
        let conversation = turn["conversationId"].as_str().unwrap_or_default().to_owned();
        let heads = match next_parents.get(&conversation) {
            Some(previous) => previous.clone(),
            None => spine_heads(&tx, &conversation)?,
        };
        let node_id = turn["nodeId"].as_str().unwrap_or_default().to_owned();
        let taken = has_spine_nodes(&tx, &conversation, std::slice::from_ref(&node_id))?;
        let node_id = if taken { uuid::Uuid::new_v4().to_string() } else { node_id };
        if taken || turn["runId"].as_str().is_none_or(str::is_empty) {
            turn["runId"] = json!(uuid::Uuid::new_v4().to_string());
        }
        wall = wall.saturating_add(1);
        turn["nodeId"] = json!(node_id);
        turn["parents"] = json!(heads);
        turn["authorDeviceId"] = json!(device_id);
        turn["authoredHlc"] = json!({"wallMs": wall, "counter": 0, "deviceId": device_id});
        turn["admission"] = json!("offline");
        if let Some(object) = turn.as_object_mut() {
            object.remove("authorSignature");
        }
        writer.push(&tx, &format!("thread:{conversation}"), turn, wall)?;
        next_parents.insert(conversation, vec![node_id]);
        reauthored += 1;
    }
    writer.flush(&mut tx)?;
    retire_marks(workspace_id, &writer_id)?;
    tx.commit()?;
    Ok(reauthored)
}

/// The last entry both branches of a forked log agree on.
struct ForkCut {
    origin: String,
    stream: String,
    seq: i64,
}

/// User turns in this device's dropped fork branches that no accepted log holds.
fn collect_unsent_local_turns(tx: &Transaction<'_>, ws: &str, fork_cuts: &[ForkCut]) -> Result<Vec<Value>> {
    let mut seen = BTreeSet::new();
    let mut turns: Vec<((u64, u16, String), Value)> = Vec::new();
    for ForkCut { origin, stream, seq: cut } in fork_cuts {
        let Some(conversation) = stream.strip_prefix("thread:") else {
            continue;
        };
        let agreed: BTreeSet<String> = tx
            .prepare(
                "SELECT DISTINCT json_extract(entry_json, '$.event.nodeId')
                 FROM replica_entries
                 WHERE workspace_id = ?1 AND stream_id = ?2
                   AND json_extract(entry_json, '$.event.kind') = 'turn'
                   AND (origin_id != ?3 OR origin_seq <= ?4)",
            )?
            .query_map(params![ws, stream, origin, cut], |row| row.get::<_, Option<String>>(0))?
            .filter_map(|row| row.ok().flatten())
            .collect();
        let dropped = tx
            .prepare(
                "SELECT entry_json FROM replica_entries
                 WHERE workspace_id = ?1 AND stream_id = ?2 AND origin_id = ?3 AND origin_seq > ?4
                 ORDER BY origin_seq, digest",
            )?
            .query_map(params![ws, stream, origin, cut], |row| row.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        for encoded in dropped {
            let entry: Value = serde_json::from_str(&encoded).map_err(|_| invalid("stored entry is malformed"))?;
            let event = &entry["event"];
            let node = event["nodeId"].as_str().unwrap_or_default().to_owned();
            if event["kind"] == "turn" && event["role"] == "user" && !node.is_empty()
                && event["conversationId"].as_str() == Some(conversation)
                && event["text"].as_str().is_some_and(|text| !text.trim().is_empty())
                && !agreed.contains(&node) && seen.insert(node)
            {
                turns.push((clock_of(&entry), event.clone()));
            }
        }
    }
    turns.sort_by(|left, right| left.0.cmp(&right.0));
    Ok(turns.into_iter().map(|(_, turn)| turn).collect())
}

fn canonical_key(jwk: &Value) -> Result<String> {
    let jwk = match jwk {
        Value::String(encoded) => {
            serde_json::from_str(encoded).map_err(|_| invalid("signing key is malformed"))?
        }
        other => other.clone(),
    };
    Ok(json!({"kty": "EC", "crv": "P-256", "x": jwk["x"], "y": jwk["y"]}).to_string())
}

/* ------------------------------------------------------------------ */
/* Roster and access                                                   */
/* ------------------------------------------------------------------ */

struct RosterRow {
    key: String,
    revoked: bool,
}

fn roster_row(conn: &Connection, ws: &str, device: &str) -> Result<Option<RosterRow>> {
    Ok(conn
        .query_row(
            "SELECT public_key_json, revoked FROM replica_roster WHERE workspace_id = ?1 AND device_id = ?2",
            params![ws, device],
            |row| {
                Ok(RosterRow {
                    key: row.get(0)?,
                    revoked: row.get::<_, i64>(1)? == 1,
                })
            },
        )
        .optional()?)
}

fn active_roster_member(conn: &Connection, ws: &str, device: &str) -> Result<bool> {
    Ok(roster_row(conn, ws, device)?.is_some_and(|row| !row.revoked))
}

/// The highest seq of `origin` on `stream` that may be accepted or relayed.
/// A cut named for this log always holds. A revoked device's other logs end at
/// its default cut.
fn revocation_cut(conn: &Connection, ws: &str, origin: &str, stream: &str) -> Result<Option<i64>> {
    let cut = |id: &str, stream: &str| {
        conn.query_row(
            "SELECT last_accepted_seq FROM replica_revocation_cuts
             WHERE workspace_id = ?1 AND device_id = ?2 AND stream_id = ?3",
            params![ws, id, stream],
            |row| row.get::<_, i64>(0),
        )
        .optional()
    };
    if let Some(explicit) = cut(origin, stream)? {
        return Ok(Some(explicit));
    }
    let device = device_of(origin);
    if roster_row(conn, ws, device)?.is_some_and(|row| row.revoked) {
        return Ok(Some(cut(device, "")?.unwrap_or(0)));
    }
    Ok(None)
}

/// Enrolled means everything. A current roster device
/// reads every stream.
/// The order of a profile-template register: (class, wall, counter, device).
/// A migration import is class 0, the lowest, so any put or tombstone beats it
/// whatever its clock, in any delivery order. Put and
/// tombstone are class 1 and order among themselves by HLC.
type ProfileClock = (u8, u64, u16, String);

/// Received entries do not yet advance this device's clock, so a template edit
/// is stamped after the version it replaces, never more than 60 s ahead of the
/// local clock.
fn superseding_wall_ms(conn: &Connection, ws: &str, event: &Value, now_ms: u64) -> Result<u64> {
    let Some(id) = event["template"]["templateId"].as_str().or(event["templateId"].as_str()) else {
        return Ok(now_ms);
    };
    let stored: Option<String> = conn
        .query_row(
            "SELECT clock_json FROM replica_profile_templates WHERE workspace_id = ?1 AND template_id = ?2",
            params![ws, id],
            |row| row.get(0),
        )
        .optional()?;
    Ok(stored
        .and_then(|clock| serde_json::from_str::<ProfileClock>(&clock).ok())
        .map_or(now_ms, |(_, wall, _, _)| now_ms.max((wall + 1).min(now_ms + 60_000))))
}

/// A retired profile's threads are neither read nor written by anyone again.
fn may_read(conn: &Connection, ws: &str, stream: &str, device: &str) -> Result<bool> {
    Ok(!crate::profile_lifecycle::is_retired_stream(stream) && active_roster_member(conn, ws, device)?)
}

/// An origin may author into any stream once it holds a roster key. Entries
/// past a revocation cut are dropped by [`stored_entries`], so every device
/// converges on the same accepted set.
fn may_write(conn: &Connection, ws: &str, stream: &str, origin: &str) -> Result<bool> {
    Ok(!crate::profile_lifecycle::is_retired_stream(stream) && roster_row(conn, ws, device_of(origin))?.is_some())
}

/* ------------------------------------------------------------------ */
/* Frontier and export                                                 */
/* ------------------------------------------------------------------ */

fn digest_at(conn: &Connection, ws: &str, stream: &str, origin: &str, seq: i64) -> Result<Option<String>> {
    Ok(conn
        .query_row(
            "SELECT digest FROM replica_entries
             WHERE workspace_id = ?1 AND stream_id = ?2 AND origin_id = ?3 AND origin_seq = ?4
             ORDER BY digest LIMIT 1",
            params![ws, stream, origin, seq],
            |row| row.get(0),
        )
        .optional()?)
}

/// Heads this store may relay to `peer`, with revoked origins capped at their
/// cut. The account stream comes first, so a receiver learns origin keys
/// before the entries that depend on them.
pub fn frontier(conn: &Connection, peer: &str) -> Result<Vec<Head>> {
    let ws = workspace(conn)?;
    if !active_roster_member(conn, &ws.id, peer)? {
        return Err(StoreError::Unauthorized);
    }
    let mut statement = conn.prepare(
        "SELECT stream_id, origin_id, head_seq FROM replica_streams WHERE workspace_id = ?1 AND head_seq > 0",
    )?;
    let rows = statement
        .query_map(params![ws.id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, i64>(2)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut heads = Vec::new();
    for (stream, origin, head_seq) in rows {
        // Never advertise a log that export would refuse.
        if !may_read(conn, &ws.id, &stream, peer)? || !may_write(conn, &ws.id, &stream, &origin)? {
            continue;
        }
        let seq = match revocation_cut(conn, &ws.id, &origin, &stream)? {
            Some(cut) => head_seq.min(cut),
            None => head_seq,
        };
        if seq == 0 {
            continue;
        }
        let Some(digest) = digest_at(conn, &ws.id, &stream, &origin, seq)? else {
            continue;
        };
        let rank = stream != ACCOUNT_STREAM;
        heads.push((
            rank,
            stream.clone(),
            origin.clone(),
            Head {
                stream_id: stream,
                origin_device_id: origin,
                head_seq: seq.to_string(),
                head_digest: digest,
            },
        ));
    }
    heads.sort_by(|left, right| {
        (left.0, &left.1, &left.2).cmp(&(right.0, &right.1, &right.2))
    });
    Ok(heads.into_iter().map(|(_, _, _, head)| head).collect())
}

/// Whether this device's own log holds an entry at `(stream, seq)` with `digest`.
pub fn has_own_entry(conn: &Connection, stream: &str, seq: i64, digest: &str) -> Result<bool> {
    let ws = workspace(conn)?;
    Ok(conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM replica_entries
         WHERE workspace_id = ?1 AND stream_id = ?2 AND origin_id = ?3
           AND origin_seq = ?4 AND digest = ?5)",
        params![ws.id, stream, ws.writer_id, seq, digest],
        |row| row.get(0),
    )?)
}

/// Forked logs of the unrevoked `device` that it has not retired yet, so a peer
/// holding the signed evidence can inform it during normal sync.
pub fn forked_origin_streams(conn: &Connection, device: &str) -> Result<Vec<Head>> {
    let ws = workspace(conn)?;
    if !active_roster_member(conn, &ws.id, device)? {
        return Ok(Vec::new());
    }
    let mut statement = conn.prepare(&format!(
        "SELECT stream_id, origin_id, equivocation_seq FROM replica_streams AS stream
         WHERE workspace_id = ?1 AND {} ORDER BY stream_id, origin_id",
        open_fork_of("?2"),
    ))?;
    let rows = statement
        .query_map(params![ws.id, device], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, i64>(2)?))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut heads = Vec::new();
    for (stream, origin, eq_seq) in rows {
        let mut digest_stmt = conn.prepare(
            "SELECT digest FROM replica_entries
             WHERE workspace_id = ?1 AND stream_id = ?2 AND origin_id = ?3 AND origin_seq = ?4
             ORDER BY digest",
        )?;
        let digests = digest_stmt
            .query_map(params![ws.id, stream, origin, eq_seq], |row| row.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        if digests.len() < 2 {
            continue;
        }
        let mut hasher = Sha256::new();
        hasher.update(b"equivocation:");
        for d in &digests {
            hasher.update(d.as_bytes());
            hasher.update(b":");
        }
        let fork_digest = format!("{:x}", hasher.finalize());
        heads.push(Head {
            stream_id: stream,
            origin_device_id: origin,
            head_seq: eq_seq.to_string(),
            head_digest: fork_digest,
        });
    }
    Ok(heads)
}

/// SQL condition on `replica_streams AS stream`: a log of `device` that forked
/// and has no cut, so its device still has to retire it.
fn open_fork_of(device: &str) -> String {
    format!(
        "(stream.origin_id = {device} OR substr(stream.origin_id, 1, length({device}) + 1) = {device} || '{WRITER_SEPARATOR}')
         AND stream.equivocation_seq IS NOT NULL
         AND NOT EXISTS(SELECT 1 FROM replica_revocation_cuts AS cut WHERE cut.workspace_id = stream.workspace_id
           AND cut.device_id = stream.origin_id AND cut.stream_id = stream.stream_id)"
    )
}

fn has_open_fork(conn: &Connection, ws: &str, device: &str) -> Result<bool> {
    Ok(conn.query_row(
        &format!("SELECT EXISTS(SELECT 1 FROM replica_streams AS stream WHERE workspace_id = ?1 AND {})", open_fork_of("?2")),
        params![ws, device],
        |row| row.get(0),
    )?)
}

pub fn export(
    conn: &Connection,
    peer: &str,
    stream: &str,
    origin: &str,
    from_seq: i64,
    max_entries: usize,
    max_bytes: usize,
) -> Result<ExportPage> {
    let ws = workspace(conn)?;
    if from_seq < 1 {
        return Err(invalid("replication range must start at 1 or later"));
    }
    if !may_read(conn, &ws.id, stream, peer)? || !may_write(conn, &ws.id, stream, origin)? {
        return Err(StoreError::Unauthorized);
    }
    let log = Log {
        workspace_id: &ws.id,
        stream_id: stream,
        origin_id: origin,
    };
    let local = log.frontier(conn)?;
    // When a peer asks for its own forked log while still unrevoked, serve the
    // agreeing prefix plus both conflicting signed entries at `equivocation_seq`
    // so it can verify its own equivocation and recover automatically.
    if peer == device_of(origin) && active_roster_member(conn, &ws.id, peer)? {
        if let Some(eq_seq) = local.equivocation_seq {
            if from_seq <= eq_seq {
                let mut stmt = conn.prepare(
                    "SELECT origin_seq, entry_json FROM replica_entries
                     WHERE workspace_id = ?1 AND stream_id = ?2 AND origin_id = ?3
                       AND origin_seq >= ?4 AND origin_seq <= ?5
                     ORDER BY origin_seq, digest",
                )?;
                let rows = stmt
                    .query_map(params![ws.id, stream, origin, from_seq, eq_seq], |row| {
                        Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))
                    })?
                    .collect::<rusqlite::Result<Vec<_>>>()?;
                let cap = max_entries.min(MAX_BATCH);
                let budget = max_bytes.min(262_144);
                let mut entries = Vec::new();
                let mut bytes = 2usize;
                let mut consumed = 0usize;
                for (_, raw) in &rows {
                    if entries.len() >= cap {
                        break;
                    }
                    let value: Value = serde_json::from_str(raw).map_err(|_| invalid("stored entry is malformed"))?;
                    let needed = raw.len() + usize::from(!entries.is_empty());
                    if bytes + needed > budget && !entries.is_empty() {
                        break;
                    }
                    bytes += needed;
                    entries.push(value);
                    consumed += 1;
                }
                return Ok(ExportPage {
                    entries,
                    complete: consumed == rows.len(),
                });
            }
        }
    }
    let limit = match revocation_cut(conn, &ws.id, origin, stream)? {
        Some(cut) => local.head_seq.min(cut),
        None => local.head_seq,
    };
    if from_seq - 1 >= limit {
        return Ok(ExportPage {
            entries: Vec::new(),
            complete: true,
        });
    }
    let peer_frontier = Frontier {
        head_seq: from_seq - 1,
        head_digest: if from_seq == 1 {
            None
        } else {
            digest_at(conn, &ws.id, stream, origin, from_seq - 1)?
        },
        equivocation_seq: None,
    };
    let (page, _) = log
        .export_missing(conn, &peer_frontier, max_entries, max_bytes)
        .map_err(log_error)?;
    let mut entries = Vec::new();
    for entry in page {
        let value = serde_json::to_value(&entry).map_err(|_| invalid("stored entry is malformed"))?;
        if entry_seq(&value)? > limit {
            break;
        }
        entries.push(value);
    }
    let complete = from_seq - 1 + entries.len() as i64 >= limit;
    Ok(ExportPage { entries, complete })
}

fn log_error(error: LogError) -> StoreError {
    match error {
        LogError::Sqlite(error) => error.into(),
        LogError::PageTooSmall => invalid("replication page limit is too small"),
        LogError::ChainMismatch => invalid("replication range does not match the local chain"),
        LogError::Schema | LogError::BadSignature => invalid("stored replica entry is invalid"),
    }
}

fn entry_seq(value: &Value) -> Result<i64> {
    value["originSeq"]
        .as_str()
        .and_then(|seq| seq.parse().ok())
        .ok_or_else(|| invalid("replica entry sequence is malformed"))
}

/* ------------------------------------------------------------------ */
/* Ingest                                                              */
/* ------------------------------------------------------------------ */

fn head_for(conn: &Connection, ws: &str, stream: &str, origin: &str) -> Result<Option<Head>> {
    let frontier = Log {
        workspace_id: ws,
        stream_id: stream,
        origin_id: origin,
    }
    .frontier(conn)?;
    Ok(frontier.head_digest.map(|digest| Head {
        stream_id: stream.into(),
        origin_device_id: origin.into(),
        head_seq: frontier.head_seq.to_string(),
        head_digest: digest,
    }))
}

/// Ingest one origin's page received from `peer`.
///
/// Rejections, in order: `peer` is not a current roster device or may not
/// read the stream (`not_member`); the origin has no roster key
/// (`unknown_origin`); every entry is past the origin's revocation cut
/// (`revoked_cut`); the signature or chain fails (`bad_signature`,
/// `chain_mismatch`, `schema`); after applying the page's own roster and
/// membership events the origin may not write the stream (`not_member`, the
/// whole page is rolled back). Accepted entries, roster/membership changes and
/// the materialized projection commit in one transaction before returning.
pub fn ingest(conn: &mut Connection, peer: &str, entries: &[Value]) -> Result<IngestOutcome> {
    let ws = workspace(conn)?;
    let Some(first) = entries.first() else {
        return Ok(IngestOutcome {
            outcome: "applied",
            rejection: None,
            head: None,
            authoring_blocked: false,
        });
    };
    let stream = first["streamId"].as_str().unwrap_or_default().to_owned();
    let origin = first["originDeviceId"].as_str().unwrap_or_default().to_owned();
    // A retired profile's thread is dropped unread: storing it would revive it,
    // and this device's own old entries would read as a restored backup.
    // Older peers know no rejection code for this, so nothing stored is "applied".
    if crate::profile_lifecycle::is_retired_stream(&stream) {
        return Ok(IngestOutcome { outcome: "applied", rejection: None, head: None, authoring_blocked: false });
    }
    if entries.len() > MAX_BATCH
        || stream.is_empty()
        || origin.is_empty()
        || entries.iter().any(|entry| {
            entry["streamId"].as_str() != Some(&stream)
                || entry["originDeviceId"].as_str() != Some(&origin)
        })
    {
        return Ok(IngestOutcome::rejected("schema", None));
    }
    let current = head_for(conn, &ws.id, &stream, &origin)?;
    // 1. The delivering peer is a current roster device.
    if !active_roster_member(conn, &ws.id, peer)? {
        return Ok(IngestOutcome::rejected("not_member", current));
    }
    // 2. The origin key comes from the roster, or from the origin's own first
    // `roster_add` relayed by a device this one already trusts.
    let origin_key = match roster_row(conn, &ws.id, device_of(&origin))? {
        Some(row) => Value::String(row.key),
        None => match self_enrollment_key(&stream, &origin, first) {
            Some(key) => key,
            None => return Ok(IngestOutcome::rejected("unknown_origin", current)),
        },
    };
    let key = verifying_key_from_jwk(&origin_key)?;
    // 3. Revocation cut.
    let cut = revocation_cut(conn, &ws.id, &origin, &stream)?;
    let mut parsed = Vec::with_capacity(entries.len());
    for entry in entries {
        let seq = match entry_seq(entry) {
            Ok(seq) => seq,
            Err(_) => return Ok(IngestOutcome::rejected("schema", current)),
        };
        if cut.is_some_and(|cut| seq > cut) {
            continue;
        }
        match serde_json::from_value::<ReplicaEntry>(entry.clone()) {
            Ok(parsed_entry) => parsed.push(parsed_entry),
            Err(_) => return Ok(IngestOutcome::rejected("schema", current)),
        }
    }
    if parsed.is_empty() {
        return Ok(IngestOutcome::rejected("revoked_cut", current));
    }
    let mut tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    match ingest_in(&mut tx, &ws.id, peer, &stream, &origin, &key, &parsed)? {
        Ok(outcome) => {
            tx.commit()?;
            Ok(outcome)
        }
        Err(code) => {
            drop(tx);
            Ok(IngestOutcome::rejected(code, current))
        }
    }
}

fn self_enrollment_key(stream: &str, origin: &str, first: &Value) -> Option<Value> {
    let event = &first["event"];
    (stream == ACCOUNT_STREAM && first["originSeq"] == "1" && event["kind"] == "roster_add"
        && event["deviceId"] == device_of(origin))
        .then(|| event["signingPublicKey"].clone())
}

/// The inner result is the rejection code that rolls the transaction back.
fn ingest_in(
    tx: &mut Transaction<'_>,
    ws: &str,
    peer: &str,
    stream: &str,
    origin: &str,
    key: &VerifyingKey,
    entries: &[ReplicaEntry],
) -> Result<std::result::Result<IngestOutcome, &'static str>> {
    let log = Log {
        workspace_id: ws,
        stream_id: stream,
        origin_id: origin,
    };
    let before = log.frontier(tx)?;
    let after = match log.ingest_batch(tx, key, entries) {
        Ok(frontier) => frontier,
        Err(LogError::BadSignature) => return Ok(Err("bad_signature")),
        Err(LogError::ChainMismatch) => return Ok(Err("chain_mismatch")),
        Err(LogError::Schema | LogError::PageTooSmall) => return Ok(Err("schema")),
        Err(LogError::Sqlite(error)) => return Err(error.into()),
    };
    // A peer delivering entries this device authored, that this database lacks
    // or that fork from it, means the database was restored from a backup or
    // copied. Authoring then stops durably until this device opens a new log.
    // Its own authoring also reaches here, delivered by itself, and is not evidence.
    // Getting back lost entries of a log it already retired is normal sync; a
    // fork found there later still needs its cut.
    let local = workspace(tx)?;
    let own_origin = device_of(origin) == local.local_device_id && peer != local.local_device_id;
    if own_origin
        && ((origin == local.writer_id && after.head_seq > before.head_seq) || has_open_fork(tx, ws, &local.local_device_id)?)
    {
        tx.execute("UPDATE replica_workspace SET authoring_blocked = 1 WHERE singleton = 1", [])?;
    }
    if after.head_seq > before.head_seq {
        let mut statement = tx.prepare(
            "SELECT entry_json FROM replica_entries
             WHERE workspace_id = ?1 AND stream_id = ?2 AND origin_id = ?3
               AND origin_seq > ?4 AND origin_seq <= ?5
             ORDER BY origin_seq",
        )?;
        let accepted = statement
            .query_map(
                params![ws, stream, origin, before.head_seq, after.head_seq],
                |row| row.get::<_, String>(0),
            )?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        drop(statement);
        for json in accepted {
            let entry: Value =
                serde_json::from_str(&json).map_err(|_| invalid("stored entry is malformed"))?;
            if let Err(code) = apply_event(tx, ws, stream, origin, &entry)? {
                return Ok(Err(code));
            }
        }
    }
    // 4. After the page's own roster events, the delivering peer must still be
    // on the roster and the origin must hold a roster key.
    if !may_read(tx, ws, stream, peer)? || !may_write(tx, ws, stream, origin)? {
        return Ok(Err("not_member"));
    }
    let mut outcome = "applied";
    if let Some(conversation) = stream.strip_prefix("thread:") {
        // A task's start decides which of its reports its parent shows.
        if let Some((parent, _)) = conversation.split_once(":task:") {
            rebuild_projection(tx, ws, parent)?;
        }
        match rebuild_projection(tx, ws, conversation)? {
            Some(complete) => {
                if !complete {
                    outcome = "pending_parents";
                }
            }
            None => return Ok(Err("schema")),
        }
    }
    let head = head_for(tx, ws, stream, origin)?;
    let authoring_blocked = own_origin && workspace(tx)?.blocked;
    if after.equivocation_seq.is_some() && before.equivocation_seq != after.equivocation_seq {
        // Settings already projected from entries past the fork no longer count.
        rebuild_settings_projections(tx, ws, stream)?;
        // Evidence is kept; the origin's stream stops at the fork.
        return Ok(Ok(IngestOutcome {
            outcome: "rejected",
            rejection: Some("equivocation"),
            head,
            authoring_blocked,
        }));
    }
    Ok(Ok(IngestOutcome {
        outcome,
        rejection: None,
        head,
        authoring_blocked,
    }))
}

/// Settings are last-writer-wins over accepted entries. A fork cuts its
/// origin's stream back to the entries both branches agree on, so any setting
/// projected from an entry past the cut is recomputed from accepted entries
/// only. Otherwise a lost branch's config outlives the fork and outranks the
/// recovered device's re-authored copy.
fn rebuild_settings_projections(tx: &Transaction<'_>, ws: &str, stream: &str) -> Result<()> {
    let tables: &[&str] = match stream {
        crate::replica_log::PROFILE_STREAM => &["replica_model_configs", "replica_profile_templates", "replica_device_runtime_states"],
        crate::replica_log::PROVIDER_STREAM => &["replica_cloud_providers"],
        _ => return Ok(()),
    };
    for table in tables {
        tx.execute(&format!("DELETE FROM {table} WHERE workspace_id = ?1"), params![ws])?;
    }
    let mut statement = tx.prepare(
        "SELECT e.origin_id, e.entry_json FROM replica_entries e
           JOIN replica_streams s USING(workspace_id, stream_id, origin_id)
          WHERE e.workspace_id = ?1 AND e.stream_id = ?2 AND e.origin_seq <= s.head_seq
            AND (s.equivocation_seq IS NULL OR e.origin_seq < s.equivocation_seq)
            AND NOT EXISTS (SELECT 1 FROM replica_revocation_cuts c
                             WHERE c.workspace_id = e.workspace_id AND c.device_id = e.origin_id
                               AND c.stream_id = e.stream_id AND e.origin_seq > c.last_accepted_seq)
          ORDER BY e.origin_id, e.origin_seq",
    )?;
    let rows = statement
        .query_map(params![ws, stream], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    drop(statement);
    for (origin, raw) in rows {
        let entry: Value = serde_json::from_str(&raw).map_err(|_| invalid("stored entry is malformed"))?;
        // These entries were accepted once; one that no longer projects is skipped.
        let _ = apply_event(tx, ws, stream, &origin, &entry)?;
    }
    Ok(())
}

/// Stores that recorded a fork before settings were rebuilt at the fork still
/// hold settings from past it. Rebuild them on open; it is cheap and idempotent.
pub fn rebuild_forked_settings(conn: &mut Connection) -> Result<()> {
    if !crate::table_exists(conn, "replica_streams")? {
        return Ok(());
    }
    let forked: Vec<(String, String)> = conn
        .prepare("SELECT DISTINCT workspace_id, stream_id FROM replica_streams
                   WHERE equivocation_seq IS NOT NULL AND stream_id IN ('profiles', 'providers')")?
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    if forked.is_empty() {
        return Ok(());
    }
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    for (ws, stream) in forked {
        rebuild_settings_projections(&tx, &ws, &stream)?;
    }
    tx.commit()?;
    Ok(())
}

fn forbidden_secret_key(value: &Value) -> bool {
    match value {
        Value::Object(map) => map.iter().any(|(key, child)| {
            matches!(key.as_str(), "apiKey" | "api_key" | "secret" | "plaintext" | "gatewayToken" | "privateKey" | "d")
                || forbidden_secret_key(child)
        }),
        Value::Array(items) => items.iter().any(forbidden_secret_key),
        _ => false,
    }
}

type ProviderClock = (u64, u16, String);

/// Last-writer-wins projection of a sealed provider record. Returns `Some("schema")`
/// when the event is not a sealed credential.
fn project_cloud_provider(tx: &Transaction<'_>, ws: &str, entry: &Value) -> Result<Option<&'static str>> {
    let event = &entry["event"];
    let kind = event["kind"].as_str().unwrap_or_default();
    let id = event["providerId"].as_str().unwrap_or_default();
    let valid_id = !id.is_empty()
        && id.len() <= 81
        && id.bytes().next().is_some_and(|byte| byte.is_ascii_alphanumeric())
        && id.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b':' | b'-'));
    if !valid_id || forbidden_secret_key(event) {
        return Ok(Some("schema"));
    }
    if kind == "cloud_provider_put" {
        let label = event["label"].as_str().unwrap_or_default();
        let sealed = &event["sealed"];
        let envelopes = sealed["envelopes"].as_array();
        let ok = event.as_object().is_some_and(|object| object.len() == 4)
            && (1..=128).contains(&label.chars().count())
            && sealed["algorithm"] == "p256-aes-256-gcm"
            && sealed["iv"].as_str().is_some_and(|value| (1..=64).contains(&value.len()))
            && sealed["ciphertext"].as_str().is_some_and(|value| (1..=65536).contains(&value.len()))
            && envelopes.is_some_and(|items| (1..=64).contains(&items.len()) && items.iter().all(|item| {
                item.as_object().is_some_and(|object| object.len() == 4)
                    && item["deviceId"].as_str().is_some_and(|value| !value.is_empty() && value.len() <= 128)
                    && item["ephemeralPublicKey"].as_object().is_some_and(|object| object.len() == 4)
                    && item["ephemeralPublicKey"]["kty"] == "EC"
                    && item["ephemeralPublicKey"]["crv"] == "P-256"
                    && item["ephemeralPublicKey"]["x"].as_str().is_some_and(|value| !value.is_empty() && value.len() <= 128)
                    && item["ephemeralPublicKey"]["y"].as_str().is_some_and(|value| !value.is_empty() && value.len() <= 128)
                    && item["iv"].as_str().is_some_and(|value| (1..=64).contains(&value.len()))
                    && item["wrappedKey"].as_str().is_some_and(|value| (1..=512).contains(&value.len()))
            }));
        if !ok {
            return Ok(Some("schema"));
        }
    } else if event.as_object().is_none_or(|object| object.len() != 2) {
        return Ok(Some("schema"));
    }
    let (wall, counter, device) = clock_of(entry);
    let clock: ProviderClock = (wall, counter, device);
    let stored: Option<String> = tx.query_row(
        "SELECT clock_json FROM replica_cloud_providers WHERE workspace_id = ?1 AND provider_id = ?2",
        params![ws, id], |row| row.get(0),
    ).optional()?;
    if stored.and_then(|value| serde_json::from_str::<ProviderClock>(&value).ok()).is_none_or(|existing| clock > existing) {
        tx.execute(
            "INSERT INTO replica_cloud_providers VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(workspace_id, provider_id) DO UPDATE SET clock_json = excluded.clock_json, event_json = excluded.event_json",
            params![ws, id, serde_json::to_string(&clock).unwrap_or_default(), event.to_string()],
        )?;
    }
    Ok(None)
}

fn valid_config_text(value: &Value) -> bool {
    value.as_str().is_some_and(|text| !text.is_empty() && text.len() <= 128)
}

fn valid_dynamic_floors(value: &Value) -> bool {
    // Keep ranges aligned with `self_config::validate_dynamic_floors`.
    let Some(object) = value.as_object() else {
        return false;
    };
    object.len() == 3
        && object.keys().all(|key| {
            matches!(
                key.as_str(),
                "firstTokenMs" | "minContextTokens" | "minTokensPerSecond"
            )
        })
        && value["firstTokenMs"]
            .as_u64()
            .is_some_and(|ms| (100..=600_000).contains(&ms))
        && value["minContextTokens"]
            .as_u64()
            .is_some_and(|tokens| (4_096..=16 * 1024 * 1024).contains(&tokens))
        && value["minTokensPerSecond"]
            .as_f64()
            .is_some_and(|rate| (0.0..=10_000.0).contains(&rate))
}

fn valid_model_config_entry(item: &Value) -> bool {
    match item["kind"].as_str() {
        Some("cloud") => {
            item.as_object().is_some_and(|object| object.len() == 3)
                && valid_config_text(&item["provider"])
                && valid_config_text(&item["model"])
        }
        Some("local") => {
            let Some(object) = item.as_object() else {
                return false;
            };
            let when_short_ok = match object.get("whenShort") {
                None => true,
                Some(value) => matches!(value.as_str(), Some("skip" | "slow")),
            };
            matches!(object.len(), 4 | 5)
                && object.keys().all(|key| {
                    matches!(key.as_str(), "kind" | "deviceId" | "engine" | "model" | "whenShort")
                })
                && when_short_ok
                && valid_config_text(&item["deviceId"])
                && valid_config_text(&item["engine"])
                && valid_config_text(&item["model"])
        }
        _ => false,
    }
}

fn project_model_config(tx: &Transaction<'_>, ws: &str, entry: &Value) -> Result<Option<&'static str>> {
    let event = &entry["event"];
    let kind = event["kind"].as_str().unwrap_or_default();
    let id = event["configId"].as_str().unwrap_or_default();
    let valid_id = !id.is_empty() && id.len() <= 64
        && id.bytes().next().is_some_and(|byte| byte.is_ascii_alphanumeric())
        && id.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'));
    if !valid_id { return Ok(Some("schema")); }
    if kind == "model_config_removed" {
        if id == "default" || event.as_object().is_none_or(|object| object.len() != 2) {
            return Ok(Some("schema"));
        }
    } else if kind == "model_config_put" {
        // Avatar's ModelConfig may include optional `dynamic` floors. Local
        // entries may include optional `whenShort`. Reject any other fields.
        let ok = event.as_object().is_some_and(|object| {
            let keys_ok = object.keys().all(|key| {
                matches!(key.as_str(), "kind" | "configId" | "name" | "entries" | "dynamic")
            });
            let required = ["kind", "configId", "name", "entries"]
                .iter()
                .all(|key| object.contains_key(*key));
            let dynamic_ok = match object.get("dynamic") {
                None => true,
                Some(value) => valid_dynamic_floors(value),
            };
            keys_ok && required && dynamic_ok && matches!(object.len(), 4 | 5)
        }) && valid_config_text(&event["name"])
            && event["entries"].as_array().is_some_and(|items| {
                items.len() <= 16 && items.iter().all(valid_model_config_entry)
            });
        if !ok { return Ok(Some("schema")); }
    } else {
        return Ok(Some("schema"));
    }
    let (wall, counter, device) = clock_of(entry);
    let clock: ProviderClock = (wall, counter, device);
    let stored: Option<String> = tx.query_row(
        "SELECT clock_json FROM replica_model_configs WHERE workspace_id = ?1 AND config_id = ?2",
        params![ws, id], |row| row.get(0),
    ).optional()?;
    if stored.and_then(|value| serde_json::from_str::<ProviderClock>(&value).ok()).is_none_or(|existing| clock > existing) {
        tx.execute(
            "INSERT INTO replica_model_configs VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(workspace_id, config_id) DO UPDATE SET clock_json = excluded.clock_json, event_json = excluded.event_json",
            params![ws, id, serde_json::to_string(&clock).unwrap_or_default(), event.to_string()],
        )?;
    }
    Ok(None)
}

fn clock_of(entry: &Value) -> (u64, u16, String) {
    (
        entry["hlc"]["wallMs"].as_u64().unwrap_or(0),
        entry["hlc"]["counter"].as_u64().unwrap_or(0) as u16,
        entry["hlc"]["deviceId"].as_str().unwrap_or_default().to_owned(),
    )
}

fn project_device_runtime_state(tx: &Transaction<'_>, ws: &str, origin: &str, entry: &Value) -> rusqlite::Result<bool> {
    let event = &entry["event"];
    if event["deviceId"].as_str() != Some(origin)
        || event["snapshot"]["deviceId"].as_str() != Some(origin)
        || event.as_object().is_none_or(|fields| fields.len() != 3)
        || !crate::device_runtime_state::valid_snapshot(&event["snapshot"])
    {
        return Ok(false);
    }
    let clock = clock_of(entry);
    let stored: Option<String> = tx.query_row(
        "SELECT clock_json FROM replica_device_runtime_states WHERE workspace_id = ?1 AND device_id = ?2",
        params![ws, origin], |row| row.get(0),
    ).optional()?;
    if stored.and_then(|value| serde_json::from_str::<ProviderClock>(&value).ok()).is_none_or(|existing| clock > existing) {
        tx.execute(
            "INSERT INTO replica_device_runtime_states VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(workspace_id, device_id) DO UPDATE SET clock_json = excluded.clock_json, event_json = excluded.event_json",
            params![ws, origin, serde_json::to_string(&clock).unwrap_or_default(), event.to_string()],
        )?;
    }
    Ok(true)
}

/// Store the last accepted sequence of each listed stream. A cut names its log
/// when that is not `log` itself. Concurrent revocations use the minimum cut.
fn apply_cuts(tx: &Transaction<'_>, ws: &str, log: &str, cuts: &Value) -> Result<std::result::Result<(), &'static str>> {
    for cut in cuts.as_array().into_iter().flatten() {
        let (Some(stream), Some(seq)) = (
            cut["streamId"].as_str().filter(|stream| !stream.is_empty()),
            cut["lastAcceptedSeq"].as_str().and_then(|seq| seq.parse::<i64>().ok()),
        ) else {
            return Ok(Err("schema"));
        };
        let origin = cut["originDeviceId"].as_str().unwrap_or(log);
        if device_of(origin) != device_of(log) {
            return Ok(Err("schema"));
        }
        tx.execute(
            "INSERT INTO replica_revocation_cuts VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(workspace_id, device_id, stream_id)
             DO UPDATE SET last_accepted_seq = min(last_accepted_seq, excluded.last_accepted_seq)",
            params![ws, origin, stream, seq.max(0)],
        )?;
    }
    Ok(Ok(()))
}

/// Account decisions about access: every stored `roster_revoke`, `roster_restore`
/// and `writer_retired`, with the device that signed it.
fn access_entries(conn: &Connection, ws: &str) -> Result<Vec<(String, Value)>> {
    let mut statement = conn.prepare(
        "SELECT origin_id, entry_json FROM replica_entries WHERE workspace_id = ?1 AND stream_id = ?2
           AND json_extract(entry_json, '$.event.kind') IN ('roster_revoke', 'roster_restore', 'writer_retired')
         ORDER BY origin_id, origin_seq",
    )?;
    let rows = statement
        .query_map(params![ws, ACCOUNT_STREAM], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    rows.into_iter()
        .map(|(origin, raw)| {
            let entry = serde_json::from_str(&raw).map_err(|_| invalid("stored entry is malformed"))?;
            Ok((device_of(&origin).to_owned(), entry))
        })
        .collect()
}

/// A clock after every earlier access decision about `device`, so the user's
/// newest choice wins even when another computer's clock runs ahead.
fn next_access_wall(conn: &Connection, ws: &str, device: &str, now_ms: u64) -> Result<u64> {
    Ok(access_entries(conn, ws)?
        .iter()
        .filter(|(_, entry)| entry["event"]["deviceId"] == device)
        .map(|(_, entry)| clock_of(entry).0.saturating_add(1))
        .fold(now_ms, u64::max))
}

fn apply_revocation(tx: &Transaction<'_>, ws: &str, entry: &Value) -> Result<std::result::Result<(), &'static str>> {
    let event = &entry["event"];
    let device = event["deviceId"].as_str().unwrap_or_default();
    tx.execute(
        "UPDATE replica_roster SET revoked = 1 WHERE workspace_id = ?1 AND device_id = ?2",
        params![ws, device],
    )?;
    // Remembered for a device whose key has not arrived yet. A device
    // replacing itself keeps un-forked history relayable (`i64::MAX`),
    // while user/lost revocations default unlisted streams to 0 and
    // always tighten via `min`.
    let default_cut = if event["reason"].as_str() == Some("device_replaced") { i64::MAX } else { 0 };
    tx.execute(
        "INSERT INTO replica_revocation_cuts VALUES (?1, ?2, '', ?3)
         ON CONFLICT(workspace_id, device_id, stream_id)
         DO UPDATE SET last_accepted_seq = min(last_accepted_seq, excluded.last_accepted_seq)",
        params![ws, device, default_cut],
    )?;
    // The pairing here ends too, whichever computer the user revoked it on.
    revoke_pairing(tx, device, clock_of(entry).0)?;
    apply_cuts(tx, ws, device, &event["cuts"])
}

fn revoke_pairing(tx: &Transaction<'_>, device: &str, at_ms: u64) -> Result<()> {
    let at = i64::try_from(at_ms).ok().and_then(chrono::DateTime::from_timestamp_millis).unwrap_or_else(chrono::Utc::now);
    tx.execute(
        "UPDATE paired_devices SET revoked_at = ?2 WHERE device_id = ?1 AND revoked_at IS NULL",
        params![device, at.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)],
    )?;
    Ok(())
}

fn restore_pairing(tx: &Transaction<'_>, device: &str) -> Result<()> {
    tx.execute(
        "UPDATE paired_devices SET revoked_at = NULL, record_json = json_set(record_json, '$.revokedAt', NULL)
         WHERE device_id = ?1 AND revoked_at IS NOT NULL",
        params![device],
    )?;
    Ok(())
}

/// Access of a device that was allowed again at least once: the newest decision
/// wins, computed from every stored one so delivery order does not matter.
/// Returns false, changing nothing, for a device nobody ever allowed again.
fn project_restored_access(tx: &Transaction<'_>, ws: &str, device: &str) -> Result<bool> {
    let entries = access_entries(tx, ws)?;
    let about = |entry: &Value, kind: &str| entry["event"]["kind"] == kind && entry["event"]["deviceId"] == device;
    // A device cannot let itself back in.
    let Some(restored) = entries
        .iter()
        .filter(|(signer, entry)| signer != device && about(entry, "roster_restore"))
        .map(|(_, entry)| clock_of(entry))
        .max()
    else {
        return Ok(false);
    };
    let was_revoked = roster_row(tx, ws, device)?.is_some_and(|row| row.revoked);
    tx.execute(
        &format!(
            "DELETE FROM replica_revocation_cuts WHERE workspace_id = ?1
               AND (device_id = ?2 OR substr(device_id, 1, length(?2) + 1) = ?2 || '{WRITER_SEPARATOR}')"
        ),
        params![ws, device],
    )?;
    tx.execute("UPDATE replica_roster SET revoked = 0 WHERE workspace_id = ?1 AND device_id = ?2", params![ws, device])?;
    let mut revoked = false;
    // Every entry here was validated when it was first applied.
    for (signer, entry) in &entries {
        let event = &entry["event"];
        let writer = event["writerId"].as_str().unwrap_or_default();
        if event["kind"] == "writer_retired" && signer == device && device_of(writer) == device {
            let _ = apply_cuts(tx, ws, writer, &event["cuts"])?;
        } else if about(entry, "roster_revoke") && clock_of(entry) > restored {
            revoked = true;
            let _ = apply_revocation(tx, ws, entry)?;
        }
    }
    // Only a change in the account clears the pairing, so a revocation the user
    // just made here, and that is not signed yet, stays.
    if was_revoked && !revoked {
        restore_pairing(tx, device)?;
    }
    Ok(true)
}

/// Recompute what these streams show after the accepted range of a log changed.
fn rebuild_streams<'a>(tx: &Transaction<'_>, ws: &str, streams: impl Iterator<Item = &'a str>) -> Result<()> {
    for stream in streams {
        let Some(conversation) = stream.strip_prefix("thread:") else {
            rebuild_settings_projections(tx, ws, stream)?;
            continue;
        };
        if let Some((parent, _)) = conversation.split_once(":task:") {
            rebuild_projection(tx, ws, parent)?;
        }
        rebuild_projection(tx, ws, conversation)?;
    }
    Ok(())
}

fn apply_event(
    tx: &Transaction<'_>,
    ws: &str,
    stream: &str,
    origin: &str,
    entry: &Value,
) -> Result<std::result::Result<(), &'static str>> {
    // Events speak for the device, whichever of its logs carries them.
    let origin = device_of(origin);
    let event = &entry["event"];
    let kind = event["kind"].as_str().unwrap_or_default();
    let string = |field: &str| event[field].as_str().unwrap_or_default().to_owned();
    if kind == "device_runtime_state" {
        return if stream == crate::replica_log::PROFILE_STREAM && project_device_runtime_state(tx, ws, origin, entry)? {
            Ok(Ok(()))
        } else {
            Ok(Err("schema"))
        };
    }
    // The account stream applies roster events only and thread streams never do.
    // Any other well-formed, signed entry is stored and skipped.
    if (stream == ACCOUNT_STREAM) != crate::replica_log::ACCOUNT_KINDS.contains(&kind) {
        return Ok(Ok(()));
    }
    match kind {
        "model_config_put" | "model_config_removed" => {
            if project_model_config(tx, ws, entry)? == Some("schema") {
                return Ok(Err("schema"));
            }
        }
        "cloud_provider_put" | "cloud_provider_removed" => {
            if project_cloud_provider(tx, ws, entry)? == Some("schema") {
                return Ok(Err("schema"));
            }
        }
        "profile_template_put" | "profile_template_imported" | "profile_template_removed" => {
            let template = &event["template"];
            let id = if kind == "profile_template_removed" { &event["templateId"] } else { &template["templateId"] };
            let valid_string = |value: &Value, max: usize| value.as_str().is_some_and(|s| !s.is_empty() && s.encode_utf16().count() <= max);
            let valid_template_id = |value: &Value| value.as_str().is_some_and(|s| {
                let bytes = s.as_bytes();
                !bytes.is_empty() && bytes.len() <= 64 && (bytes[0].is_ascii_lowercase() || bytes[0].is_ascii_digit())
                    && bytes.iter().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'_' || *b == b'-')
                    && !matches!(s, "hermes" | "test" | "tmp" | "root" | "sudo")
            });
            if !valid_template_id(id) { return Ok(Err("schema")); }
            if kind != "profile_template_removed" {
                let object = template.as_object();
                if event.as_object().is_none_or(|o| o.len() != 2)
                    || object.is_none_or(|o| {
                        o.len() != 8 + usize::from(o.contains_key("showThinking")) + usize::from(o.contains_key("avatarReplyLength"))
                            + usize::from(o.contains_key("maxVramGb")) + usize::from(o.contains_key("background"))
                            || !o.contains_key("spawnDeviceIds") || !o.contains_key("modelConfigId") || !o.contains_key("startingTemplate")
                            || o.get("showThinking").is_some_and(|value| !value.is_boolean())
                            || o.get("maxVramGb").is_some_and(|value| !valid_max_vram_gb(value))
                            || o.get("background").is_some_and(|policy| {
                                !valid_background_policy(id.as_str().unwrap_or_default(), &template["spawnDeviceIds"], policy)
                            })
                            || o.get("avatarReplyLength").is_some_and(|value| {
                                id.as_str() != Some("assistant-companion") || !matches!(value.as_str(),
                                    Some("sentences-1-2" | "sentences-3-4" | "paragraph" | "detailed"))
                            })
                    })
                    || !valid_string(&template["displayName"], 256)
                    || template["description"].as_str().is_none_or(|s| s.len() > 65536)
                    || template["instructions"].as_str().is_none_or(|s| s.len() > 262144)
                    || !template["protected"].is_boolean()
                    || template["spawnDeviceIds"].as_array().is_none_or(|ids| ids.len() > 32
                        || ids.iter().any(|id| !valid_string(id, 128)))
                    || !valid_string(&template["modelConfigId"], 64)
                    || !(template["startingTemplate"].is_null()
                        || matches!(template["startingTemplate"].as_str(), Some("general" | "research" | "coding" | "vision")))
                { return Ok(Err("schema")); }
            } else if event.as_object().is_none_or(|o| o.len() != 2) { return Ok(Err("schema")); }
            let id = id.as_str().unwrap_or_default();
            // A retired id stays gone, whatever a peer last wrote for it.
            if crate::profile_lifecycle::is_retired_profile(id) {
                return Ok(Ok(()));
            }
            let class: u8 = if kind == "profile_template_imported" { 0 } else { 1 };
            let (wall, counter, device) = clock_of(entry);
            let clock: ProfileClock = (class, wall, counter, device);
            // An import is stored as an ordinary put, so every reader sees the template.
            let mut projected = event.clone();
            if kind == "profile_template_imported" {
                projected["kind"] = json!("profile_template_put");
            }
            let stored: Option<String> = tx.query_row(
                "SELECT clock_json FROM replica_profile_templates WHERE workspace_id = ?1 AND template_id = ?2",
                params![ws, id], |row| row.get(0),
            ).optional()?;
            if stored.and_then(|s| serde_json::from_str::<ProfileClock>(&s).ok()).is_none_or(|s| clock > s) {
                tx.execute("INSERT INTO replica_profile_templates VALUES (?1, ?2, ?3, ?4)
                    ON CONFLICT(workspace_id, template_id) DO UPDATE SET clock_json = excluded.clock_json, event_json = excluded.event_json",
                    params![ws, id, serde_json::to_string(&clock).unwrap_or_default(), serde_json::to_string(&projected).unwrap_or_default()])?;
            }
        }
        // A device speaks only for itself; a key for another device is learned
        // first-hand or from that device's own entry.
        "roster_add" => {
            let device = string("deviceId");
            if device.is_empty() || verifying_key_from_jwk(&event["signingPublicKey"]).is_err() {
                return Ok(Err("schema"));
            }
            if device != origin {
                return Ok(Ok(()));
            }
            let seed = RosterSeed {
                device_id: device.clone(),
                signing_public_key: event["signingPublicKey"].clone(),
                display_name: string("displayName"),
            };
            trust_key(tx, ws, &seed, event["platform"].as_str(), origin)?;
            // A key learned first-hand takes the device's own name and platform.
            tx.execute(
                "UPDATE replica_roster SET display_name = ?3, platform = ?4
                 WHERE workspace_id = ?1 AND device_id = ?2 AND public_key_json = ?5 AND name_clock = '[0,0,\"\"]'",
                params![ws, device, string("displayName"), event["platform"].as_str(), canonical_key(&event["signingPublicKey"])?],
            )?;
        }
        "roster_revoke" => {
            let device = string("deviceId");
            if device.is_empty() {
                return Ok(Err("schema"));
            }
            if !project_restored_access(tx, ws, &device)? {
                if let Err(code) = apply_revocation(tx, ws, entry)? {
                    return Ok(Err(code));
                }
            }
        }
        "roster_restore" => {
            let device = string("deviceId");
            if device.is_empty() {
                return Ok(Err("schema"));
            }
            if project_restored_access(tx, ws, &device)? {
                let mut statement = tx.prepare(&format!(
                    "SELECT DISTINCT stream_id FROM replica_streams WHERE workspace_id = ?1 AND stream_id != ?3
                       AND (origin_id = ?2 OR substr(origin_id, 1, length(?2) + 1) = ?2 || '{WRITER_SEPARATOR}')",
                ))?;
                let streams = statement
                    .query_map(params![ws, device, ACCOUNT_STREAM], |row| row.get::<_, String>(0))?
                    .collect::<rusqlite::Result<Vec<_>>>()?;
                drop(statement);
                rebuild_streams(tx, ws, streams.iter().map(String::as_str))?;
            }
        }
        // A device retires only its own log, after its database was restored or
        // the log forked. Unforked streams stay whole and keep relaying.
        "writer_retired" => {
            let writer = string("writerId");
            if device_of(&writer) != origin || !crate::replica_log::valid_id(&writer) {
                return Ok(Err("schema"));
            }
            if let Err(code) = apply_cuts(tx, ws, &writer, &event["cuts"])? {
                return Ok(Err(code));
            }
            let cuts = event["cuts"].as_array().into_iter().flatten();
            rebuild_streams(tx, ws, cuts.map(|cut| cut["streamId"].as_str().unwrap_or_default()))?;
        }
        "roster_rename" => {
            let device = string("deviceId");
            let clock = clock_of(entry);
            let stored: Option<String> = tx
                .query_row(
                    "SELECT name_clock FROM replica_roster WHERE workspace_id = ?1 AND device_id = ?2",
                    params![ws, device],
                    |row| row.get(0),
                )
                .optional()?;
            let newer = stored
                .and_then(|stored| serde_json::from_str::<(u64, u16, String)>(&stored).ok())
                .is_none_or(|stored| clock > stored);
            if newer {
                tx.execute(
                    "UPDATE replica_roster SET display_name = ?3, name_clock = ?4
                     WHERE workspace_id = ?1 AND device_id = ?2",
                    params![
                        ws,
                        device,
                        string("displayName"),
                        serde_json::to_string(&clock).unwrap_or_default()
                    ],
                )?;
            }
        }
        "message_removed" => {
            // Hides messages from every device's transcript; the signed entries stay.
            let ids = event["messageIds"].as_array();
            if event.as_object().is_none_or(|o| o.len() != 3)
                || ids.is_none_or(|ids| ids.is_empty() || ids.len() > 64 || ids.iter().any(|id| {
                    id.as_str().is_none_or(|id| id.is_empty() || id.len() > 256)
                }))
            {
                return Ok(Err("schema"));
            }
        }
        "conversation_meta" => {
            let value = &event["value"];
            let valid = match event["field"].as_str() {
                Some("title") => value.as_str().is_some_and(|s| !s.is_empty() && s.len() <= 512),
                Some("archived") => value.is_boolean(),
                _ => false,
            };
            if !valid { return Ok(Err("schema")); }
        }
        "turn" => {
            if let Err(code) = authorize_turn(tx, ws, origin, event)? {
                return Ok(Err(code));
            }
        }
        "task_started" => {
            // Whether this origin may start the task is judged on read, so a
            // claim by anyone else is stored and ignored, never rejected.
            let thread = stream.strip_prefix("thread:").unwrap_or_default();
            let task = event["taskId"].as_str().unwrap_or_default();
            let named = |field: &str| event[field].as_str().is_some_and(|value| !value.is_empty() && value.len() <= 512);
            // Attribution added later is optional, so entries from older
            // builds stay valid; a present value must still be an id.
            let optional_id = |field: &str| match &event[field] {
                Value::Null => true,
                Value::String(value) => crate::replica_log::valid_id(value),
                _ => false,
            };
            if task.is_empty() || !thread.ends_with(&format!(":task:{task}")) || !named("title")
                || !named("startedByDeviceId") || !named("parentThreadId")
                || !optional_id("parentTurnId") || !optional_id("profileId")
            {
                return Ok(Err("schema"));
            }
        }
        _ => {}
    }
    Ok(Ok(()))
}

/// The origin and digest of the only valid `task_started` of a task thread
///: written by the device it names, lowest digest first.
fn task_start(conn: &Connection, ws: &str, task_thread: &str) -> Result<Option<Candidate>> {
    Ok(stored_entries(conn, ws, &format!("thread:{task_thread}"))?
        .into_iter()
        .filter(|candidate| {
            candidate.entry["event"]["kind"] == "task_started"
                && candidate.entry["event"]["startedByDeviceId"].as_str() == Some(candidate.origin.as_str())
        })
        .min_by(|left, right| left.digest.cmp(&right.digest)))
}

/// A turn is carried either by its author (offline) or by the executor it
/// names, with the author's detached signature verified under the author's
/// roster key.
fn authorize_turn(
    tx: &Connection,
    ws: &str,
    origin: &str,
    event: &Value,
) -> Result<std::result::Result<(), &'static str>> {
    let author = event["authorDeviceId"].as_str().unwrap_or_default();
    let executor = event["executorDeviceId"].as_str();
    if event["nodeId"].as_str().is_none_or(str::is_empty)
        || event["parents"].as_array().is_none_or(Vec::is_empty)
    {
        return Ok(Err("schema"));
    }
    if origin == author {
        return Ok(Ok(()));
    }
    if event["admission"] != "sequenced" || executor != Some(origin) {
        return Ok(Err("not_member"));
    }
    let Some(row) = roster_row(tx, ws, author)? else {
        return Ok(Err("unknown_origin"));
    };
    let Some(signature) = event["authorSignature"].as_str() else {
        return Ok(Err("bad_signature"));
    };
    let mut body = event.clone();
    body.as_object_mut()
        .expect("turn event is an object")
        .remove("authorSignature");
    let mut canonical = String::new();
    if crate::replica_log::write_canonical(&body, &mut canonical).is_err() {
        return Ok(Err("schema"));
    }
    let key = verifying_key_from_jwk(&Value::String(row.key))?;
    let valid = URL_SAFE_NO_PAD
        .decode(signature)
        .ok()
        .and_then(|bytes| Signature::from_slice(&bytes).ok())
        .is_some_and(|signature| key.verify(canonical.as_bytes(), &signature).is_ok());
    Ok(if valid { Ok(()) } else { Err("bad_signature") })
}

/* ------------------------------------------------------------------ */
/* Projection                                                          */
/* ------------------------------------------------------------------ */

struct Candidate {
    /// The device that wrote the entry, whichever of its logs carries it.
    origin: String,
    digest: String,
    entry: Value,
}

fn revision(entry: &Value) -> u128 {
    entry["event"]["revision"]
        .as_str()
        .and_then(|revision| revision.parse().ok())
        .unwrap_or(0)
}

/// D3: one copy per node. The executor-carried copy wins, otherwise the lowest digest.
fn keep_turn(turns: &mut BTreeMap<String, Candidate>, candidate: Candidate) {
    let node = candidate.entry["event"]["nodeId"].as_str().unwrap_or_default().to_owned();
    let carried = |c: &Candidate| c.entry["event"]["executorDeviceId"].as_str() == Some(&c.origin);
    let replace = turns.get(&node).is_none_or(|existing| {
        (carried(&candidate), std::cmp::Reverse(&candidate.digest))
            > (carried(existing), std::cmp::Reverse(&existing.digest))
    });
    if replace {
        turns.insert(node, candidate);
    }
}

/// Entries that count towards a stream: each origin's stored prefix up to its
/// revocation cut, and, in a parent thread, only task reports written by the
/// device that started the task.
fn accepted_entries(conn: &Connection, ws: &str, stream: &str) -> Result<Vec<Candidate>> {
    let entries = stored_entries(conn, ws, stream)?;
    let Some(thread) = stream.strip_prefix("thread:") else {
        return Ok(entries);
    };
    let mut starters: BTreeMap<String, Option<String>> = BTreeMap::new();
    let mut kept = Vec::with_capacity(entries.len());
    for candidate in entries {
        let report = &candidate.entry["event"]["taskReport"];
        if candidate.entry["event"]["kind"] == "turn" && report.is_object() {
            let task = report["taskId"].as_str().unwrap_or_default();
            if !starters.contains_key(task) {
                let starter = task_start(conn, ws, &format!("{thread}:task:{task}"))?.map(|start| start.origin);
                starters.insert(task.to_owned(), starter);
            }
            if starters[task].as_deref() != Some(candidate.origin.as_str()) {
                continue;
            }
        }
        kept.push(candidate);
    }
    Ok(kept)
}

/// Each origin's contiguous stored prefix, capped at its revocation cut.
fn stored_entries(conn: &Connection, ws: &str, stream: &str) -> Result<Vec<Candidate>> {
    let mut statement = conn.prepare(
        "SELECT e.origin_id, e.digest, e.entry_json, e.origin_seq
         FROM replica_entries e
         JOIN replica_streams s ON s.workspace_id = e.workspace_id AND s.stream_id = e.stream_id
           AND s.origin_id = e.origin_id
         WHERE e.workspace_id = ?1 AND e.stream_id = ?2 AND e.origin_seq <= s.head_seq
         ORDER BY e.origin_id, e.origin_seq",
    )?;
    let rows = statement
        .query_map(params![ws, stream], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, i64>(3)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut candidates = Vec::new();
    for (origin, digest, json, seq) in rows {
        if revocation_cut(conn, ws, &origin, stream)?.is_some_and(|cut| seq > cut) {
            continue;
        }
        candidates.push(Candidate {
            origin: device_of(&origin).to_owned(),
            digest,
            entry: serde_json::from_str(&json).map_err(|_| invalid("stored entry is malformed"))?,
        });
    }
    Ok(candidates)
}

fn iso(ms: u64) -> String {
    chrono::DateTime::from_timestamp_millis(ms as i64)
        .unwrap_or_default()
        .format("%Y-%m-%dT%H:%M:%S%.3fZ")
        .to_string()
}

fn device_names(conn: &Connection, ws: &str) -> Result<BTreeMap<String, String>> {
    let mut statement =
        conn.prepare("SELECT device_id, display_name FROM replica_roster WHERE workspace_id = ?1")?;
    let names = statement
        .query_map(params![ws], |row| Ok((row.get(0)?, row.get(1)?)))?
        .collect::<rusqlite::Result<BTreeMap<String, String>>>()?;
    Ok(names)
}

/// Pure function of the accepted entry set; returns None when the spine is
/// not a valid DAG (the triggering page is then rejected).
pub fn build_transcript(conn: &Connection, ws: &str, conversation: &str) -> Result<Option<Value>> {
    let stream = format!("thread:{conversation}");
    let names = device_names(conn, ws)?;
    let name = |device: Option<&str>| -> Value {
        device.map_or(Value::Null, |device| {
            Value::String(names.get(device).cloned().unwrap_or_else(|| device.to_owned()))
        })
    };
    let mut turns: BTreeMap<String, Candidate> = BTreeMap::new();
    let mut replies: BTreeMap<String, Candidate> = BTreeMap::new();
    let mut runs: BTreeMap<String, Candidate> = BTreeMap::new();
    let mut metadata: BTreeMap<String, Candidate> = BTreeMap::new();
    let mut removed: BTreeSet<String> = BTreeSet::new();
    for candidate in accepted_entries(conn, ws, &stream)? {
        let event = &candidate.entry["event"];
        match event["kind"].as_str().unwrap_or_default() {
            "message_removed" => {
                removed.extend(event["messageIds"].as_array().into_iter().flatten()
                    .filter_map(Value::as_str).map(str::to_owned));
            }
            "conversation_meta" => {
                let field = event["field"].as_str().unwrap_or_default();
                if matches!(field, "title" | "archived")
                    && metadata.get(field).is_none_or(|old| {
                        (clock_of(&candidate.entry), std::cmp::Reverse(&candidate.digest))
                            > (clock_of(&old.entry), std::cmp::Reverse(&old.digest))
                    }) {
                    metadata.insert(field.to_owned(), candidate);
                }
            }
            "turn" => keep_turn(&mut turns, candidate),
            kind @ ("reply_revision" | "run_state") => {
                let run = event["runId"].as_str().unwrap_or_default().to_owned();
                // Single-writer registers: only the named executor may write.
                if event["executorDeviceId"].as_str() != Some(&candidate.origin) {
                    continue;
                }
                let registers = if kind == "reply_revision" { &mut replies } else { &mut runs };
                let replace = registers.get(&run).is_none_or(|existing| {
                    (revision(&candidate.entry), std::cmp::Reverse(&candidate.digest))
                        > (revision(&existing.entry), std::cmp::Reverse(&existing.digest))
                });
                if replace {
                    registers.insert(run, candidate);
                }
            }
            _ => {}
        }
    }
    let mut spine = BTreeMap::new();
    for (node, candidate) in &turns {
        let event = &candidate.entry["event"];
        let run = event["runId"].as_str();
        let executor = event["executorDeviceId"].as_str();
        let run_state = run.and_then(|run| runs.get(run)).filter(|state| {
            state.entry["event"]["turnNodeId"].as_str() == Some(node)
                && state.entry["event"]["executorDeviceId"].as_str() == executor
        });
        let run_error = run_state.map_or(Value::Null, |state| state.entry["event"]["errorCode"].clone());
        let run_state = run_state.map_or_else(
            || {
                if event["role"] == "system" || run.is_none() {
                    Value::Null
                } else {
                    json!("queued")
                }
            },
            |state| state.entry["event"]["state"].clone(),
        );
        let author = event["authorDeviceId"].as_str();
        let clock = (
            event["authoredHlc"]["wallMs"].as_u64().unwrap_or(0),
            event["authoredHlc"]["counter"].as_u64().unwrap_or(0) as u16,
            event["authoredHlc"]["deviceId"].as_str().unwrap_or_default().to_owned(),
        );
        let mut text_part = json!({"kind": "text", "partId": "p0", "text": event["text"]});
        if event["resultReports"].is_array() {
            text_part["resultReports"] = event["resultReports"].clone();
        }
        let mut messages = vec![json!({
            "messageId": node, "nodeId": node, "role": event["role"],
            "authorDeviceId": author, "authorDeviceName": name(author),
            "executorDeviceId": executor, "executorDeviceName": name(executor),
            "runId": run, "runState": run_state, "runErrorCode": run_error, "status": "final",
            "text": event["text"],
            "parts": [text_part],
            "finishReason": null, "createdAt": iso(clock.0),
            "admission": event["admission"],
            "taskReport": event["taskReport"],
        })];
        let attached: Vec<&Candidate> = run
            .and_then(|run| replies.get(run))
            .into_iter()
            .collect();
        for reply in attached.into_iter().filter(|reply| {
            reply.entry["event"]["replyTo"].as_str() == Some(node)
                && reply.entry["event"]["executorDeviceId"].as_str() == executor
        }) {
            let reply_event = &reply.entry["event"];
            let mut message = json!({
                "messageId": reply_event["messageId"], "nodeId": node, "role": "assistant",
                "authorDeviceId": executor, "authorDeviceName": name(executor),
                "executorDeviceId": executor, "executorDeviceName": name(executor),
                "runId": run, "runState": run_state, "runErrorCode": run_error, "status": reply_event["status"],
                "text": reply_event["text"], "parts": reply_event["parts"],
                "finishReason": reply_event["finishReason"],
                "createdAt": iso(reply.entry["hlc"]["wallMs"].as_u64().unwrap_or(0)),
                "admission": null,
            });
            if let Some(route) = reply_event["route"].as_str().filter(|route| !route.is_empty() && route.len() <= 256) {
                message["route"] = json!(route);
            }
            if let Some(metrics) = project_reply_metrics(&reply_event["metrics"]) {
                message["metrics"] = metrics;
            }
            messages.push(message);
        }
        let parents = event["parents"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|parent| parent.as_str().map(str::to_owned))
            .collect();
        spine.insert(
            node.clone(),
            SpineTurn {
                parents,
                authored_clock: clock,
                messages,
            },
        );
    }
    let mut transcript = match project_removing(ws, conversation, &spine, &removed) {
        Ok(transcript) => transcript,
        Err(_) => return Ok(None),
    };
    let mut values = serde_json::Map::new();
    // Only tasks have a title and an archive state; a main thread is the
    // agent's chat.
    if let Some(start) = task_start(conn, ws, conversation)? {
        let event = &start.entry["event"];
        values.insert("title".to_owned(), event["title"].clone());
        let mut task = json!({
            "taskId": event["taskId"], "parentThreadId": event["parentThreadId"],
            "parentTurnId": event["parentTurnId"], "startedByDeviceId": start.origin,
        });
        if let Some(profile) = event["profileId"].as_str() {
            task["profileId"] = Value::String(profile.to_owned());
        }
        values.insert("task".to_owned(), task);
        for (field, candidate) in metadata {
            values.insert(field, candidate.entry["event"]["value"].clone());
        }
    }
    transcript["metadata"] = Value::Object(values);
    Ok(Some(transcript))
}

fn project_reply_metrics(value: &Value) -> Option<Value> {
    const MAX_COUNT: u64 = 9_007_199_254_740_991;
    const MAX_TPS: f64 = 1_000_000.0;
    let object = value.as_object()?;
    let mut projected = serde_json::Map::new();
    if let Some(tps) = object
        .get("tokensPerSecond")
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite() && *value >= 0.0 && *value <= MAX_TPS)
    {
        projected.insert("tokensPerSecond".into(), json!(tps));
    }
    for key in ["outputTokens", "inputTokens", "durationMs"] {
        if let Some(count) = object
            .get(key)
            .and_then(Value::as_u64)
            .filter(|value| *value <= MAX_COUNT)
        {
            projected.insert(key.into(), json!(count));
        }
    }
    if projected.is_empty() {
        None
    } else {
        Some(Value::Object(projected))
    }
}

fn rebuild_projection(tx: &Transaction<'_>, ws: &str, conversation: &str) -> Result<Option<bool>> {
    let Some(transcript) = build_transcript(tx, ws, conversation)? else {
        return Ok(None);
    };
    tx.execute(
        "INSERT INTO replica_projections VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(workspace_id, conversation_id) DO UPDATE SET
           projection_digest = excluded.projection_digest, transcript_json = excluded.transcript_json",
        params![
            ws,
            conversation,
            transcript["projectionDigest"].as_str().unwrap_or_default(),
            transcript.to_string()
        ],
    )?;
    Ok(Some(transcript["completeness"] == "complete"))
}

/// The materialized projection for a conversation the reader may see.
pub fn transcript(conn: &Connection, reader: &str, conversation: &str) -> Result<Option<Value>> {
    let ws = workspace(conn)?;
    if !may_read(conn, &ws.id, &format!("thread:{conversation}"), reader)? {
        return Err(StoreError::Unauthorized);
    }
    let json: Option<String> = conn
        .query_row(
            "SELECT transcript_json FROM replica_projections WHERE workspace_id = ?1 AND conversation_id = ?2",
            params![ws.id, conversation],
            |row| row.get(0),
        )
        .optional()?;
    let Some(json) = json else {
        return Ok(None);
    };
    let mut transcript: Value = serde_json::from_str(&json).map_err(|_| invalid("stored projection is malformed"))?;
    // Nothing queued for an unknown or revoked executor will run. This is checked
    // on read because the roster changes after a projection is stored.
    if let Some(items) = transcript["items"].as_array_mut() {
        settle_queued(items, &|message| {
            message["executorDeviceId"]
                .as_str()
                .is_none_or(|executor| matches!(active_roster_member(conn, &ws.id, executor), Ok(false)))
        });
    }
    Ok(Some(transcript))
}

/// Current spine heads, which a new turn must list as parents (rule W1).
/// The latest `approval_state` register of every approval in a thread, or in
/// every thread when `conversation` is omitted. Single-writer: only the
/// executor a register names may write it, and its highest revision wins.
pub fn approval_registers(conn: &Connection, conversation: Option<&str>) -> Result<Vec<Value>> {
    let ws = workspace(conn)?;
    let streams: Vec<String> = match conversation {
        Some(conversation) => vec![format!("thread:{conversation}")],
        None => {
            let mut statement = conn.prepare(
                "SELECT DISTINCT stream_id FROM replica_entries
                 WHERE workspace_id = ?1 AND stream_id LIKE 'thread:%'
                   AND json_extract(entry_json, '$.event.kind') = 'approval_state' ORDER BY stream_id",
            )?;
            let rows = statement.query_map(params![ws.id], |row| row.get::<_, String>(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
            rows
        }
    };
    let mut registers = Vec::new();
    for stream in streams {
        let mut latest: BTreeMap<String, Candidate> = BTreeMap::new();
        for candidate in accepted_entries(conn, &ws.id, &stream)? {
            let event = &candidate.entry["event"];
            if event["kind"] != "approval_state" || event["executorDeviceId"].as_str() != Some(&candidate.origin) {
                continue;
            }
            let id = event["permissionRequestId"].as_str().unwrap_or_default().to_owned();
            let replace = latest.get(&id).is_none_or(|old| {
                (revision(&candidate.entry), std::cmp::Reverse(&candidate.digest))
                    > (revision(&old.entry), std::cmp::Reverse(&old.digest))
            });
            if replace {
                latest.insert(id, candidate);
            }
        }
        registers.extend(latest.into_values().map(|candidate| candidate.entry["event"].clone()));
    }
    Ok(registers)
}

pub fn spine_heads(conn: &Connection, conversation: &str) -> Result<Vec<String>> {
    let ws = workspace(conn)?;
    spine_heads_in(conn, &ws.id, conversation)
}

fn turn_parents(event: &Value) -> Vec<String> {
    event["parents"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|parent| parent.as_str().map(str::to_owned))
        .collect()
}

fn replica_turn_order(
    genesis: &str,
    turns: &BTreeMap<String, Candidate>,
) -> std::result::Result<Vec<String>, crate::replica_projection::ProjectionError> {
    let spine: BTreeMap<String, SpineTurn> = turns
        .iter()
        .map(|(node, candidate)| {
            let event = &candidate.entry["event"];
            let clock = &event["authoredHlc"];
            (
                node.clone(),
                SpineTurn {
                    parents: turn_parents(event),
                    authored_clock: (
                        clock["wallMs"].as_u64().unwrap_or(0),
                        clock["counter"].as_u64().unwrap_or(0) as u16,
                        clock["deviceId"].as_str().unwrap_or_default().to_owned(),
                    ),
                    messages: Vec::new(),
                },
            )
        })
        .collect();
    canonical_order(genesis, &spine)
}

fn spine_heads_in(conn: &Connection, ws: &str, conversation: &str) -> Result<Vec<String>> {
    let mut turns = BTreeMap::new();
    for candidate in accepted_entries(conn, ws, &format!("thread:{conversation}"))? {
        if candidate.entry["event"]["kind"] == "turn" {
            keep_turn(&mut turns, candidate);
        }
    }
    let genesis = format!("genesis:{conversation}");
    // A turn waiting on missing history cannot be a parent of a new prompt.
    let resolved: BTreeSet<String> = replica_turn_order(&genesis, &turns)
        .map_err(|_| invalid("replicated conversation has invalid turn ancestry"))?
        .into_iter()
        .collect();
    let parents: BTreeSet<_> = resolved.iter()
        .flat_map(|node| turn_parents(&turns[node].entry["event"]))
        .collect();
    let heads: Vec<_> = resolved.difference(&parents).cloned().collect();
    Ok(if heads.is_empty() {
        vec![genesis]
    } else {
        heads
    })
}

/* ------------------------------------------------------------------ */
/* Authoring and restore detection                                     */
/* ------------------------------------------------------------------ */

/// The heads of the log this device writes, which the keychain high-water marks track.
pub fn authored_heads(conn: &Connection) -> Result<BTreeMap<String, i64>> {
    let ws = workspace(conn)?;
    let mut statement = conn.prepare(
        "SELECT stream_id, head_seq FROM replica_streams WHERE workspace_id = ?1 AND origin_id = ?2",
    )?;
    let heads = statement
        .query_map(params![ws.id, ws.writer_id], |row| Ok((row.get(0)?, row.get(1)?)))?
        .collect::<rusqlite::Result<BTreeMap<String, i64>>>()?;
    Ok(heads)
}

/// If the database is behind the keychain marks, it was restored from a backup.
/// Authoring is then blocked durably until [`renew_writer`]. A stored fork of
/// any of this device's logs that has no cut yet blocks it the same way.
pub fn check_restore(conn: &Connection, marks: &BTreeMap<String, i64>) -> Result<()> {
    let ws = workspace(conn)?;
    if ws.blocked {
        return Err(StoreError::AuthoringBlocked);
    }
    if has_open_fork(conn, &ws.id, &ws.local_device_id)? || behind_authored_marks(&authored_heads(conn)?, marks) {
        conn.execute("UPDATE replica_workspace SET authoring_blocked = 1 WHERE singleton = 1", [])?;
        return Err(StoreError::RestoredDatabase);
    }
    Ok(())
}

fn stamp(tx: &Transaction<'_>, now_ms: u64) -> Result<(u64, u16)> {
    let (wall, counter): (i64, i64) = tx.query_row(
        "SELECT hlc_wall_ms, hlc_counter FROM replica_workspace WHERE singleton = 1",
        [],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    let wall = wall.max(0) as u64;
    let (next_wall, next_counter) = if now_ms > wall {
        (now_ms, 0)
    } else if counter < 65_535 {
        (wall, counter as u16 + 1)
    } else {
        (wall + 1, 0)
    };
    tx.execute(
        "UPDATE replica_workspace SET hlc_wall_ms = ?1, hlc_counter = ?2 WHERE singleton = 1",
        params![next_wall as i64, next_counter as i64],
    )?;
    Ok((next_wall, next_counter))
}

/// Build and sign the next entry of this device's log for `stream`.
fn sign_next(
    tx: &Transaction<'_>,
    ws: &Workspace,
    key: &SigningKey,
    stream: &str,
    event: Value,
    now_ms: u64,
) -> Result<ReplicaEntry> {
    let frontier = Log {
        workspace_id: &ws.id,
        stream_id: stream,
        origin_id: &ws.writer_id,
    }
    .frontier(tx)?;
    if frontier.equivocation_seq.is_some() {
        return Err(StoreError::AuthoringBlocked);
    }
    let (wall_ms, counter) = stamp(tx, now_ms)?;
    sign_entry(
        key,
        &ws.id,
        stream,
        &ws.writer_id,
        frontier.head_seq + 1,
        frontier.head_digest,
        (wall_ms, counter),
        event,
    )
}

#[allow(clippy::too_many_arguments)]
pub fn sign_entry(
    key: &SigningKey,
    ws: &str,
    stream: &str,
    origin: &str,
    seq: i64,
    prev_digest: Option<String>,
    (wall_ms, counter): (u64, u16),
    event: Value,
) -> Result<ReplicaEntry> {
    let mut value = json!({
        "contract": "assistant.replica-entry/1",
        "accountWorkspaceId": ws, "streamId": stream, "originDeviceId": origin,
        "originSeq": seq.to_string(), "prevDigest": prev_digest,
        "hlc": {"wallMs": wall_ms, "counter": counter, "deviceId": origin},
        "event": event, "signature": "",
    });
    let unsigned: ReplicaEntry =
        serde_json::from_value(value.clone()).map_err(|_| invalid("replica event is malformed"))?;
    let bytes = signing_bytes(&unsigned).map_err(|_| invalid("replica event is malformed"))?;
    let signature: Signature = key.sign(bytes.as_bytes());
    value["signature"] = Value::String(URL_SAFE_NO_PAD.encode(signature.to_bytes()));
    serde_json::from_value(value).map_err(|_| invalid("replica event is malformed"))
}

/// Author one event locally: restore check, sign, then verify and ingest it
/// through the same path as a peer's page. The caller raises its keychain mark
/// to the returned head only after this returns (commit first, then mark).
pub fn author(
    conn: &mut Connection,
    key: &SigningKey,
    marks: &BTreeMap<String, i64>,
    stream: &str,
    event: Value,
    now_ms: u64,
) -> Result<(Value, IngestOutcome)> {
    check_restore(conn, marks)?;
    let ws = workspace(conn)?;
    let own = roster_row(conn, &ws.id, &ws.local_device_id)?.ok_or(StoreError::Unauthorized)?;
    if own.key != canonical_key(&public_jwk(key))? {
        return Err(invalid("the signing key does not match this device's roster key"));
    }
    if crate::profile_lifecycle::is_retired_stream(stream) {
        return Err(invalid("this profile is retired; nothing is written to its threads"));
    }
    // The account stream is frozen to roster events.
    if !crate::replica_log::is_authored_kind(stream, event["kind"].as_str().unwrap_or_default()) {
        return Err(invalid("this event kind is not written to this stream"));
    }
    let entry = {
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let now_ms = superseding_wall_ms(&tx, &ws.id, &event, now_ms)?;
        let entry = sign_next(&tx, &ws, key, stream, event, now_ms)?;
        tx.commit()?;
        serde_json::to_value(entry).map_err(|_| invalid("replica event is malformed"))?
    };
    let outcome = ingest(conn, &ws.local_device_id.clone(), std::slice::from_ref(&entry))?;
    if outcome.outcome == "rejected" {
        return Err(StoreError::Invalid(format!(
            "local replica entry was rejected: {}",
            outcome.rejection.unwrap_or("schema")
        )));
    }
    Ok((entry, outcome))
}

/* ------------------------------------------------------------------ */
/* Host roster                                                         */
/* ------------------------------------------------------------------ */

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RosterReport {
    pub account_workspace_id: String,
    pub roster_devices: usize,
}

/// Entries signed by the host during one roster transaction. Sequence numbers
/// continue from the host's durable frontier.
fn page_kinds(page: &[ReplicaEntry]) -> String {
    page.iter()
        .map(|entry| serde_json::to_value(entry).ok().and_then(|value| value["event"]["kind"].as_str().map(str::to_owned)).unwrap_or_else(|| "?".into()))
        .collect::<Vec<_>>().join(", ")
}

struct HostWriter<'k> {
    key: &'k SigningKey,
    ws: String,
    /// The log being written.
    origin: String,
    heads: BTreeMap<String, (i64, Option<String>)>,
    pending: BTreeMap<String, Vec<ReplicaEntry>>,
    counter: u16,
}

impl<'k> HostWriter<'k> {
    fn new(key: &'k SigningKey, ws: &str, origin: &str) -> Self {
        Self { key, ws: ws.into(), origin: origin.into(), heads: BTreeMap::new(), pending: BTreeMap::new(), counter: 0 }
    }

    fn push(&mut self, conn: &Connection, stream: &str, event: Value, wall: u64) -> Result<()> {
        self.counter = self.counter.wrapping_add(1);
        self.push_at_clock(conn, stream, event, (wall, self.counter))
    }

    fn push_at_clock(&mut self, conn: &Connection, stream: &str, event: Value, clock: (u64, u16)) -> Result<()> {
        if !self.heads.contains_key(stream) {
            let frontier = Log { workspace_id: &self.ws, stream_id: stream, origin_id: &self.origin }.frontier(conn)?;
            if frontier.equivocation_seq.is_some() {
                return Err(StoreError::AuthoringBlocked);
            }
            self.heads.insert(stream.to_owned(), (frontier.head_seq, frontier.head_digest));
        }
        let (seq, prev) = self.heads.get_mut(stream).expect("head inserted above");
        let entry = sign_entry(self.key, &self.ws, stream, &self.origin, *seq + 1, prev.clone(), clock, event)?;
        let bytes = signing_bytes(&entry).map_err(|_| invalid("replica event is malformed"))?;
        *seq += 1;
        *prev = Some(format!("{:x}", Sha256::digest(bytes.as_bytes())));
        self.pending.entry(stream.to_owned()).or_default().push(entry);
        Ok(())
    }

    /// Verify every signed entry through the normal ingest path, in the
    /// caller's transaction, account stream first.
    fn flush(self, tx: &mut Transaction<'_>) -> Result<()> {
        let host_key = *self.key.verifying_key();
        let mut order: Vec<_> = self.pending.keys().cloned().collect();
        order.sort_by_key(|stream| stream != ACCOUNT_STREAM);
        for stream in order {
            for page in self.pending[&stream].chunks(MAX_BATCH) {
                match ingest_in(tx, &self.ws, device_of(&self.origin), &stream, &self.origin, &host_key, page)? {
                    Ok(outcome) if outcome.outcome != "rejected" => {}
                    // Name the stream and event kinds: a recovery that stops here
                    // otherwise leaves only "schema" to go on.
                    Ok(outcome) => {
                        return Err(StoreError::Invalid(format!("roster entry rejected: {} ({stream}: {})",
                            outcome.rejection.unwrap_or("schema"), page_kinds(page))))
                    }
                    Err(code) => return Err(StoreError::Invalid(format!("roster entry rejected: {code} ({stream}: {})", page_kinds(page)))),
                }
            }
        }
        Ok(())
    }
}

fn roster_event(device: &str, key: Value, record: &Value, display: &str) -> Value {
    json!({
        "kind": "roster_add", "deviceId": device, "signingPublicKey": key,
        "openrtcDeviceId": record["openrtcDeviceId"].as_str().unwrap_or(device),
        "platform": record["platform"].as_str().unwrap_or("ios"), "displayName": display,
        "enrollmentRequestDigest": "0".repeat(64),
    })
}

/// Write this device's own `roster_add` once, trust the keys of the devices it
/// paired, and revoke the ones it unpaired. Idempotent.
fn sync_roster_in(tx: &Transaction<'_>, writer: &mut HostWriter<'_>, display_name: &str, now_ms: u64) -> Result<usize> {
    let ws = writer.ws.clone();
    let local = device_of(&writer.origin).to_owned();
    if (Log { workspace_id: &ws, stream_id: ACCOUNT_STREAM, origin_id: &writer.origin }).frontier(tx)?.head_seq == 0 {
        writer.push(tx, ACCOUNT_STREAM, roster_event(&local, public_jwk(writer.key), &json!({"platform": std::env::consts::OS}), display_name), now_ms)?;
    } else {
        let current: Option<String> = tx.query_row("SELECT display_name FROM replica_roster WHERE workspace_id = ?1 AND device_id = ?2", params![ws, local], |row| row.get(0)).optional()?;
        if current.as_deref().is_some_and(|name| name != display_name) {
            writer.push(tx, ACCOUNT_STREAM, json!({"kind": "roster_rename", "deviceId": local, "displayName": display_name}), now_ms)?;
        }
    }
    let mut statement = tx.prepare(
        "SELECT device_id, signing_public_key, revoked_at, record_json FROM paired_devices ORDER BY paired_at, device_id",
    )?;
    let devices = statement
        .query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, Option<String>>(2)?, row.get::<_, String>(3)?))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    drop(statement);
    let mut active = 1;
    for (device, public_key, revoked, record) in devices {
        if device == local || verifying_key_from_jwk(&Value::String(public_key.clone())).is_err() {
            continue;
        }
        let record: Value = serde_json::from_str(&record).unwrap_or_default();
        let display = record["displayName"].as_str().or(record["deviceName"].as_str()).unwrap_or(&device).to_owned();
        let seed = RosterSeed { device_id: device.clone(), signing_public_key: Value::String(public_key), display_name: display };
        trust_key(tx, &ws, &seed, record["platform"].as_str(), "paired")?;
        let known = roster_row(tx, &ws, &device)?;
        match (revoked.is_some(), known.as_ref().is_some_and(|row| row.revoked)) {
            (true, false) => push_revocation(tx, writer, &ws, &device, now_ms)?,
            // The account revoked it. Only `restore_device` lets it back in, so
            // the pairing says so rather than show a device that never syncs.
            (false, true) => revoke_pairing(tx, &device, now_ms)?,
            (false, false) => active += 1,
            (true, true) => {}
        }
    }
    Ok(active)
}

/// Sign one `roster_revoke` for `device`. The cuts keep what this device
/// already accepted from every log of the revoked device, so its past
/// messages stay; only entries after them are refused.
fn push_revocation(tx: &Transaction<'_>, writer: &mut HostWriter<'_>, ws: &str, device: &str, now_ms: u64) -> Result<()> {
    let mut cuts = Vec::new();
    let mut statement = tx.prepare(&format!(
        "SELECT stream_id, origin_id, head_seq FROM replica_streams
         WHERE workspace_id = ?1 AND (origin_id = ?2 OR substr(origin_id, 1, length(?2) + 1) = ?2 || '{WRITER_SEPARATOR}')
         ORDER BY origin_id, stream_id",
    ))?;
    for row in statement.query_map(params![ws, device], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, i64>(2)?))
    })? {
        let (stream, origin, seq) = row?;
        let mut cut = json!({"streamId": stream, "lastAcceptedSeq": seq.to_string()});
        if origin != device {
            cut["originDeviceId"] = json!(origin);
        }
        cuts.push(cut);
    }
    drop(statement);
    writer.push(tx, ACCOUNT_STREAM, json!({
        "kind": "roster_revoke", "deviceId": device, "cuts": cuts, "reason": "user_revoked",
    }), next_access_wall(tx, ws, device, now_ms)?)
}

/// Let a revoked device back in, on this computer and for the whole account.
/// `expected_revoked_at` is the revocation the user confirmed: a later one is
/// not undone by a stale dialog or a retry. Returns whether it has access.
pub fn restore_device(
    conn: &mut Connection,
    key: &SigningKey,
    marks: &BTreeMap<String, i64>,
    device_id: &str,
    expected_revoked_at: &str,
    now_ms: u64,
) -> Result<bool> {
    let joined = status(conn)?.is_some();
    if joined {
        check_restore(conn, marks)?;
    }
    let mut tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let pairing: Option<Option<String>> = tx
        .query_row("SELECT revoked_at FROM paired_devices WHERE device_id = ?1", params![device_id], |row| row.get(0))
        .optional()?;
    match pairing {
        Some(Some(revoked_at)) if revoked_at == expected_revoked_at => {}
        // Already allowed, unless the account still says otherwise.
        Some(None) => {
            return Ok(!joined || !roster_row(&tx, &workspace(&tx)?.id, device_id)?.is_some_and(|row| row.revoked));
        }
        _ => return Ok(false),
    }
    if joined {
        let ws = workspace(&tx)?;
        let own = roster_row(&tx, &ws.id, &ws.local_device_id)?.ok_or(StoreError::Unauthorized)?;
        if own.revoked || own.key != canonical_key(&public_jwk(key))? {
            return Err(StoreError::Unauthorized);
        }
        if roster_row(&tx, &ws.id, device_id)?.is_some_and(|row| row.revoked) {
            let wall = next_access_wall(&tx, &ws.id, device_id, now_ms)?;
            let mut writer = HostWriter::new(key, &ws.id, &ws.writer_id);
            writer.push(&tx, ACCOUNT_STREAM, json!({"kind": "roster_restore", "deviceId": device_id}), wall)?;
            writer.flush(&mut tx)?;
        }
    }
    restore_pairing(&tx, device_id)?;
    tx.commit()?;
    Ok(true)
}

/// Revoke a roster device this host never paired, such as an identity a
/// device used before it kept one permanent id. Returns false when it was
/// already revoked.
pub fn revoke_roster_device(
    conn: &mut Connection,
    key: &SigningKey,
    marks: &BTreeMap<String, i64>,
    device_id: &str,
    now_ms: u64,
) -> Result<bool> {
    check_restore(conn, marks)?;
    let ws = workspace(conn)?;
    let own = roster_row(conn, &ws.id, &ws.local_device_id)?.ok_or(StoreError::Unauthorized)?;
    if own.revoked || own.key != canonical_key(&public_jwk(key))? {
        return Err(StoreError::Unauthorized);
    }
    if device_id == ws.local_device_id {
        return Err(invalid("a device cannot revoke itself"));
    }
    let Some(row) = roster_row(conn, &ws.id, device_id)? else {
        return Err(invalid("this device is not in the account's history"));
    };
    if row.revoked {
        return Ok(false);
    }
    let mut tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let mut writer = HostWriter::new(key, &ws.id, &ws.writer_id);
    push_revocation(&tx, &mut writer, &ws.id, device_id, now_ms)?;
    writer.flush(&mut tx)?;
    tx.commit()?;
    Ok(true)
}

/// Apply the paired-device rows to the roster after enrollment or revocation.
/// Idempotent; one transaction, committed before it returns.
pub fn sync_roster(
    conn: &mut Connection,
    key: &SigningKey,
    marks: &BTreeMap<String, i64>,
    host_display_name: &str,
    now_ms: u64,
) -> Result<RosterReport> {
    check_restore(conn, marks)?;
    let ws = workspace(conn)?;
    let own = roster_row(conn, &ws.id, &ws.local_device_id)?.ok_or(StoreError::Unauthorized)?;
    if own.key != canonical_key(&public_jwk(key))? {
        return Err(invalid("the signing key does not match this device's roster key"));
    }
    let mut tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let mut writer = HostWriter::new(key, &ws.id, &ws.writer_id);
    let roster_devices = sync_roster_in(&tx, &mut writer, host_display_name, now_ms)?;
    writer.flush(&mut tx)?;
    tx.commit()?;
    Ok(RosterReport { account_workspace_id: ws.id, roster_devices })
}

/* ------------------------------------------------------------------ */
/* Sequenced turns                                       */
/* ------------------------------------------------------------------ */

fn turn_rejected(turn_id: &str, code: &str) -> Value {
    json!({"kind": "turn_rejected", "turnId": turn_id, "code": code})
}

fn same_set(left: &[String], right: &[String]) -> bool {
    left.iter().collect::<BTreeSet<_>>() == right.iter().collect::<BTreeSet<_>>() && left.len() == right.len()
}

/// The entry ref of the local device's accepted copy of `node`, if it carried one.
fn local_turn_ref(conn: &Connection, ws: &Workspace, stream: &str, node: &str) -> Result<Option<Value>> {
    Ok(stored_entries(conn, &ws.id, stream)?
        .into_iter()
        .find(|candidate| {
            let event = &candidate.entry["event"];
            candidate.origin == ws.local_device_id && event["kind"] == "turn" && event["nodeId"].as_str() == Some(node)
        })
        .map(|candidate| json!({
            "streamId": stream, "originDeviceId": candidate.entry["originDeviceId"],
            "originSeq": candidate.entry["originSeq"], "digest": candidate.digest,
        })))
}

/// Executor side of D2. Under the repository lock: the proposal names this
/// device as executor; its author is a current roster device and member of
/// the stream; the author signature verifies under the author's roster key;
/// `expectedHeads` equals the local spine heads. Only then is the turn
/// appended to this device's log, committed, and acknowledged.
pub fn accept_turn(
    conn: &mut Connection,
    key: &SigningKey,
    marks: &BTreeMap<String, i64>,
    peer: &str,
    proposal: &Value,
    now_ms: u64,
) -> Result<(Value, Option<IngestOutcome>)> {
    let ws = workspace(conn)?;
    let turn = &proposal["turn"];
    let turn_id = proposal["turnId"].as_str().unwrap_or_default();
    let conversation = proposal["conversationId"].as_str().unwrap_or_default();
    let stream = format!("thread:{conversation}");
    let expected: Vec<String> = proposal["expectedHeads"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|head| head.as_str().map(str::to_owned))
        .collect();
    let parents: Vec<String> = turn["parents"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|head| head.as_str().map(str::to_owned))
        .collect();
    if proposal["kind"] != "turn_propose"
        || turn_id.is_empty()
        || turn["kind"] != "turn"
        || turn["nodeId"].as_str() != Some(turn_id)
        || turn["conversationId"].as_str() != Some(conversation)
        || turn["admission"] != "sequenced"
        || turn["role"] != "user"
        || turn["executorDeviceId"].as_str() != Some(ws.local_device_id.as_str())
        || turn["authorDeviceId"].as_str() != Some(peer)
        || turn["authoredHlc"]["deviceId"].as_str() != Some(peer)
        || !same_set(&expected, &parents)
    {
        return Ok((turn_rejected(turn_id, "invalid"), None));
    }
    if !active_roster_member(conn, &ws.id, peer)? || !may_read(conn, &ws.id, &stream, peer)? {
        return Ok((turn_rejected(turn_id, "not_member"), None));
    }
    if let Some(entry) = local_turn_ref(conn, &ws, &stream, turn_id)? {
        // Idempotent re-delivery after a lost ACK.
        return Ok((json!({"kind": "turn_accepted", "turnId": turn_id, "entry": entry}), None));
    }
    match authorize_turn(conn, &ws.id, &ws.local_device_id, turn)? {
        Ok(()) => {}
        Err("not_member") => return Ok((turn_rejected(turn_id, "not_member"), None)),
        Err(_) => return Ok((turn_rejected(turn_id, "invalid"), None)),
    }
    let heads = spine_heads_in(conn, &ws.id, conversation)?;
    if !same_set(&heads, &expected) {
        return Ok((json!({"kind": "turn_stale_heads", "turnId": turn_id, "currentHeads": heads}), None));
    }
    let (_, outcome) = author(conn, key, marks, &stream, turn.clone(), now_ms)?;
    let entry = local_turn_ref(conn, &ws, &stream, turn_id)?
        .ok_or_else(|| invalid("accepted turn is missing from the local log"))?;
    Ok((json!({"kind": "turn_accepted", "turnId": turn_id, "entry": entry}), Some(outcome)))
}

/// P2 readiness for a rebased proposal: every node is an accepted spine node.
pub fn has_spine_nodes(conn: &Connection, conversation: &str, nodes: &[String]) -> Result<bool> {
    let ws = workspace(conn)?;
    let stream = format!("thread:{conversation}");
    let mut known = BTreeSet::from([format!("genesis:{conversation}")]);
    for candidate in accepted_entries(conn, &ws.id, &stream)? {
        if candidate.entry["event"]["kind"] == "turn" {
            if let Some(node) = candidate.entry["event"]["nodeId"].as_str() {
                known.insert(node.to_owned());
            }
        }
    }
    Ok(nodes.iter().all(|node| known.contains(node)))
}

/* Durable sequenced-turn outbox. Mutations are fenced on the exact stored
 * intent (including its signature), so a stale writer cannot overwrite a
 * rebased proposal. */

fn intent_key(intent: &Value) -> Result<String> {
    let mut canonical = String::new();
    crate::replica_log::write_canonical(intent, &mut canonical).map_err(|_| invalid("turn intent is malformed"))?;
    Ok(canonical)
}

pub fn outbox_read(conn: &Connection, turn_id: &str) -> Result<Option<Value>> {
    let ws = workspace(conn)?;
    conn.query_row(
        "SELECT intent_json FROM replica_turn_outbox WHERE workspace_id = ?1 AND turn_id = ?2",
        params![ws.id, turn_id],
        |row| row.get::<_, String>(0),
    )
    .optional()?
    .map(|json| serde_json::from_str(&json).map_err(|_| invalid("stored turn intent is malformed")))
    .transpose()
}

pub fn outbox_replace(conn: &mut Connection, previous: Option<&Value>, next: &Value) -> Result<bool> {
    let ws = workspace(conn)?;
    let turn_id = next["proposal"]["turnId"].as_str().unwrap_or_default().to_owned();
    let executor = next["proposal"]["turn"]["executorDeviceId"].as_str().unwrap_or_default().to_owned();
    let author = next["proposal"]["turn"]["authorDeviceId"].as_str().unwrap_or_default();
    if turn_id.is_empty() || executor.is_empty() || author != ws.local_device_id {
        return Err(invalid("a turn intent must be a local proposal"));
    }
    if previous.is_some_and(|previous| previous["proposal"]["turnId"].as_str() != Some(turn_id.as_str())) {
        return Err(invalid("a turn intent cannot change its turn"));
    }
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let stored = tx
        .query_row(
            "SELECT intent_json FROM replica_turn_outbox WHERE workspace_id = ?1 AND turn_id = ?2",
            params![ws.id, turn_id],
            |row| row.get::<_, String>(0),
        )
        .optional()?
        .map(|json| serde_json::from_str::<Value>(&json).map_err(|_| invalid("stored turn intent is malformed")))
        .transpose()?;
    let matches = match (previous, &stored) {
        (None, None) => true,
        (Some(previous), Some(stored)) => intent_key(previous)? == intent_key(stored)?,
        _ => false,
    };
    if !matches {
        return Ok(false);
    }
    tx.execute(
        "INSERT INTO replica_turn_outbox VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(workspace_id, turn_id) DO UPDATE SET
           executor_device_id = excluded.executor_device_id, intent_json = excluded.intent_json",
        params![ws.id, turn_id, executor, next.to_string()],
    )?;
    tx.commit()?;
    Ok(true)
}

/// Remove the intent only on the action-bound `turn_accepted` ACK whose entry
/// names the turn's executor and stream.
pub fn outbox_accept(conn: &mut Connection, previous: &Value, entry: &Value) -> Result<bool> {
    let ws = workspace(conn)?;
    let turn = &previous["proposal"]["turn"];
    let turn_id = previous["proposal"]["turnId"].as_str().unwrap_or_default();
    if entry["originDeviceId"].as_str().map(device_of) != turn["executorDeviceId"].as_str()
        || entry["streamId"].as_str() != Some(format!("thread:{}", turn["conversationId"].as_str().unwrap_or_default()).as_str())
    {
        return Err(invalid("turn acknowledgement does not match the proposal"));
    }
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let stored: Option<String> = tx
        .query_row(
            "SELECT intent_json FROM replica_turn_outbox WHERE workspace_id = ?1 AND turn_id = ?2",
            params![ws.id, turn_id],
            |row| row.get(0),
        )
        .optional()?;
    let Some(stored) = stored else {
        return Ok(false);
    };
    let stored: Value = serde_json::from_str(&stored).map_err(|_| invalid("stored turn intent is malformed"))?;
    if intent_key(&stored)? != intent_key(previous)? {
        return Ok(false);
    }
    tx.execute(
        "DELETE FROM replica_turn_outbox WHERE workspace_id = ?1 AND turn_id = ?2",
        params![ws.id, turn_id],
    )?;
    tx.commit()?;
    Ok(true)
}

pub fn outbox_pending(conn: &Connection, executor: &str) -> Result<Vec<String>> {
    let ws = workspace(conn)?;
    let mut statement = conn.prepare(
        "SELECT turn_id FROM replica_turn_outbox WHERE workspace_id = ?1 AND executor_device_id = ?2 ORDER BY turn_id",
    )?;
    let ids = statement
        .query_map(params![ws.id, executor], |row| row.get(0))?
        .collect::<rusqlite::Result<Vec<String>>>()?;
    Ok(ids)
}

/// Conversations the local device may read, with their projection digests.
pub fn projections(conn: &Connection) -> Result<Vec<Value>> {
    let ws = workspace(conn)?;
    let mut statement = conn.prepare(
        "SELECT conversation_id, projection_digest, json_extract(transcript_json, '$.completeness'),
           (SELECT MAX(json_extract(e.entry_json, '$.hlc.wallMs')) FROM replica_entries e
              WHERE e.workspace_id = ?1 AND e.stream_id = 'thread:' || replica_projections.conversation_id)
         FROM replica_projections WHERE workspace_id = ?1 ORDER BY conversation_id",
    )?;
    let rows = statement
        .query_map(params![ws.id], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, Option<String>>(2)?, row.get::<_, Option<i64>>(3)?))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut visible = Vec::new();
    for (conversation, digest, completeness, last_activity) in rows {
        if may_read(conn, &ws.id, &format!("thread:{conversation}"), &ws.local_device_id)? {
            visible.push(json!({"conversationId": conversation, "projectionDigest": digest, "completeness": completeness,
                "lastActivityMs": last_activity.unwrap_or(0)}));
        }
    }
    Ok(visible)
}

/* ------------------------------------------------------------------ */
/* Tauri request surface                                               */
/* ------------------------------------------------------------------ */

/// Keychain-backed authored high-water marks, kept next to the signing key.
pub trait AuthoringMarks {
    /// The marks recorded for this device, with the writer they belong to.
    fn load(&self, workspace_id: &str, device_id: &str) -> std::result::Result<Option<WriterMarks>, String>;
    fn store(&self, workspace_id: &str, device_id: &str, marks: &WriterMarks) -> std::result::Result<(), String>;
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WriterMarks {
    pub writer_id: String,
    pub heads: BTreeMap<String, i64>,
}

/// Marks persisted as one JSON value in an app credential slot, bound to the
/// workspace and device they were written for. Marks for another workspace
/// or device (a re-enrolled device) are ignored, never merged.
pub struct CredentialSlotMarks {
    pub load: Box<dyn Fn() -> std::result::Result<Option<Value>, String>>,
    pub store: Box<dyn Fn(&Value) -> std::result::Result<(), String>>,
}

impl AuthoringMarks for CredentialSlotMarks {
    fn load(&self, workspace_id: &str, device_id: &str) -> std::result::Result<Option<WriterMarks>, String> {
        let Some(stored) = (self.load)()? else {
            return Ok(None);
        };
        if stored["accountWorkspaceId"].as_str() != Some(workspace_id) || stored["deviceId"].as_str() != Some(device_id) {
            return Ok(None);
        }
        Ok(Some(WriterMarks {
            // A slot written before the first renewal names only the device.
            writer_id: stored["writerId"].as_str().unwrap_or(device_id).to_owned(),
            heads: serde_json::from_value(stored["marks"].clone()).map_err(|_| "stored history marks are malformed".to_owned())?,
        }))
    }

    fn store(&self, workspace_id: &str, device_id: &str, marks: &WriterMarks) -> std::result::Result<(), String> {
        (self.store)(&json!({
            "accountWorkspaceId": workspace_id, "deviceId": device_id, "writerId": marks.writer_id, "marks": marks.heads,
        }))
    }
}

/// A device identity as the apps store it: `{deviceId, publicKey, privateKey}`.
pub fn signing_identity(identity: &Value, expected_device_id: Option<&str>) -> Result<(String, SigningKey, Value)> {
    let device = identity["deviceId"].as_str().unwrap_or_default().to_owned();
    if device.is_empty() || expected_device_id.is_some_and(|expected| expected != device) {
        return Err(invalid("the stored device identity does not match this device"));
    }
    let key = signing_key_from_jwk(&identity["privateKey"])?;
    if canonical_key(&identity["publicKey"])? != canonical_key(&public_jwk(&key))? {
        return Err(invalid("the stored device identity keys do not match"));
    }
    Ok((device, key.clone(), public_jwk(&key)))
}

/// The webview-facing request surface. No request carries a signing key, a
/// roster key or an anchor: the native layer resolves those from its own
/// credential store and paired-device roster ([`RequestContext`]).
#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum ReplicaRequest {
    Status {},
    /// Join the signed-in account's workspace with this device's own identity.
    #[serde(rename_all = "camelCase")]
    Initialize { account_id: String, display_name: String },
    /// Apply paired and unpaired devices to the roster.
    #[serde(rename_all = "camelCase")]
    SyncRoster { host_display_name: String },
    /// Revoke a device in the account roster, paired here or not.
    #[serde(rename_all = "camelCase")]
    RevokeRosterDevice { device_id: String },
    /// Allow a revoked device again, here and in the account roster.
    #[serde(rename_all = "camelCase")]
    RestoreDevice { device_id: String, expected_revoked_at: String },
    #[serde(rename_all = "camelCase")]
    Frontier { peer_device_id: String },
    #[serde(rename_all = "camelCase")]
    Export {
        peer_device_id: String,
        stream_id: String,
        origin_device_id: String,
        from_seq: String,
        max_entries: usize,
        max_bytes: usize,
    },
    #[serde(rename_all = "camelCase")]
    Ingest { peer_device_id: String, entries: Vec<Value> },
    #[serde(rename_all = "camelCase")]
    Author { stream_id: String, event: Value },
    #[serde(rename_all = "camelCase")]
    AcceptTurn { peer_device_id: String, proposal: Value },
    #[serde(rename_all = "camelCase")]
    RunAdmission { conversation_id: String, turn_id: String },
    #[serde(rename_all = "camelCase")]
    ReserveRunAdmission { conversation_id: String, turn_id: String, executor_epoch: String, adapter_id: String, session_id: String },
    #[serde(rename_all = "camelCase")]
    PendingExecutorTurns { executor_epoch: String },
    #[serde(rename_all = "camelCase")]
    HasSpineNodes { conversation_id: String, node_ids: Vec<String> },
    #[serde(rename_all = "camelCase")]
    OutboxRead { turn_id: String },
    #[serde(rename_all = "camelCase")]
    OutboxReplace { previous: Option<Value>, next: Value },
    #[serde(rename_all = "camelCase")]
    OutboxAccept { previous: Value, entry: Value },
    #[serde(rename_all = "camelCase")]
    OutboxPending { executor_device_id: String },
    #[serde(rename_all = "camelCase")]
    Transcript { conversation_id: String },
    Projections {},
    #[serde(rename_all = "camelCase")]
    SpineHeads { conversation_id: String },
    /// Latest approval registers of one thread, or of every thread.
    #[serde(rename_all = "camelCase")]
    ApprovalRegisters { #[serde(default)] conversation_id: Option<String> },
    ProfileTemplates {},
    CloudProviders {},
    ModelConfigs {},
    DeviceRuntimeStates {},
    ProfileMaterialized {},
    #[serde(rename_all = "camelCase")]
    MarkProfileMaterialized { template_id: String },
    #[serde(rename_all = "camelCase")]
    ForgetProfileMaterialized { template_id: String },
    ProfileMigrationStatus {},
    CompleteProfileMigration {},
    #[serde(rename_all = "camelCase")]
    HasOwnEntry { stream_id: String, seq: String, digest: String },
    #[serde(rename_all = "camelCase")]
    ForkedOriginStreams { origin_device_id: String },
    Roster {},
}

/// A client's enrollment as the native layer stored it: its own identity and
/// the computers that accepted it.
pub struct ClientEnrollment {
    pub local: RosterSeed,
    pub computers: Vec<RosterSeed>,
}

pub struct RequestContext<'a> {
    pub database_path: Option<&'a Path>,
    /// This device's signing key, loaded natively. Never sent by the webview.
    pub signing_key: Option<&'a SigningKey>,
    pub marks: &'a dyn AuthoringMarks,
    pub client_enrollment: Option<&'a ClientEnrollment>,
    /// True for a desktop: the pairing authority that owns pairing trust and the roster sync.
    pub pairing_authority: bool,
    pub now_ms: u64,
}

fn roster(conn: &Connection) -> Result<Value> {
    let ws = workspace(conn)?;
    // `forked`: this device holds signed evidence of a fork the device has not retired.
    let mut statement = conn.prepare(&format!(
        "SELECT device_id, public_key_json, display_name, revoked, platform,
           EXISTS(SELECT 1 FROM replica_streams AS stream WHERE stream.workspace_id = ?1 AND {})
         FROM replica_roster WHERE workspace_id = ?1 ORDER BY device_id",
        open_fork_of("replica_roster.device_id"),
    ))?;
    let devices = statement
        .query_map(params![ws.id], |row| {
            Ok(json!({
                "deviceId": row.get::<_, String>(0)?,
                "signingPublicKey": serde_json::from_str::<Value>(&row.get::<_, String>(1)?).unwrap_or_default(),
                "displayName": row.get::<_, String>(2)?,
                "revoked": row.get::<_, i64>(3)? == 1,
                "platform": row.get::<_, Option<String>>(4)?,
                "forked": row.get::<_, bool>(5)?,
            }))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(Value::Array(devices))
}

fn to_value<T: Serialize>(value: &T) -> Result<Value> {
    serde_json::to_value(value).map_err(|_| invalid("serialize replica response"))
}

/// This writer's marks. Marks that belong to another writer mean this database
/// is an older copy from before a renewal, so authoring is blocked durably.
fn local_marks(conn: &Connection, context: &RequestContext<'_>) -> Result<BTreeMap<String, i64>> {
    let ws = workspace(conn)?;
    match context.marks.load(&ws.id, &ws.local_device_id).map_err(StoreError::Invalid)? {
        Some(marks) if marks.writer_id == ws.writer_id => Ok(marks.heads),
        Some(_) => {
            conn.execute("UPDATE replica_workspace SET authoring_blocked = 1 WHERE singleton = 1", [])?;
            Ok(BTreeMap::new())
        }
        None => Ok(BTreeMap::new()),
    }
}

/// Commit first (the caller's request already committed), then raise the
/// keychain marks to the durable authored heads. Marks never decrease.
fn raise_marks(conn: &Connection, context: &RequestContext<'_>, mut heads: BTreeMap<String, i64>) -> Result<()> {
    let ws = workspace(conn)?;
    let mut changed = false;
    for (stream, head) in authored_heads(conn)? {
        let mark = heads.entry(stream).or_insert(0);
        if head > *mark {
            *mark = head;
            changed = true;
        }
    }
    if changed {
        context.marks.store(&ws.id, &ws.local_device_id, &WriterMarks { writer_id: ws.writer_id, heads })
            .map_err(StoreError::Invalid)?;
    }
    Ok(())
}

fn signing_key<'a>(context: &RequestContext<'a>) -> Result<&'a SigningKey> {
    context.signing_key.ok_or_else(|| invalid("this device's signing key is unavailable"))
}

fn require_pairing_authority(context: &RequestContext<'_>) -> Result<()> {
    if context.pairing_authority { Ok(()) } else { Err(invalid("only the pairing authority, a desktop, can sync the roster")) }
}

pub fn execute(conn: &mut Connection, request: ReplicaRequest, context: &RequestContext<'_>) -> Result<Value> {
    match request {
        ReplicaRequest::Status {} => {
            if status(conn)?.is_some() {
                let marks = local_marks(conn, context)?;
                let _ = check_restore(conn, &marks);
            }
            to_value(&status(conn)?)
        }
        ReplicaRequest::Initialize { account_id, display_name } => {
            let key = signing_key(context)?;
            // A phone's identity and trusted keys come from its stored
            // enrollment; a desktop's from its database and paired devices.
            let (device_id, trusted) = match context.client_enrollment {
                Some(enrollment) => {
                    if canonical_key(&enrollment.local.signing_public_key)? != canonical_key(&public_jwk(key))? {
                        return Err(invalid("the stored device identity does not match its signing key"));
                    }
                    (enrollment.local.device_id.clone(), enrollment.computers.clone())
                }
                None if context.pairing_authority => {
                    let device: String = conn
                        .query_row("SELECT host_device_id FROM workspace_metadata WHERE singleton = 1", [], |row| row.get::<_, Option<String>>(0))?
                        .ok_or_else(|| invalid("this database has no host"))?;
                    (device, Vec::new())
                }
                None => return Err(invalid("this device is not enrolled")),
            };
            join(conn, key, &device_id, &account_id, &display_name, &trusted)?;
            // A restored or forked log is replaced before anything is written.
            let mut marks = local_marks(conn, context)?;
            if check_restore(conn, &marks).is_err() {
                let renewed = renew_writer(conn, key, &display_name, context.now_ms, |ws, writer| {
                    context.marks.store(ws, &device_id, &WriterMarks { writer_id: writer.to_owned(), heads: BTreeMap::new() })
                        .map_err(StoreError::Invalid)
                });
                match renewed {
                    Ok(turns) => eprintln!("[Assistant][Replicated history] This device's log was restored or forked. It continues in a new log ({turns} unsent messages kept)."),
                    Err(error) => {
                        // History stays readable; status reports that writing is blocked.
                        eprintln!("[Assistant][Replicated history] This device's log could not be replaced: {error}");
                        return to_value(&status(conn)?);
                    }
                }
                marks = BTreeMap::new();
            }
            enroll_self(conn, key, &display_name, context.now_ms)?;
            raise_marks(conn, context, marks)?;
            to_value(&status(conn)?)
        }
        ReplicaRequest::SyncRoster { host_display_name } => {
            require_pairing_authority(context)?;
            let key = signing_key(context)?;
            let marks = local_marks(conn, context)?;
            let report = sync_roster(conn, key, &marks, &host_display_name, context.now_ms)?;
            raise_marks(conn, context, marks)?;
            to_value(&report)
        }
        ReplicaRequest::RevokeRosterDevice { device_id } => {
            require_pairing_authority(context)?;
            let key = signing_key(context)?;
            let marks = local_marks(conn, context)?;
            let revoked = revoke_roster_device(conn, key, &marks, &device_id, context.now_ms)?;
            raise_marks(conn, context, marks)?;
            Ok(json!({"revoked": revoked}))
        }
        ReplicaRequest::RestoreDevice { device_id, expected_revoked_at } => {
            require_pairing_authority(context)?;
            let key = signing_key(context)?;
            // Before the first sign-in there is only the pairing to restore.
            let joined = status(conn)?.is_some();
            let marks = if joined { local_marks(conn, context)? } else { BTreeMap::new() };
            let restored = restore_device(conn, key, &marks, &device_id, &expected_revoked_at, context.now_ms)?;
            if joined {
                raise_marks(conn, context, marks)?;
            }
            Ok(json!({"restored": restored}))
        }
        ReplicaRequest::Frontier { peer_device_id } => to_value(&frontier(conn, &peer_device_id)?),
        ReplicaRequest::Export { peer_device_id, stream_id, origin_device_id, from_seq, max_entries, max_bytes } => {
            let from_seq = from_seq.parse::<i64>().map_err(|_| invalid("replication range is malformed"))?;
            to_value(&export(conn, &peer_device_id, &stream_id, &origin_device_id, from_seq, max_entries, max_bytes)?)
        }
        ReplicaRequest::Ingest { peer_device_id, entries } => {
            let ws = workspace(conn)?;
            if peer_device_id == ws.local_device_id {
                // Local writes go through Author, which signs and raises marks.
                return Err(StoreError::Unauthorized);
            }
            to_value(&ingest(conn, &peer_device_id, &entries)?)
        }
        ReplicaRequest::Author { stream_id, event } => {
            let key = signing_key(context)?;
            let marks = local_marks(conn, context)?;
            let (entry, outcome) = author(conn, key, &marks, &stream_id, event, context.now_ms)?;
            raise_marks(conn, context, marks)?;
            Ok(json!({"entry": entry, "outcome": to_value(&outcome)?}))
        }
        ReplicaRequest::AcceptTurn { peer_device_id, proposal } => {
            let key = signing_key(context)?;
            let marks = local_marks(conn, context)?;
            let (result, outcome) = accept_turn(conn, key, &marks, &peer_device_id, &proposal, context.now_ms)?;
            if outcome.is_some() {
                raise_marks(conn, context, marks)?;
            }
            Ok(result)
        }
        ReplicaRequest::RunAdmission { conversation_id, turn_id } => {
            require_pairing_authority(context)?;
            run_admission(conn, &conversation_id, &turn_id)
        }
        ReplicaRequest::ReserveRunAdmission { conversation_id, turn_id, executor_epoch, adapter_id, session_id } => {
            require_pairing_authority(context)?;
            reserve_run_admission(conn, &conversation_id, &turn_id, &executor_epoch, &adapter_id, &session_id)
        }
        ReplicaRequest::PendingExecutorTurns { executor_epoch } => {
            require_pairing_authority(context)?;
            to_value(&pending_executor_turns(conn, &executor_epoch)?)
        }
        ReplicaRequest::HasSpineNodes { conversation_id, node_ids } => {
            to_value(&has_spine_nodes(conn, &conversation_id, &node_ids)?)
        }
        ReplicaRequest::OutboxRead { turn_id } => to_value(&outbox_read(conn, &turn_id)?),
        ReplicaRequest::OutboxReplace { previous, next } => to_value(&outbox_replace(conn, previous.as_ref(), &next)?),
        ReplicaRequest::OutboxAccept { previous, entry } => to_value(&outbox_accept(conn, &previous, &entry)?),
        ReplicaRequest::OutboxPending { executor_device_id } => to_value(&outbox_pending(conn, &executor_device_id)?),
        ReplicaRequest::Transcript { conversation_id } => {
            let ws = workspace(conn)?;
            to_value(&transcript(conn, &ws.local_device_id, &conversation_id)?)
        }
        ReplicaRequest::Projections {} => to_value(&projections(conn)?),
        ReplicaRequest::SpineHeads { conversation_id } => to_value(&spine_heads(conn, &conversation_id)?),
        ReplicaRequest::ApprovalRegisters { conversation_id } => to_value(&approval_registers(conn, conversation_id.as_deref())?),
        ReplicaRequest::CloudProviders {} => {
            let ws = workspace(conn)?;
            let mut statement = conn.prepare("SELECT event_json FROM replica_cloud_providers WHERE workspace_id = ?1 ORDER BY provider_id")?;
            let rows = statement.query_map(params![ws.id], |row| row.get::<_, String>(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
            let values = rows.into_iter().map(|row| serde_json::from_str::<Value>(&row).map_err(|_| invalid("invalid cloud provider projection"))).collect::<Result<Vec<_>>>()?;
            Ok(Value::Array(values))
        }
        ReplicaRequest::ModelConfigs {} => {
            let ws = workspace(conn)?;
            let mut statement = conn.prepare("SELECT event_json FROM replica_model_configs WHERE workspace_id = ?1 ORDER BY config_id")?;
            let rows = statement.query_map(params![ws.id], |row| row.get::<_, String>(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
            let values = rows.into_iter().map(|row| serde_json::from_str::<Value>(&row).map_err(|_| invalid("invalid model config projection"))).collect::<Result<Vec<_>>>()?;
            Ok(Value::Array(values))
        }
        ReplicaRequest::DeviceRuntimeStates {} => {
            let ws = workspace(conn)?;
            let mut statement = conn.prepare(
                "SELECT event_json FROM replica_device_runtime_states
                  JOIN replica_roster USING(workspace_id, device_id)
                 WHERE workspace_id = ?1 AND revoked = 0 ORDER BY device_id",
            )?;
            let rows = statement.query_map(params![ws.id], |row| row.get::<_, String>(0))?;
            let events = rows.map(|row| {
                serde_json::from_str(&row?).map_err(|_| invalid("invalid device runtime state projection"))
            }).collect::<Result<Vec<Value>>>()?;
            Ok(Value::Array(events))
        }
        ReplicaRequest::ProfileTemplates {} => {
            let ws = workspace(conn)?;
            let mut statement = conn.prepare("SELECT event_json FROM replica_profile_templates WHERE workspace_id = ?1 ORDER BY template_id")?;
            let rows = statement.query_map(params![ws.id], |row| row.get::<_, String>(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
            let values = rows.into_iter().map(|row| serde_json::from_str::<Value>(&row).map_err(|_| invalid("invalid profile template projection"))).collect::<Result<Vec<_>>>()?;
            Ok(Value::Array(values))
        }
        ReplicaRequest::ProfileMaterialized {} => {
            let ws = workspace(conn)?;
            let mut statement = conn.prepare("SELECT template_id FROM replica_profile_materialized WHERE workspace_id = ?1 AND device_id = ?2 ORDER BY template_id")?;
            let rows = statement.query_map(params![ws.id, ws.local_device_id], |row| row.get::<_, String>(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
            Ok(json!(rows))
        }
        ReplicaRequest::MarkProfileMaterialized { template_id } => {
            let ws = workspace(conn)?;
            conn.execute("INSERT OR IGNORE INTO replica_profile_materialized VALUES (?1, ?2, ?3)", params![ws.id, ws.local_device_id, template_id])?;
            Ok(Value::Null)
        }
        ReplicaRequest::ForgetProfileMaterialized { template_id } => {
            let ws = workspace(conn)?;
            conn.execute("DELETE FROM replica_profile_materialized WHERE workspace_id = ?1 AND device_id = ?2 AND template_id = ?3", params![ws.id, ws.local_device_id, template_id])?;
            Ok(Value::Null)
        }
        ReplicaRequest::ProfileMigrationStatus {} => {
            let ws = workspace(conn)?;
            let exists: bool = conn.query_row("SELECT EXISTS(SELECT 1 FROM replica_profile_migration WHERE workspace_id = ?1 AND device_id = ?2)", params![ws.id, ws.local_device_id], |row| row.get(0))?;
            Ok(json!(exists))
        }
        ReplicaRequest::CompleteProfileMigration {} => {
            let ws = workspace(conn)?;
            conn.execute("INSERT OR IGNORE INTO replica_profile_migration VALUES (?1, ?2)", params![ws.id, ws.local_device_id])?;
            Ok(Value::Null)
        }
        ReplicaRequest::HasOwnEntry { stream_id, seq, digest } => {
            let seq = seq.parse::<i64>().map_err(|_| invalid("entry sequence is malformed"))?;
            to_value(&has_own_entry(conn, &stream_id, seq, &digest)?)
        }
        ReplicaRequest::ForkedOriginStreams { origin_device_id } => {
            to_value(&forked_origin_streams(conn, &origin_device_id)?)
        }
        ReplicaRequest::Roster {} => roster(conn),
    }
}


#[path = "replica_runs.rs"]
mod runs;
pub(crate) use runs::RUN_SCHEMA;
pub use runs::{pending_executor_turns, reserve_run_admission, run_admission};

#[cfg(test)]
#[path = "replica_store_tests.rs"]
mod tests;
