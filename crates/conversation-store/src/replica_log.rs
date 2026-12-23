//! Durable origin chains. The caller supplies a trusted roster key and authorizes
//! the workspace and stream before opening a log transaction.

use std::collections::BTreeMap;

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use p256::ecdsa::{signature::Verifier, Signature, VerifyingKey};
use rusqlite::{params, Connection, Transaction};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

pub(crate) const SCHEMA: &str = "
    CREATE TABLE IF NOT EXISTS replica_entries (
      workspace_id TEXT NOT NULL,
      stream_id TEXT NOT NULL,
      origin_id TEXT NOT NULL,
      origin_seq INTEGER NOT NULL CHECK(origin_seq > 0),
      digest TEXT NOT NULL,
      previous_digest TEXT,
      entry_json TEXT NOT NULL,
      PRIMARY KEY(workspace_id, stream_id, origin_id, origin_seq, digest)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS replica_streams (
      workspace_id TEXT NOT NULL,
      stream_id TEXT NOT NULL,
      origin_id TEXT NOT NULL,
      head_seq INTEGER NOT NULL,
      head_digest TEXT,
      equivocation_seq INTEGER,
      PRIMARY KEY(workspace_id, stream_id, origin_id)
    ) WITHOUT ROWID;
";

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReplicaEntry {
    contract: String,
    account_workspace_id: String,
    stream_id: String,
    origin_device_id: String,
    origin_seq: String,
    prev_digest: Option<String>,
    hlc: Clock,
    event: Value,
    signature: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Clock {
    wall_ms: u64,
    counter: u16,
    device_id: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Frontier {
    #[serde(serialize_with = "serialize_sequence")]
    pub head_seq: i64,
    pub head_digest: Option<String>,
    #[serde(serialize_with = "serialize_optional_sequence")]
    pub equivocation_seq: Option<i64>,
}

fn serialize_sequence<S: serde::Serializer>(seq: &i64, serializer: S) -> Result<S::Ok, S::Error> {
    serializer.serialize_str(&seq.to_string())
}

fn serialize_optional_sequence<S: serde::Serializer>(
    seq: &Option<i64>,
    serializer: S,
) -> Result<S::Ok, S::Error> {
    seq.map(|seq| seq.to_string()).serialize(serializer)
}

#[derive(Debug)]
pub enum LogError {
    Schema,
    BadSignature,
    ChainMismatch,
    PageTooSmall,
    Sqlite(rusqlite::Error),
}

impl From<rusqlite::Error> for LogError {
    fn from(error: rusqlite::Error) -> Self {
        Self::Sqlite(error)
    }
}

pub struct Log<'a> {
    pub workspace_id: &'a str,
    pub stream_id: &'a str,
    pub origin_id: &'a str,
}

impl Log<'_> {
    /// Read the contiguous unambiguous prefix and the first equivocation, if present.
    pub fn frontier(&self, conn: &Connection) -> rusqlite::Result<Frontier> {
        use rusqlite::OptionalExtension;
        Ok(conn
            .query_row(
                "SELECT head_seq, head_digest, equivocation_seq FROM replica_streams
             WHERE workspace_id = ?1 AND stream_id = ?2 AND origin_id = ?3",
                params![self.workspace_id, self.stream_id, self.origin_id],
                |row| {
                    Ok(Frontier {
                        head_seq: row.get(0)?,
                        head_digest: row.get(1)?,
                        equivocation_seq: row.get(2)?,
                    })
                },
            )
            .optional()?
            .unwrap_or_default())
    }

    /// Export one page after the peer's agreeing frontier. Quarantined entries
    /// are retained locally and excluded from relay.
    pub fn export_missing(
        &self,
        conn: &Connection,
        peer: &Frontier,
        max_entries: usize,
        max_bytes: usize,
    ) -> Result<(Vec<ReplicaEntry>, bool), LogError> {
        if max_entries == 0 || max_bytes == 0 {
            return Err(LogError::PageTooSmall);
        }
        let local = self.frontier(conn)?;
        if peer.head_seq < 0 || peer.head_seq > local.head_seq {
            return Err(LogError::ChainMismatch);
        }
        let expected = if peer.head_seq == 0 {
            None
        } else {
            Some(conn.query_row(
                "SELECT digest FROM replica_entries
                 WHERE workspace_id = ?1 AND stream_id = ?2 AND origin_id = ?3 AND origin_seq = ?4",
                params![
                    self.workspace_id,
                    self.stream_id,
                    self.origin_id,
                    peer.head_seq
                ],
                |row| row.get::<_, String>(0),
            )?)
        };
        if expected != peer.head_digest {
            return Err(LogError::ChainMismatch);
        }
        let mut stmt = conn.prepare(
            "SELECT entry_json FROM replica_entries
             WHERE workspace_id = ?1 AND stream_id = ?2 AND origin_id = ?3
               AND origin_seq > ?4 AND origin_seq <= ?5
             ORDER BY origin_seq LIMIT ?6",
        )?;
        let rows = stmt.query_map(
            params![
                self.workspace_id,
                self.stream_id,
                self.origin_id,
                peer.head_seq,
                local.head_seq,
                max_entries.min(250) as i64
            ],
            |row| row.get::<_, String>(0),
        )?;
        let mut page = Vec::new();
        let budget = max_bytes.min(262_144);
        let mut bytes = 2; // Array brackets.
        for row in rows {
            let value = serde_json::from_str(&row?).map_err(|_| LogError::Schema)?;
            let mut canonical = String::new();
            write_canonical(&value, &mut canonical)?;
            bytes += canonical.len() + usize::from(!page.is_empty());
            if bytes > budget && !page.is_empty() {
                break;
            }
            page.push(serde_json::from_value(value).map_err(|_| LogError::Schema)?);
            if bytes >= budget {
                break;
            }
        }
        let complete = peer.head_seq + page.len() as i64 == local.head_seq;
        Ok((page, complete))
    }

    /// Verify and ingest one origin's page. Entries may be reordered within the
    /// batch. A chain gap rolls back the batch. The caller owns the transaction
    /// and must commit before acknowledging the returned frontier.
    pub fn ingest_batch(
        &self,
        transaction: &mut Transaction<'_>,
        key: &VerifyingKey,
        entries: &[ReplicaEntry],
    ) -> Result<Frontier, LogError> {
        if entries.len() > 250 {
            return Err(LogError::Schema);
        }
        if entries.is_empty() {
            return Ok(self.frontier(transaction)?);
        }
        let mut verified = BTreeMap::new();
        for entry in entries {
            let (seq, digest) = self.verify(key, entry)?;
            verified.insert((seq, digest), entry);
        }
        let savepoint = transaction.savepoint()?;
        let mut frontier = self.frontier(&savepoint)?;
        for ((seq, digest), entry) in verified {
            let mut lookup = savepoint.prepare_cached(
                "SELECT digest FROM replica_entries
                 WHERE workspace_id = ?1 AND stream_id = ?2 AND origin_id = ?3 AND origin_seq = ?4",
            )?;
            let prior = if seq == 1 {
                Vec::new()
            } else {
                lookup
                    .query_map(
                        params![self.workspace_id, self.stream_id, self.origin_id, seq - 1],
                        |row| row.get::<_, String>(0),
                    )?
                    .collect::<rusqlite::Result<Vec<_>>>()?
            };
            match (seq, &entry.prev_digest) {
                (1, None) => {}
                (2.., Some(previous)) if prior.contains(previous) => {}
                _ => return Err(LogError::ChainMismatch),
            }
            let at_seq = lookup
                .query_map(
                    params![self.workspace_id, self.stream_id, self.origin_id, seq],
                    |row| row.get::<_, String>(0),
                )?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            if at_seq.contains(&digest) {
                continue;
            }
            if !at_seq.is_empty() && frontier.equivocation_seq.is_none_or(|fork| seq < fork) {
                frontier.equivocation_seq = Some(seq);
                frontier.head_seq = seq - 1;
                frontier.head_digest = prior.into_iter().next();
            }
            if frontier.equivocation_seq.is_none() {
                frontier.head_seq = seq;
                frontier.head_digest = Some(digest.clone());
            }
            savepoint.execute(
                "INSERT INTO replica_entries VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                params![
                    self.workspace_id,
                    self.stream_id,
                    self.origin_id,
                    seq,
                    digest,
                    entry.prev_digest,
                    serde_json::to_string(entry).map_err(|_| LogError::Schema)?
                ],
            )?;
        }
        savepoint.execute(
            "INSERT INTO replica_streams VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT(workspace_id, stream_id, origin_id) DO UPDATE SET
             head_seq = excluded.head_seq, head_digest = excluded.head_digest,
             equivocation_seq = excluded.equivocation_seq",
            params![
                self.workspace_id,
                self.stream_id,
                self.origin_id,
                frontier.head_seq,
                frontier.head_digest,
                frontier.equivocation_seq
            ],
        )?;
        savepoint.commit()?;
        Ok(frontier)
    }

    fn verify(&self, key: &VerifyingKey, entry: &ReplicaEntry) -> Result<(i64, String), LogError> {
        let seq = entry
            .origin_seq
            .parse::<i64>()
            .map_err(|_| LogError::Schema)?;
        if seq <= 0
            || seq.to_string() != entry.origin_seq
            || entry.contract != "assistant.replica-entry/1"
            || entry.account_workspace_id != self.workspace_id
            || entry.origin_device_id != self.origin_id
            || entry.stream_id != self.stream_id
            || !valid_id(&entry.account_workspace_id)
            || !valid_id(&entry.origin_device_id)
            || entry.hlc.device_id != entry.origin_device_id
            || entry.hlc.wall_ms > 8_640_000_000_000_000
            || !event_matches_stream(&entry.event, self.stream_id)
        {
            return Err(LogError::Schema);
        }
        let bytes = signing_bytes(entry)?;
        if bytes.len() > super::MAX_RECORD_BYTES {
            return Err(LogError::Schema);
        }
        let signature_bytes = URL_SAFE_NO_PAD
            .decode(&entry.signature)
            .map_err(|_| LogError::BadSignature)?;
        let signature =
            Signature::from_slice(&signature_bytes).map_err(|_| LogError::BadSignature)?;
        key.verify(bytes.as_bytes(), &signature)
            .map_err(|_| LogError::BadSignature)?;
        Ok((seq, format!("{:x}", Sha256::digest(bytes.as_bytes()))))
    }
}

pub(crate) fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.encode_utf16().count() <= 128
}

/// Profile templates: account-wide, replicated to every device.
pub(crate) const PROFILE_STREAM: &str = "profiles";
/// Roster events, the only ones the account stream carries.
pub(crate) const ACCOUNT_KINDS: &[&str] = &["roster_add", "roster_revoke", "roster_restore", "roster_rename", "writer_retired"];
const PROFILE_KINDS: &[&str] = &[
    "profile_template_put", "profile_template_imported", "profile_template_removed",
    "model_config_put", "model_config_removed", "device_runtime_state",
];

/// Sealed cloud credentials. Not the frozen account stream.
pub(crate) const PROVIDER_STREAM: &str = "providers";
const PROVIDER_KINDS: &[&str] = &["cloud_provider_put", "cloud_provider_removed"];

/// Thread kinds this build applies. They must name the stream's own thread.
const THREAD_KINDS: &[&str] = &[
    "turn",
    "reply_revision",
    "run_state",
    "approval_state",
    "conversation_meta",
    "task_started",
    "message_removed",
];

/// Whether this build writes `kind` into `stream`. Entries from peers are not
/// held to this: unknown kinds are stored and skipped, never authored.
pub fn is_authored_kind(stream: &str, kind: &str) -> bool {
    if stream == "account" {
        ACCOUNT_KINDS.contains(&kind)
    } else if stream == PROFILE_STREAM {
        PROFILE_KINDS.contains(&kind)
    } else if stream == PROVIDER_STREAM {
        PROVIDER_KINDS.contains(&kind)
    } else {
        stream.starts_with("thread:") && (THREAD_KINDS.contains(&kind))
    }
}

/// A stream id for the thread `thread_id`: `<agentId>` is an agent's main
/// thread and `<agentId>:task:<taskId>` one of its tasks.
pub fn thread_stream(thread_id: &str) -> String {
    format!("thread:{thread_id}")
}

/// An entry that is signed and well formed is stored even
/// when its kind is unknown, so one origin's chain never stalls on a feature a
/// device does not have yet. Only the structure the log relies on is checked.
fn event_matches_stream(event: &Value, stream: &str) -> bool {
    let Some(kind) = event["kind"].as_str().filter(|kind| !kind.is_empty()) else {
        return false;
    };
    if stream == "account" {
        return true;
    }
    if stream == PROFILE_STREAM {
        return PROFILE_KINDS.contains(&kind) || !(THREAD_KINDS.contains(&kind) || ACCOUNT_KINDS.contains(&kind) || PROVIDER_KINDS.contains(&kind));
    }
    if stream == PROVIDER_STREAM {
        return PROVIDER_KINDS.contains(&kind)
            || !(THREAD_KINDS.contains(&kind)
                || PROFILE_KINDS.contains(&kind)
                || ACCOUNT_KINDS.contains(&kind));
    }
    stream.strip_prefix("thread:").is_some_and(|thread| {
        valid_id(thread)
            && (!THREAD_KINDS.contains(&kind) || event["conversationId"].as_str() == Some(thread))
            && !PROFILE_KINDS.contains(&kind)
            && !PROVIDER_KINDS.contains(&kind)
    })
}

/// The bytes signed by an origin and hashed for the next entry's previous digest.
pub fn signing_bytes(entry: &ReplicaEntry) -> Result<String, LogError> {
    let mut value = serde_json::to_value(entry).map_err(|_| LogError::Schema)?;
    value
        .as_object_mut()
        .ok_or(LogError::Schema)?
        .remove("signature");
    let mut output = String::new();
    write_canonical(&value, &mut output)?;
    Ok(output)
}

pub(crate) fn write_canonical(value: &Value, output: &mut String) -> Result<(), LogError> {
    match value {
        Value::Array(items) => {
            output.push('[');
            for (index, item) in items.iter().enumerate() {
                if index > 0 {
                    output.push(',');
                }
                write_canonical(item, output)?;
            }
            output.push(']');
        }
        Value::Object(object) => {
            let mut fields: Vec<_> = object.iter().collect();
            fields.sort_by(|(left, _), (right, _)| left.encode_utf16().cmp(right.encode_utf16()));
            output.push('{');
            for (index, (key, item)) in fields.into_iter().enumerate() {
                if index > 0 {
                    output.push(',');
                }
                output.push_str(&serde_json::to_string(key).map_err(|_| LogError::Schema)?);
                output.push(':');
                write_canonical(item, output)?;
            }
            output.push('}');
        }
        Value::Number(number) => {
            let number = number.as_f64().ok_or(LogError::Schema)?;
            output.push_str(ryu_js::Buffer::new().format_finite(number));
        }
        scalar => output.push_str(&scalar.to_string()),
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use p256::ecdsa::{signature::Signer, SigningKey};

    const LOG: Log<'static> = Log {
        workspace_id: "workspace",
        stream_id: "account",
        origin_id: "device",
    };

    fn signed_entry(key: &SigningKey, seq: i64, prior: Option<String>, name: &str) -> ReplicaEntry {
        let mut entry = ReplicaEntry {
            contract: "assistant.replica-entry/1".into(),
            account_workspace_id: LOG.workspace_id.into(),
            stream_id: LOG.stream_id.into(),
            origin_device_id: LOG.origin_id.into(),
            origin_seq: seq.to_string(),
            prev_digest: prior,
            hlc: Clock {
                wall_ms: 42,
                counter: seq as u16,
                device_id: LOG.origin_id.into(),
            },
            event: serde_json::json!({"kind": "roster_rename", "displayName": name, "deviceId": "device"}),
            signature: String::new(),
        };
        let bytes = signing_bytes(&entry).unwrap();
        let signature: Signature = key.sign(bytes.as_bytes());
        entry.signature = URL_SAFE_NO_PAD.encode(signature.to_bytes());
        entry
    }

    fn apply(
        db: &mut Connection,
        key: &SigningKey,
        page: &[ReplicaEntry],
    ) -> Result<Frontier, LogError> {
        let mut tx = db.transaction()?;
        let frontier = LOG.ingest_batch(&mut tx, key.verifying_key(), page)?;
        tx.commit()?;
        Ok(frontier)
    }

    #[test]
    fn exports_a_maximum_size_entry_alone_and_resumes_after_it() {
        let key = SigningKey::from_slice(&[1; 32]).unwrap();
        let overhead = signing_bytes(&signed_entry(&key, 1, None, ""))
            .unwrap()
            .len();
        let name = "a".repeat(super::super::MAX_RECORD_BYTES - overhead);
        let first = signed_entry(&key, 1, None, &name);
        let (_, digest) = LOG.verify(key.verifying_key(), &first).unwrap();
        let second = signed_entry(&key, 2, Some(digest.clone()), "Second");
        let mut db = Connection::open_in_memory().unwrap();
        db.execute_batch(SCHEMA).unwrap();
        apply(&mut db, &key, &[first.clone(), second]).unwrap();

        let (page, complete) = LOG
            .export_missing(&db, &Frontier::default(), 250, 262_144)
            .unwrap();
        assert_eq!(page.len(), 1);
        assert_eq!(page[0].signature, first.signature);
        assert!(!complete);

        let peer = Frontier {
            head_seq: 1,
            head_digest: Some(digest),
            equivocation_seq: None,
        };
        let (page, complete) = LOG.export_missing(&db, &peer, 250, 262_144).unwrap();
        assert_eq!(page.len(), 1);
        assert_eq!(page[0].origin_seq, "2");
        assert!(complete);
    }

    #[test]
    fn exports_only_the_contiguous_agreeing_prefix_and_retains_both_forks() {
        let key = SigningKey::from_slice(&[1; 32]).unwrap();
        let first = signed_entry(&key, 1, None, "First");
        let (_, digest) = LOG.verify(key.verifying_key(), &first).unwrap();
        let second = signed_entry(&key, 2, Some(digest.clone()), "Second");
        let fork = signed_entry(&key, 2, Some(digest.clone()), "Alternative");
        let mut left = Connection::open_in_memory().unwrap();
        let mut right = Connection::open_in_memory().unwrap();
        for db in [&mut left, &mut right] {
            db.execute_batch(SCHEMA).unwrap();
        }
        assert!(matches!(
            apply(&mut left, &key, std::slice::from_ref(&second)),
            Err(LogError::ChainMismatch)
        ));
        apply(
            &mut left,
            &key,
            &[second.clone(), first.clone(), first.clone()],
        )
        .unwrap();
        let (page, complete) = LOG
            .export_missing(&left, &Frontier::default(), 250, 262_144)
            .unwrap();
        assert!(complete);
        assert_eq!(page.len(), 2);
        let mut tampered = second.clone();
        tampered.event["displayName"] = serde_json::json!("Modified");
        assert!(matches!(
            apply(&mut right, &key, &[first.clone(), tampered]),
            Err(LogError::BadSignature)
        ));
        assert_eq!(LOG.frontier(&right).unwrap(), Frontier::default());
        apply(&mut right, &key, &[fork.clone(), first]).unwrap();
        let left_head = apply(&mut left, &key, &[fork]).unwrap();
        let right_head = apply(&mut right, &key, &page).unwrap();
        assert_eq!(left_head, right_head);
        assert_eq!(
            left_head,
            Frontier {
                head_seq: 1,
                head_digest: Some(digest),
                equivocation_seq: Some(2),
            }
        );
        for db in [&left, &right] {
            let (page, complete) = LOG
                .export_missing(db, &Frontier::default(), 250, 262_144)
                .unwrap();
            assert!(complete);
            assert_eq!(page.len(), 1);
            let evidence: i64 = db
                .query_row(
                    "SELECT COUNT(*) FROM replica_entries WHERE origin_seq = 2",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(evidence, 2);
        }
    }
}
