//! Avatar profile ids that are retired and never come back.
//!
//! A retired id is gone from every layer: its threads and task threads are
//! purged, sync neither advertises, serves nor accepts them, a template with
//! that id is never projected, and nothing can author into them again. The
//! schema version that first purges an id is at most `CURRENT_SCHEMA_VERSION`,
//! so a binary that still knows the id refuses the database it would revive it in.
//!
//! The same list is kept in `packages/core/src/conversation/profileLifecycle.ts`
//! and `apps/desktop/src-tauri/src/hermes_companion.py`; a contract test keeps
//! the three equal. ARCHITECTURE.md describes how to retire or rename a profile.

use rusqlite::{params, Connection, Transaction};

/// A retired profile id, the profile that replaced it, and the schema version that purged it.
pub struct RetiredProfile {
    pub id: &'static str,
    pub replaced_by: &'static str,
    pub retired_at_schema: usize,
}

pub const RETIRED_PROFILES: &[RetiredProfile] = &[RetiredProfile {
    id: "assistant-teto",
    replaced_by: "assistant-companion",
    retired_at_schema: 22,
}];

pub fn is_retired_profile(id: &str) -> bool {
    RETIRED_PROFILES.iter().any(|profile| profile.id == id)
}

/// The profile's own conversation or a task thread under it, at any depth.
pub fn is_retired_conversation(conversation_id: &str) -> bool {
    let root = conversation_id.split(":task:").next().unwrap_or(conversation_id);
    is_retired_profile(root)
}

pub fn is_retired_stream(stream_id: &str) -> bool {
    stream_id.strip_prefix("thread:").is_some_and(is_retired_conversation)
}

/// Delete everything this database holds for retired profiles. Idempotent;
/// runs on every open, so data a peer delivered before this build is gone too.
pub(crate) fn purge(connection: &mut Connection) -> rusqlite::Result<()> {
    let transaction = connection.transaction()?;
    for profile in RETIRED_PROFILES {
        purge_profile(&transaction, profile.id)?;
    }
    transaction.commit()
}

fn purge_profile(tx: &Transaction<'_>, id: &str) -> rusqlite::Result<()> {
    let task_prefix = format!("{id}:task:");
    // `conversation_id = ?1 OR substr(...) = ?2` matches exactly, unlike LIKE.
    let conversation = "(conversation_id = ?1 OR substr(conversation_id, 1, length(?2)) = ?2)";
    let stream = "(stream_id = 'thread:' || ?1 OR substr(stream_id, 1, length('thread:' || ?2)) = 'thread:' || ?2)";
    let statements = [
        format!("DELETE FROM replica_entries WHERE {stream}"),
        format!("DELETE FROM replica_streams WHERE {stream}"),
        format!("DELETE FROM replica_revocation_cuts WHERE {stream}"),
        format!("DELETE FROM replica_projections WHERE {conversation}"),
        "DELETE FROM replica_turn_outbox WHERE json_valid(intent_json)
           AND (json_extract(intent_json, '$.turn.conversationId') = ?1
             OR substr(json_extract(intent_json, '$.turn.conversationId'), 1, length(?2)) = ?2)".to_owned(),
        format!("DELETE FROM conversation_harness_sessions WHERE {conversation}"),
        format!("DELETE FROM executor_runs WHERE {conversation}"),
        format!("DELETE FROM assistant_harness_lineage WHERE {conversation}"),
        format!("DELETE FROM assistant_compaction_checkpoints WHERE {conversation}"),
        format!("DELETE FROM client_workspace_drafts WHERE {conversation}"),
        format!("DELETE FROM client_workspace_signed_outbox WHERE {conversation}"),
        "DELETE FROM replica_profile_templates WHERE template_id = ?1 AND length(?2) > 0".to_owned(),
        "DELETE FROM replica_profile_materialized WHERE template_id = ?1 AND length(?2) > 0".to_owned(),
    ];
    for statement in statements {
        let table = statement.split_whitespace().nth(2).unwrap_or_default();
        if crate::table_exists(tx, table)? {
            tx.execute(&statement, params![id, task_prefix])?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn retires_the_profile_its_task_threads_and_nothing_else() {
        assert!(is_retired_conversation("assistant-teto"));
        assert!(is_retired_conversation("assistant-teto:task:abc:task:def"));
        assert!(is_retired_stream("thread:assistant-teto:task:abc"));
        assert!(!is_retired_conversation("assistant-companion"));
        assert!(!is_retired_conversation("assistant-teto-copy"));
        assert!(!is_retired_stream("profiles"));
        assert!(!is_retired_stream("assistant-teto"));
    }

    #[test]
    fn every_retired_id_names_a_live_successor_and_a_schema_that_refuses_older_binaries() {
        for profile in RETIRED_PROFILES {
            assert!(!is_retired_profile(profile.replaced_by));
            assert!(profile.retired_at_schema <= crate::CURRENT_SCHEMA_VERSION);
        }
    }
}
