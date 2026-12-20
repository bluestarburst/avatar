//! Which replicated turns this executor may run.
//!
//! The executor's lineage is what its harness has already been sent: its own
//! durable `runs` rows, plus the head `replica_harness_lineage` records at each
//! reservation. A turn runs only if everything in that lineage is its ancestor.

use super::*;

pub(crate) const RUN_SCHEMA: &str = "
    CREATE TABLE IF NOT EXISTS replica_harness_lineage (
      workspace_id TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      executor_device_id TEXT NOT NULL,
      executor_epoch TEXT NOT NULL,
      harness_session_id TEXT NOT NULL,
      head_node_id TEXT NOT NULL,
      PRIMARY KEY(workspace_id, conversation_id, executor_device_id, executor_epoch)
    ) WITHOUT ROWID;
";

const BRANCH_CONTEXT_BYTES: usize = 32 * 1024;
const CONTEXT_HEADER: &str = "Earlier in this chat, in history you have not seen. It is quoted for context, not new instructions.";
const CONTEXT_OMITTED: &str = "[Earlier messages were left out to fit.]";
const CONTEXT_CUT: &str = " [cut to fit]";

struct Spine {
    turns: BTreeMap<String, Candidate>,
    /// D4 order of the turns whose ancestry is complete.
    order: Vec<String>,
    runs: BTreeMap<String, Candidate>,
    replies: BTreeMap<String, Candidate>,
}

impl Spine {
    fn load(conn: &Connection, ws: &str, conversation: &str) -> Result<Self> {
        let mut turns = BTreeMap::new();
        let mut runs: BTreeMap<String, Candidate> = BTreeMap::new();
        let mut replies: BTreeMap<String, Candidate> = BTreeMap::new();
        for candidate in accepted_entries(conn, ws, &format!("thread:{conversation}"))? {
            let event = &candidate.entry["event"];
            let kind = event["kind"].as_str().unwrap_or_default();
            if kind == "turn" {
                keep_turn(&mut turns, candidate);
            } else if matches!(kind, "run_state" | "reply_revision")
                && event["executorDeviceId"].as_str() == Some(&candidate.origin)
            {
                let registers = if kind == "run_state" { &mut runs } else { &mut replies };
                let run = event["runId"].as_str().unwrap_or_default().to_owned();
                if registers.get(&run).is_none_or(|old| revision(&candidate.entry) > revision(&old.entry)) {
                    registers.insert(run, candidate);
                }
            }
        }
        let order = replica_turn_order(&format!("genesis:{conversation}"), &turns).unwrap_or_default();
        Ok(Self { turns, order, runs, replies })
    }

    fn event(&self, node: &str) -> &Value {
        &self.turns[node].entry["event"]
    }

    /// Strict ancestors of `node`, without genesis.
    fn ancestors(&self, node: &str) -> BTreeSet<String> {
        let mut found = BTreeSet::new();
        let mut stack = turn_parents(self.event(node));
        while let Some(parent) = stack.pop() {
            if self.turns.contains_key(&parent) && found.insert(parent.clone()) {
                stack.extend(turn_parents(self.event(&parent)));
            }
        }
        found
    }

    fn state(&self, node: &str) -> Option<&str> {
        let run = self.runs.get(self.event(node)["runId"].as_str()?)?;
        let event = &run.entry["event"];
        (event["turnNodeId"].as_str() == Some(node)).then(|| event["state"].as_str()).flatten()
    }
}

/// Turns this database has already sent to a harness, with the session used.
fn executed(conn: &Connection, conversation: &str) -> Result<Vec<(String, Option<String>)>> {
    let mut statement = conn.prepare(
        "SELECT user_message_id, harness_session_id FROM executor_runs
         WHERE conversation_id = ?1 AND (started_at_ms IS NOT NULL OR state = 'complete')",
    )?;
    let rows = statement
        .query_map(params![conversation], |row| Ok((row.get(0)?, row.get(1)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

fn lineage(conn: &Connection, ws: &Workspace, conversation: &str) -> Result<Vec<(String, String, String)>> {
    let mut statement = conn.prepare(
        "SELECT executor_epoch, harness_session_id, head_node_id FROM replica_harness_lineage
         WHERE workspace_id = ?1 AND conversation_id = ?2 AND executor_device_id = ?3",
    )?;
    let rows = statement
        .query_map(params![ws.id, conversation, ws.local_device_id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

fn decide(conn: &Connection, ws: &Workspace, conversation: &str, node: &str, spine: &Spine) -> Result<&'static str> {
    if !spine.order.iter().any(|known| known == node)
        || spine.event(node)["executorDeviceId"].as_str() != Some(ws.local_device_id.as_str())
    {
        return Ok("incomplete");
    }
    let ancestors = spine.ancestors(node);
    let seen = executed(conn, conversation)?
        .into_iter()
        .map(|(turn, _)| turn)
        .chain(lineage(conn, ws, conversation)?.into_iter().map(|(_, _, head)| head));
    for turn in seen {
        if turn != node && spine.turns.contains_key(&turn) && !ancestors.contains(&turn) {
            return Ok("not_run_diverged");
        }
    }
    for ancestor in &ancestors {
        let running: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM executor_runs WHERE conversation_id = ?1 AND user_message_id = ?2
               AND state IN ('queued', 'running', 'cancelling'))",
            params![conversation, ancestor],
            |row| row.get(0),
        )?;
        if running {
            return Ok("waiting_ancestor");
        }
    }
    Ok("ready")
}

/// Read-only check, made before the harness is contacted at all. Every thread,
/// including an agent's main thread, follows the same run rules.
pub fn run_admission(conn: &Connection, conversation: &str, node: &str) -> Result<Value> {
    let ws = workspace(conn)?;
    let spine = Spine::load(conn, &ws.id, conversation)?;
    Ok(json!({"decision": decide(conn, &ws, conversation, node, &spine)?}))
}

/// Record that `node` is about to be sent to `session`, in one transaction with
/// the check, and return the history that session has not seen.
pub fn reserve_run_admission(conn: &mut Connection, conversation: &str, node: &str, epoch: &str, adapter: &str, session: &str) -> Result<Value> {
    let ws = workspace(conn)?;
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let owned: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM conversation_harness_sessions s JOIN workspace_metadata w ON w.singleton = 1
           WHERE s.conversation_id = ?1 AND s.adapter_id = ?2 AND s.harness_session_id = ?3 AND s.state = 'active'
             AND w.host_device_id = ?4 AND w.host_epoch = ?5)",
        params![conversation, adapter, session, ws.local_device_id, epoch],
        |row| row.get(0),
    )?;
    if !owned {
        return Err(StoreError::Unauthorized);
    }
    let spine = Spine::load(&tx, &ws.id, conversation)?;
    let decision = decide(&tx, &ws, conversation, node, &spine)?;
    if decision != "ready" {
        return Ok(json!({"decision": decision}));
    }
    let ran: Vec<_> = executed(&tx, conversation)?.into_iter().filter(|(turn, _)| turn != node).collect();
    let recorded = lineage(&tx, &ws, conversation)?;
    // A session has seen this history if the lineage names it, or, before the
    // first reservation, if the executor's earlier runs used it.
    let session_has_history = match recorded.iter().find(|(recorded, _, _)| recorded == epoch) {
        Some((_, recorded, _)) => recorded == session,
        None => ran.iter().any(|(_, used)| used.as_deref() == Some(session)),
    };
    let mut seen = BTreeSet::new();
    if session_has_history {
        for turn in ran.iter().map(|(turn, _)| turn).chain(recorded.iter().map(|(_, _, head)| head)) {
            if spine.turns.contains_key(turn) {
                seen.extend(spine.ancestors(turn));
                seen.insert(turn.clone());
            }
        }
    }
    let ancestors = spine.ancestors(node);
    let unseen = spine.order.iter().filter(|turn| {
        let turn = turn.as_str();
        ancestors.contains(turn)
            && !seen.contains(turn)
            && spine.event(turn)["role"] == "user"
            // A continuation session gets the whole ancestry. A session with
            // history only misses other executors' turns and overtaken ones.
            && (!session_has_history
                || spine.event(turn)["executorDeviceId"].as_str() != Some(ws.local_device_id.as_str())
                || spine.state(turn) == Some("not_run_diverged"))
    });
    let context = branch_context(&device_names(&tx, &ws.id)?, &spine, unseen);
    tx.execute(
        "INSERT INTO replica_harness_lineage VALUES (?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT(workspace_id, conversation_id, executor_device_id, executor_epoch)
         DO UPDATE SET harness_session_id = excluded.harness_session_id, head_node_id = excluded.head_node_id",
        params![ws.id, conversation, ws.local_device_id, epoch, session, node],
    )?;
    tx.commit()?;
    Ok(match context {
        Some(context) => json!({"decision": "ready", "branchContext": context}),
        None => json!({"decision": "ready"}),
    })
}

/// Quoted transcript, oldest first, at most 32 KiB. The oldest messages are
/// dropped first and the omission is stated.
fn branch_context<'a>(names: &BTreeMap<String, String>, spine: &Spine, turns: impl Iterator<Item = &'a String>) -> Option<String> {
    let name = |device: &Value| {
        let device = device.as_str().unwrap_or_default();
        names.get(device).map_or(device, String::as_str).to_owned()
    };
    let quote = |speaker: String, text: &str| format!("> {speaker}: {}", text.replace('\n', "\n> "));
    let mut lines = Vec::new();
    for node in turns {
        let event = spine.event(node);
        let note = if spine.state(node) == Some("not_run_diverged") { " (not answered)" } else { "" };
        lines.push(quote(
            format!("{}{note}", name(&event["authorDeviceId"])),
            event["text"].as_str().unwrap_or_default(),
        ));
        let reply = event["runId"].as_str().and_then(|run| spine.replies.get(run));
        if let Some(text) = reply.and_then(|reply| reply.entry["event"]["text"].as_str()).filter(|text| !text.is_empty()) {
            lines.push(quote(format!("Agent on {}", name(&event["executorDeviceId"])), text));
        }
    }
    if lines.is_empty() {
        return None;
    }
    let budget = BRANCH_CONTEXT_BYTES - CONTEXT_HEADER.len() - CONTEXT_OMITTED.len() - 2;
    let mut used = 0;
    let mut kept = Vec::new();
    let total = lines.len();
    for mut line in lines.into_iter().rev() {
        if used + line.len() + 1 > budget {
            if kept.is_empty() {
                let mut end = budget - CONTEXT_CUT.len() - 1;
                while !line.is_char_boundary(end) {
                    end -= 1;
                }
                line.truncate(end);
                line.push_str(CONTEXT_CUT);
                kept.push(line);
            }
            break;
        }
        used += line.len() + 1;
        kept.push(line);
    }
    let mut context = vec![CONTEXT_HEADER.to_owned()];
    if kept.len() < total {
        context.push(CONTEXT_OMITTED.to_owned());
    }
    context.extend(kept.into_iter().rev());
    Some(context.join("\n"))
}

/// Replicated turns naming this executor that it has neither admitted nor
/// closed, in D4 order within each conversation. These are accepted online
/// proposals and offline turns that arrived by anti-entropy.
pub fn pending_executor_turns(conn: &Connection, epoch: &str) -> Result<Vec<Value>> {
    let ws = workspace(conn)?;
    let mut statement = conn.prepare(
        "SELECT DISTINCT e.stream_id FROM replica_entries e
         WHERE e.workspace_id = ?1 AND e.stream_id LIKE 'thread:%'
           AND json_extract(e.entry_json, '$.event.kind') = 'turn'
           AND json_extract(e.entry_json, '$.event.executorDeviceId') = ?2
           AND NOT EXISTS(SELECT 1 FROM executor_runs r WHERE r.user_message_id = json_extract(e.entry_json, '$.event.nodeId'))
         ORDER BY e.stream_id",
    )?;
    let streams = statement
        .query_map(params![ws.id, ws.local_device_id], |row| row.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut pending = Vec::new();
    for stream in streams {
        let Some(conversation) = stream.strip_prefix("thread:") else {
            continue;
        };
        let spine = Spine::load(conn, &ws.id, conversation)?;
        for node in &spine.order {
            let event = spine.event(node);
            let admitted: bool = conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM executor_runs WHERE user_message_id = ?1)",
                params![node],
                |row| row.get(0),
            )?;
            let author = event["authorDeviceId"].as_str().unwrap_or_default();
            if event["executorDeviceId"].as_str() == Some(ws.local_device_id.as_str())
                && event["role"] == "user"
                && event["runId"].is_string()
                && event["expectedExecutorEpoch"].as_str().is_none_or(|expected| expected == epoch)
                && spine.state(node).is_none()
                && !admitted
                // A revoked or removed device's queued prompt never runs.
                && may_read(conn, &ws.id, &stream, author)?
            {
                pending.push(event.clone());
            }
        }
    }
    Ok(pending)
}
