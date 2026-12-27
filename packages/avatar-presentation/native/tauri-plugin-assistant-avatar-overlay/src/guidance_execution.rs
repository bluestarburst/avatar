use serde::Serialize;
use std::collections::{HashMap, HashSet};

/// Native operational execution metadata. This is not a tool-call schema.
#[derive(Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GuidanceExecution {
    pub schema_version: u32,
    pub phase: String,
    #[serde(rename = "runID")]
    pub run_id: String,
    #[serde(rename = "sessionID")]
    pub session_id: String,
    #[serde(rename = "deviceID")]
    pub device_id: String,
    #[serde(rename = "profileID")]
    pub profile_id: String,
}
impl GuidanceExecution {
    fn valid(&self) -> bool {
        let identifier = |s: &str, limit| {
            !s.is_empty()
                && s.len() <= limit
                && s.bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"-_:./".contains(&c))
        };
        self.schema_version == 1
            && matches!(self.phase.as_str(), "started" | "ended")
            && matches!(
                self.profile_id.as_str(),
                "default" | "assistant-coder" | "assistant-researcher"
            )
            && identifier(&self.run_id, 128)
            && identifier(&self.device_id, 128)
            && identifier(&self.session_id, 512)
    }
}

/// Replay only current native ownership when the borrowed overlay attaches.
/// No queue, worker selection, retry, or input execution lives here.
#[derive(Default)]
pub(crate) struct GuidanceExecutions {
    active: HashMap<String, GuidanceExecution>,
    device: Option<String>,
    retired: HashSet<String>,
    presentation: Option<String>,
}
impl GuidanceExecutions {
    pub fn observe(&mut self, event: &GuidanceExecution) -> bool {
        if !event.valid()
            || self
                .device
                .as_ref()
                .is_some_and(|id| id != &event.device_id)
        {
            return false;
        }
        if event.phase == "started" {
            // Never recycle a run identity in this native application epoch.
            // Cap admissions while still allowing existing leases to retire.
            if self.retired.contains(&event.run_id) || self.retired.len() >= 256 {
                return false;
            }
            if let Some(previous) = self.active.get(&event.run_id) {
                return previous == event;
            }
            if self.active.len() >= 128 {
                return false;
            }
            self.device = Some(event.device_id.clone());
            self.active.insert(event.run_id.clone(), event.clone());
            return true;
        }
        if let Some(previous) = self.active.get(&event.run_id) {
            if previous.device_id != event.device_id
                || previous.session_id != event.session_id
                || previous.profile_id != event.profile_id
            {
                return false;
            }
        } else {
            if self.retired.contains(&event.run_id) {
                return true;
            }
            if self.retired.len() >= 256 {
                return false;
            }
        }
        self.device = Some(event.device_id.clone());
        self.active.remove(&event.run_id);
        self.retired.insert(event.run_id.clone());
        if self.presentation.as_ref() == Some(&event.run_id) {
            self.presentation = None;
        }
        true
    }
    pub fn current(&self) -> impl Iterator<Item = &GuidanceExecution> {
        self.active.values()
    }
    /// Human controls may name only the currently presented native execution.
    /// They cannot select another worker, session, profile or retired run.
    pub fn control(&self, run: &str) -> Option<GuidanceExecution> {
        if self.presentation.as_deref() != Some(run) { return None; }
        self.active.get(run).cloned()
    }
    pub fn admit_presentation(&mut self, event: &GuidanceExecution) -> bool {
        if !event.valid()
            || event.phase != "started"
            || self.active.get(&event.run_id) != Some(event)
            || self
                .presentation
                .as_ref()
                .is_some_and(|owner| owner != &event.run_id)
        {
            return false;
        }
        self.presentation = Some(event.run_id.clone());
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn a_reattached_panel_receives_only_still_owned_operational_executions() {
        let start = GuidanceExecution {
            schema_version: 1,
            phase: "started".into(),
            run_id: "run-1".into(),
            session_id: "actual-session".into(),
            device_id: "desktop-1".into(),
            profile_id: "default".into(),
        };
        let mut owner = GuidanceExecutions::default();
        assert!(!owner.observe(&GuidanceExecution {
            profile_id: "assistant-companion".into(),
            ..start.clone()
        }));
        assert!(owner.observe(&start));
        assert!(owner.observe(&start));
        assert!(!owner.observe(&GuidanceExecution {
            phase: "ended".into(),
            session_id: "different-session".into(),
            ..start.clone()
        }));
        assert_eq!(owner.current().count(), 1);
        let second = GuidanceExecution {
            run_id: "run-2".into(),
            profile_id: "assistant-researcher".into(),
            ..start.clone()
        };
        assert!(owner.observe(&second));
        assert!(owner.observe(&GuidanceExecution {
            phase: "ended".into(),
            ..start.clone()
        }));
        assert!(
            !owner.observe(&start),
            "A late start must not resurrect a retired run when the panel reattaches"
        );
        let cancelled = GuidanceExecution {
            run_id: "offered-cancelled".into(),
            ..start.clone()
        };
        assert!(owner.observe(&GuidanceExecution {
            phase: "ended".into(),
            ..cancelled.clone()
        }));
        assert!(
            !owner.observe(&cancelled),
            "Cancellation before start must fence the late callback"
        );
        let active: Vec<_> = owner.current().collect();
        assert_eq!(active.len(), 1);
        assert_eq!(active[0].run_id, "run-2");
        assert!(!owner.observe(&GuidanceExecution {
            device_id: "other-desktop".into(),
            run_id: "run-3".into(),
            ..start
        }));
    }
    #[test]
    fn presentation_stays_with_its_actual_execution_until_that_owner_ends() {
        let first = GuidanceExecution {
            schema_version: 1,
            phase: "started".into(),
            run_id: "run-1".into(),
            session_id: "session-one".into(),
            device_id: "desktop-one".into(),
            profile_id: "default".into(),
        };
        let other = GuidanceExecution {
            run_id: "run-2".into(),
            session_id: "research-session".into(),
            profile_id: "assistant-researcher".into(),
            ..first.clone()
        };
        let mut owner = GuidanceExecutions::default();
        assert!(
            !owner.admit_presentation(&first),
            "A caller envelope does not establish an execution lease"
        );
        assert!(owner.observe(&first));
        assert!(owner.observe(&other));
        assert!(owner.control(&first.run_id).is_none(), "An admitted researcher without a presented step cannot be selected by the UI");
        assert!(owner.admit_presentation(&first));
        assert!(owner.control(&first.run_id) == Some(first.clone()));
        assert!(owner.control(&other.run_id).is_none(), "Stop cannot address another active worker");
        assert!(
            !owner.admit_presentation(&other),
            "Concurrent research cannot replace the current presentation"
        );
        assert!(!owner.admit_presentation(&GuidanceExecution {
            session_id: "forged-session".into(),
            ..first.clone()
        }));
        assert!(owner.observe(&GuidanceExecution {
            phase: "ended".into(),
            ..first.clone()
        }));
        assert!(owner.control(&first.run_id).is_none(), "A stale human control cannot cancel retired work");
        assert!(
            !owner.admit_presentation(&first),
            "A late request cannot resurrect a retired presentation"
        );
        assert!(owner.admit_presentation(&other));
        assert!(owner.control(&other.run_id) == Some(other));
    }
}
