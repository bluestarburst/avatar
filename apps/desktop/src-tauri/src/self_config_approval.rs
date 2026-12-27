//! Owner approval for configuration changes an agent asks `avatar` to make.
//!
//! The control endpoint holds a request that needs approval until the owner
//! answers the card the desktop shows above the composer (the same
//! `ApprovalCard` as every other permission). Approval is bound to the digest of
//! the exact request, can be used once, and expires. Calls from the owner's own
//! terminal are not gated; calls from Hermes-launched processes always are.
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tokio::sync::oneshot;

/// How long the owner has to answer before the command is refused.
pub(crate) const DEFAULT_APPROVAL_TTL: Duration = Duration::from_secs(150);
/// How long an approved request may wait before it must run.
const GRANT_TTL: Duration = Duration::from_secs(30);

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SummaryRow {
    pub label: String,
    pub value: String,
}

/// What the owner sees on the approval card.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ApprovalView {
    pub title: String,
    pub detail: String,
    /// The exact command line the agent ran (truncated for display only).
    pub command: String,
    pub summary: Vec<SummaryRow>,
}

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PendingApproval {
    pub id: String,
    #[serde(flatten)]
    pub view: ApprovalView,
    pub requested_at_ms: u64,
    pub expires_in_ms: u64,
}

#[derive(Debug)]
pub(crate) enum Refusal {
    Denied,
    Expired,
}

impl Refusal {
    pub(crate) fn message(&self) -> String {
        match self {
            Refusal::Denied => "The owner denied this change, so nothing was changed. Tell the owner it was declined, keep the current configuration, and do not retry the same command.".into(),
            Refusal::Expired => "The owner did not approve this change in time, so nothing was changed. Ask the owner whether to go ahead, then run the command again and wait for their approval.".into(),
        }
    }
}

struct Entry {
    view: ApprovalView,
    digest: String,
    created: Instant,
    expires: Instant,
    answer: Option<oneshot::Sender<bool>>,
}

/// A single-use approval for one digest.
#[derive(Debug)]
pub(crate) struct Grant {
    digest: String,
    expires: Instant,
}

impl Grant {
    /// Spend the approval on the request about to run. Consuming it takes the
    /// grant, so it cannot be used twice, and it fails for any other request.
    pub(crate) fn consume(self, digest: &str) -> Result<(), String> {
        if self.digest != digest {
            return Err("This approval was given for a different command, so nothing was changed.".into());
        }
        if Instant::now() >= self.expires {
            return Err(Refusal::Expired.message());
        }
        Ok(())
    }
}

#[derive(Default)]
pub(crate) struct Broker {
    pending: Mutex<HashMap<String, Entry>>,
}

impl Broker {
    pub(crate) fn global() -> &'static Arc<Broker> {
        static BROKER: OnceLock<Arc<Broker>> = OnceLock::new();
        BROKER.get_or_init(|| Arc::new(Broker::default()))
    }

    /// Show the request to the owner and wait for the answer.
    pub(crate) async fn request(
        &self,
        digest: String,
        view: ApprovalView,
        ttl: Duration,
    ) -> Result<Grant, Refusal> {
        let (tx, rx) = oneshot::channel();
        let id = uuid::Uuid::new_v4().to_string();
        let now = Instant::now();
        self.pending.lock().unwrap().insert(
            id.clone(),
            Entry { view, digest: digest.clone(), created: now, expires: now + ttl, answer: Some(tx) },
        );
        let outcome = tokio::time::timeout(ttl, rx).await;
        self.pending.lock().unwrap().remove(&id);
        match outcome {
            Ok(Ok(true)) => Ok(Grant { digest, expires: Instant::now() + GRANT_TTL }),
            Ok(Ok(false)) => Err(Refusal::Denied),
            _ => Err(Refusal::Expired),
        }
    }

    pub(crate) fn pending(&self) -> Vec<PendingApproval> {
        let now = Instant::now();
        let mut rows: Vec<_> = self
            .pending
            .lock()
            .unwrap()
            .iter()
            .filter(|(_, entry)| entry.expires > now)
            .map(|(id, entry)| (entry.created, PendingApproval {
                id: id.clone(),
                view: entry.view.clone(),
                requested_at_ms: now.duration_since(entry.created).as_millis() as u64,
                expires_in_ms: entry.expires.duration_since(now).as_millis() as u64,
            }))
            .collect();
        rows.sort_by_key(|(created, _)| *created);
        rows.into_iter().map(|(_, row)| row).collect()
    }

    pub(crate) fn decide(&self, id: &str, allow: bool) -> Result<(), String> {
        let mut pending = self.pending.lock().unwrap();
        let Some(entry) = pending.get_mut(id) else {
            return Err("This approval is no longer pending.".into());
        };
        if entry.expires <= Instant::now() {
            return Err("This approval has expired.".into());
        }
        let Some(answer) = entry.answer.take() else {
            return Err("This approval was already answered.".into());
        };
        answer.send(allow).map_err(|_| "The command is no longer waiting.".to_string())
    }
}

pub(crate) fn digest(canonical_request: &str) -> String {
    format!("{:x}", Sha256::digest(canonical_request.as_bytes()))
}

pub(crate) fn ttl() -> Duration {
    std::env::var("ASSISTANT_CTL_APPROVAL_TTL_SECS")
        .ok()
        .and_then(|raw| raw.parse::<u64>().ok())
        .filter(|secs| (1..=1800).contains(secs))
        .map_or(DEFAULT_APPROVAL_TTL, Duration::from_secs)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn view() -> ApprovalView {
        ApprovalView {
            title: "t".into(),
            detail: "d".into(),
            command: "avatar models pull qwen3:4b".into(),
            summary: vec![],
        }
    }

    async fn wait_for_pending(broker: &Broker) -> String {
        for _ in 0..200 {
            if let Some(row) = broker.pending().into_iter().next() {
                return row.id;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        panic!("approval never became pending");
    }

    #[tokio::test]
    async fn approval_unblocks_exactly_the_requested_command_once() {
        let broker = Arc::new(Broker::default());
        let waiting = {
            let broker = broker.clone();
            tokio::spawn(async move {
                broker.request(digest("pull a"), view(), Duration::from_secs(5)).await
            })
        };
        let id = wait_for_pending(&broker).await;
        broker.decide(&id, true).unwrap();
        let grant = waiting.await.unwrap().unwrap();
        assert!(broker.pending().is_empty());
        assert!(broker.decide(&id, true).is_err(), "an answered approval cannot be answered again");
        // A grant for one command is refused for another.
        let other = Grant { digest: grant.digest.clone(), expires: grant.expires };
        assert!(other.consume(&digest("pull b")).is_err());
        // It is accepted for the command it was given for, and `consume` takes it.
        grant.consume(&digest("pull a")).unwrap();
    }

    #[tokio::test]
    async fn a_denial_is_a_refusal_the_agent_can_relay() {
        let broker = Arc::new(Broker::default());
        let waiting = {
            let broker = broker.clone();
            tokio::spawn(async move {
                broker.request(digest("apply"), view(), Duration::from_secs(5)).await
            })
        };
        let id = wait_for_pending(&broker).await;
        broker.decide(&id, false).unwrap();
        let refusal = waiting.await.unwrap().unwrap_err();
        assert!(matches!(refusal, Refusal::Denied));
        assert!(refusal.message().contains("denied"));
    }

    #[tokio::test]
    async fn an_unanswered_request_expires_and_leaves_nothing_pending() {
        let broker = Broker::default();
        let refusal = broker
            .request(digest("apply"), view(), Duration::from_millis(30))
            .await
            .unwrap_err();
        assert!(matches!(refusal, Refusal::Expired));
        assert!(broker.pending().is_empty());
        assert!(refusal.message().contains("did not approve"));
    }

    #[test]
    fn an_old_grant_is_refused() {
        let grant = Grant { digest: digest("x"), expires: Instant::now() - Duration::from_secs(1) };
        assert!(grant.consume(&digest("x")).is_err());
    }

    #[test]
    fn a_missing_approval_cannot_be_decided() {
        assert!(Broker::default().decide("nope", true).is_err());
    }
}
