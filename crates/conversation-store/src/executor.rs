//! The executor's own run ledger: which turns it took and how they ended. The
//! prompts, replies and states themselves live in the replicated log; this is
//! what the executor needs to resume, cancel and refuse to replay.

use rusqlite::{params, OptionalExtension, Row};
use serde::Deserialize;
use serde_json::{json, Value};

use super::{format_timestamp_ms, invalid, require_non_empty, Repository};

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AdmitRunRequest {
    pub conversation_id: String,
    pub run_id: String,
    pub user_message_id: String,
    pub assistant_message_id: String,
    pub requested_by_device_id: String,
    pub harness_kind: String,
    pub created_at_ms: i64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StartRunRequest {
    pub conversation_id: String,
    pub run_id: String,
    pub adapter_id: String,
    pub harness_session_id: String,
    pub started_at_ms: i64,
}

#[derive(Debug, Clone, serde::Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecoveredRunOwner {
    pub adapter_id: String,
    pub harness_session_id: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FinishRunRequest {
    pub conversation_id: String,
    pub run_id: String,
    pub state: String,
    pub completed_at_ms: i64,
    #[serde(default)]
    pub error_code: Option<String>,
    #[serde(default)]
    pub error_message: Option<String>,
    #[serde(default)]
    pub recovered_owner: Option<RecoveredRunOwner>,
    #[serde(default)]
    pub native_human_outcome: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CancelRunRequest {
    pub conversation_id: String,
    pub run_id: String,
    #[serde(default)]
    pub reason: Option<String>,
    pub cancelled_at_ms: i64,
}

struct Run {
    run_id: String,
    conversation_id: String,
    user_message_id: String,
    assistant_message_id: String,
    requested_by_device_id: String,
    adapter_id: Option<String>,
    harness_kind: String,
    harness_session_id: Option<String>,
    state: String,
    started_at_ms: Option<i64>,
    finished_at_ms: Option<i64>,
    error_code: Option<String>,
    error_message: Option<String>,
}

const COLUMNS: &str = "run_id, conversation_id, user_message_id, assistant_message_id, requested_by_device_id,
    adapter_id, harness_kind, harness_session_id, state, started_at_ms, finished_at_ms, error_code, error_message";

impl Run {
    fn read(row: &Row<'_>) -> rusqlite::Result<Self> {
        Ok(Self {
            run_id: row.get(0)?,
            conversation_id: row.get(1)?,
            user_message_id: row.get(2)?,
            assistant_message_id: row.get(3)?,
            requested_by_device_id: row.get(4)?,
            adapter_id: row.get(5)?,
            harness_kind: row.get(6)?,
            harness_session_id: row.get(7)?,
            state: row.get(8)?,
            started_at_ms: row.get(9)?,
            finished_at_ms: row.get(10)?,
            error_code: row.get(11)?,
            error_message: row.get(12)?,
        })
    }

    fn value(&self) -> rusqlite::Result<Value> {
        Ok(json!({
            "runId": self.run_id,
            "conversationId": self.conversation_id,
            "userMessageId": self.user_message_id,
            "assistantMessageId": self.assistant_message_id,
            "requestedByDeviceId": self.requested_by_device_id,
            "harnessKind": self.harness_kind,
            "state": self.state,
            "startedAt": self.started_at_ms.map(format_timestamp_ms).transpose()?,
            "finishedAt": self.finished_at_ms.map(format_timestamp_ms).transpose()?,
            "errorCode": self.error_code,
            "errorMessage": self.error_message,
        }))
    }

    /// A Hermes companion session, whose native outcome can be observed later.
    fn companion(&self) -> bool {
        self.harness_kind == "hermes"
            && self.harness_session_id.as_deref().is_some_and(|id| id.starts_with("companion:") && id.len() > 10)
    }

    fn interrupted_for(&self, codes: &[&str]) -> bool {
        self.state == "interrupted" && self.error_code.as_deref().is_some_and(|code| codes.contains(&code))
    }
}

fn worker_run_id(run_id: &str) -> bool {
    run_id.strip_prefix("bot:").is_some_and(|id| {
        (32..=64).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    })
}

impl Repository {
    fn run(&self, run_id: &str) -> rusqlite::Result<Option<Run>> {
        self.connection
            .query_row(&format!("SELECT {COLUMNS} FROM executor_runs WHERE run_id = ?1"), params![run_id], Run::read)
            .optional()
    }

    fn owned_run(&self, conversation_id: &str, run_id: &str) -> rusqlite::Result<Run> {
        self.run(run_id)?
            .filter(|run| run.conversation_id == conversation_id)
            .ok_or_else(|| invalid("run does not exist"))
    }

    fn run_json(&self, run_id: &str) -> rusqlite::Result<Value> {
        self.run(run_id)?.ok_or_else(|| invalid("run does not exist"))?.value()
    }

    pub(super) fn admit_run(&self, request: &AdmitRunRequest) -> rusqlite::Result<Value> {
        for (value, label) in [
            (&request.conversation_id, "conversation id"),
            (&request.run_id, "run id"),
            (&request.user_message_id, "user message id"),
            (&request.assistant_message_id, "assistant message id"),
            (&request.requested_by_device_id, "requesting device id"),
        ] {
            require_non_empty(value, label)?;
        }
        if let Some(run) = self.run(&request.run_id)? {
            if run.conversation_id != request.conversation_id || run.user_message_id != request.user_message_id {
                return Err(invalid("run id was reused with different content"));
            }
            return Ok(json!({ "duplicate": true, "run": run.value()? }));
        }
        self.connection.execute(
            "INSERT INTO executor_runs(run_id, conversation_id, user_message_id, assistant_message_id,
               requested_by_device_id, harness_kind, state, queued_at_ms)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'queued', ?7)",
            params![
                request.run_id,
                request.conversation_id,
                request.user_message_id,
                request.assistant_message_id,
                request.requested_by_device_id,
                request.harness_kind,
                request.created_at_ms
            ],
        )?;
        Ok(json!({ "duplicate": false, "run": self.run_json(&request.run_id)? }))
    }

    pub(super) fn start_run(&self, request: &StartRunRequest) -> rusqlite::Result<Value> {
        require_non_empty(&request.adapter_id, "adapter id")?;
        require_non_empty(&request.harness_session_id, "harness session id")?;
        let run = self.owned_run(&request.conversation_id, &request.run_id)?;
        if run.state == "running" {
            return run.value();
        }
        if run.state != "queued" {
            return Err(invalid("only a queued run can start"));
        }
        let busy: bool = self.connection.query_row(
            "SELECT EXISTS(SELECT 1 FROM executor_runs WHERE conversation_id = ?1 AND state IN ('running', 'cancelling'))",
            params![request.conversation_id],
            |row| row.get(0),
        )?;
        if busy {
            return Err(invalid("another run is already active in this conversation"));
        }
        self.connection.execute(
            "UPDATE executor_runs SET state = 'running', adapter_id = ?2, harness_session_id = ?3, started_at_ms = ?4
             WHERE run_id = ?1",
            params![request.run_id, request.adapter_id, request.harness_session_id, request.started_at_ms],
        )?;
        self.run_json(&request.run_id)
    }

    pub(super) fn finish_run(&self, request: &FinishRunRequest) -> rusqlite::Result<Value> {
        if !matches!(request.state.as_str(), "complete" | "cancelled" | "error" | "interrupted") {
            return Err(invalid("final run state is invalid"));
        }
        if request.error_message.as_ref().is_some_and(|message| message.len() > 16 * 1024) {
            return Err(invalid("run error exceeds the size limit"));
        }
        let run = self.owned_run(&request.conversation_id, &request.run_id)?;
        let native_recovery = request.native_human_outcome && run.companion();
        if let Some(owner) = &request.recovered_owner {
            let owns = run.adapter_id.as_deref() == Some(owner.adapter_id.as_str())
                && run.harness_session_id.as_deref() == Some(owner.harness_session_id.as_str());
            let worker_recovery = worker_run_id(&run.run_id) && run.conversation_id.contains(":task:");
            if run.harness_kind != "hermes" || !(worker_recovery || native_recovery) || !owns {
                return Err(invalid("recovered result does not own the original Hermes run"));
            }
        }
        let reconciles_interruption = request.recovered_owner.is_some()
            && if native_recovery {
                request.state != "interrupted" && run.interrupted_for(&["host_restart", "native_human_outcome"])
            } else {
                run.interrupted_for(&["host_restart", "worker_paused"])
            };
        if matches!(run.state.as_str(), "complete" | "cancelled" | "error" | "interrupted") && !reconciles_interruption {
            return Ok(json!({ "duplicate": true, "run": run.value()?, "cancellationWins": false }));
        }
        if request.native_human_outcome && !run.companion() {
            return Err(invalid("native human outcome does not own this companion run"));
        }
        // A native committed or unknown outcome outranks unconfirmed stop intent.
        let cancellation_wins = run.state == "cancelling" && !request.native_human_outcome;
        let state = if cancellation_wins { "cancelled" } else { request.state.as_str() };
        let error_code = if cancellation_wins { None } else { request.error_code.as_deref() };
        let error_message = if cancellation_wins { run.error_message.as_deref() } else { request.error_message.as_deref() };
        self.connection.execute(
            "UPDATE executor_runs SET state = ?2, finished_at_ms = ?3, error_code = ?4, error_message = ?5 WHERE run_id = ?1",
            params![request.run_id, state, request.completed_at_ms, error_code, error_message],
        )?;
        Ok(json!({ "duplicate": false, "run": self.run_json(&request.run_id)?, "cancellationWins": cancellation_wins }))
    }

    pub(super) fn cancel_run(&self, request: &CancelRunRequest) -> rusqlite::Result<Value> {
        if request.reason.as_ref().is_some_and(|reason| reason.len() > 1_024) {
            return Err(invalid("cancellation reason exceeds the size limit"));
        }
        let run = self.owned_run(&request.conversation_id, &request.run_id)?;
        if matches!(run.state.as_str(), "cancelling" | "cancelled") {
            return Ok(json!({ "duplicate": true, "run": run.value()? }));
        }
        let native_interruption = run.companion() && run.interrupted_for(&["host_restart", "native_human_outcome"]);
        if matches!(run.state.as_str(), "complete" | "error") || (run.state == "interrupted" && !native_interruption) {
            return Err(invalid("run is already terminal and was not cancelled"));
        }
        let reason = request.reason.as_deref().map(str::trim).filter(|reason| !reason.is_empty());
        if run.state == "queued" {
            self.connection.execute(
                "UPDATE executor_runs SET state = 'cancelled', finished_at_ms = ?2, error_code = NULL, error_message = ?3
                 WHERE run_id = ?1",
                params![request.run_id, request.cancelled_at_ms, reason],
            )?;
        } else {
            let code = if native_interruption { run.error_code.as_deref() } else { None };
            self.connection.execute(
                "UPDATE executor_runs SET state = 'cancelling', error_code = ?2, error_message = ?3 WHERE run_id = ?1",
                params![request.run_id, code, reason],
            )?;
        }
        Ok(json!({ "duplicate": false, "run": self.run_json(&request.run_id)? }))
    }

    pub(super) fn get_run(&self, run_id: &str) -> rusqlite::Result<Value> {
        Ok(match self.run(run_id)? {
            Some(run) => run.value()?,
            None => Value::Null,
        })
    }

    fn runs_where(&self, filter: &str) -> rusqlite::Result<Vec<Run>> {
        let mut statement = self.connection.prepare(&format!(
            "SELECT {COLUMNS} FROM executor_runs WHERE {filter} ORDER BY queued_at_ms ASC, run_id ASC"
        ))?;
        let runs = statement.query_map([], Run::read)?.collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(runs)
    }

    pub(super) fn list_recoverable_runs(&self) -> rusqlite::Result<Value> {
        let runs = self.runs_where("state IN ('queued', 'running', 'cancelling')")?;
        Ok(Value::Array(runs.iter().map(Run::value).collect::<rusqlite::Result<Vec<_>>>()?))
    }

    pub(super) fn list_native_human_observations(&self) -> rusqlite::Result<Value> {
        let runs = self.runs_where(
            "state IN ('running', 'cancelling') OR (state = 'interrupted' AND error_code IN ('host_restart', 'native_human_outcome'))",
        )?;
        let observations = runs
            .iter()
            .filter(|run| run.companion())
            .filter_map(|run| run.adapter_id.as_ref().zip(run.harness_session_id.as_ref()).map(|owner| (run, owner)))
            .map(|(run, (adapter, session))| {
                Ok(json!({ "run": run.value()?, "owner": { "adapterId": adapter, "harnessSessionId": session } }))
            })
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(Value::Array(observations))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_stop_request_wins_over_late_completion_and_a_run_settles_once() {
        let directory = tempfile::tempdir().unwrap();
        let repository = Repository::open(&directory.path().join("host.sqlite3")).unwrap();
        let admit = AdmitRunRequest {
            conversation_id: "assistant-companion".into(), run_id: "run".into(), user_message_id: "turn".into(),
            assistant_message_id: "run:reply".into(), requested_by_device_id: "phone".into(),
            harness_kind: "hermes".into(), created_at_ms: 1,
        };
        assert_eq!(repository.admit_run(&admit).unwrap()["duplicate"], false);
        assert_eq!(repository.admit_run(&admit).unwrap()["duplicate"], true);
        repository.start_run(&StartRunRequest {
            conversation_id: "assistant-companion".into(), run_id: "run".into(), adapter_id: "adapter".into(),
            harness_session_id: "session".into(), started_at_ms: 2,
        }).unwrap();
        repository.cancel_run(&CancelRunRequest {
            conversation_id: "assistant-companion".into(), run_id: "run".into(), reason: None, cancelled_at_ms: 3,
        }).unwrap();
        assert_eq!(repository.list_recoverable_runs().unwrap()[0]["state"], "cancelling");
        let finish = FinishRunRequest {
            conversation_id: "assistant-companion".into(), run_id: "run".into(), state: "complete".into(), completed_at_ms: 4,
            error_code: None, error_message: None, recovered_owner: None, native_human_outcome: false,
        };
        let settled = repository.finish_run(&finish).unwrap();
        assert_eq!(settled["run"]["state"], "cancelled");
        assert_eq!(settled["cancellationWins"], true);
        assert_eq!(repository.finish_run(&finish).unwrap()["duplicate"], true);
        assert!(repository.list_recoverable_runs().unwrap().as_array().unwrap().is_empty());
    }
}
