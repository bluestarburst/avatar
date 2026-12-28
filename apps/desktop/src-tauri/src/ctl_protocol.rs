use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "command", rename_all = "snake_case", deny_unknown_fields)]
pub enum ControlRequest {
    Doctor,
    DeviceIdentity,
    DevicesList,
    DevicesRevoke {
        device_id: String,
    },
    DevicesRestore {
        device_id: String,
        expected_revoked_at: String,
    },
    SetupStatus,
    HermesStatus,
    OllamaStatus,
    Capabilities,
    ProfilesList,
    /// Live busy/progress for every profile and open conversation on this desktop.
    ProfilesStatus,
    ProfilesPut {
        template: Value,
    },
    ProfilesRemove {
        template_id: String,
    },
    /// Finds the person's files for a request in their own words.
    FilesFind {
        request: String,
        /// One computer, by the name the person used. Every computer without it.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        computer: Option<String>,
    },
    /// Copies, moves, renames or deletes files the person chose.
    FilesChange {
        change: Value,
    },
    /// A file tool call that Fabric routed to this computer.
    FilesProvide {
        tool: String,
        input: Value,
    },
    /// The newest recorded messages of one conversation, oldest first.
    HistoryList {
        conversation_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        limit: Option<usize>,
    },
    /// Removes recorded messages from a conversation on every device.
    HistoryRemove {
        conversation_id: String,
        message_ids: Vec<String>,
    },
    ConfigRead {
        #[serde(default)]
        hosts_only: bool,
    },
    ModelConfigsList,
    ModelConfigsPut {
        config: Value,
    },
    ModelConfigsRemove {
        config_id: String,
    },
    OllamaResidencyGet,
    OllamaResidencySet {
        enabled: bool,
    },
    ConfigSnapshotCreate {
        #[serde(default)]
        label: Option<String>,
    },
    ConfigSnapshotList,
    ConfigSnapshotShow {
        id: String,
    },
    ConfigSnapshotRestore {
        id: String,
    },
    ModelsInspect {
        model_ref: String,
    },
    ModelsPull {
        model_ref: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        device_id: Option<String>,
    },
    ModelsTest {
        model: String,
    },
    ConfigApply {
        payload: Value,
    },
    EnginesStatus,
    /// Avatar's own llama.cpp engine: its build, models, server and governor.
    LlamaStatus,
    LlamaInstall,
    /// Hugging Face files for its model folder, as `[{repo, path, saveAs, sha256?}]`.
    LlamaDownload {
        files: Value,
    },
    /// Serves one model, as `{file, window, spec?, draft?, draftMax?, lazy}`.
    LlamaServe {
        request: Value,
    },
    LlamaStop,
    /// Deletes a downloaded model and its vision projector.
    LlamaRemove {
        model: String,
    },
    /// Reads, or changes, how much local models may use, as `{vramPercent?, keepFreeGib?, maxChats?}`; null is automatic.
    Limits {
        changes: Value,
    },
    /// Strata as Avatar runs it: its version, models and server.
    StrataStatus,
    /// Installs Strata when needed and prepares a catalog build, as `{model, family, build, window, parallel, diskBytes, sampling?, reuse?}`.
    StrataPrepare {
        request: Value,
    },
    /// Serves a prepared build; takes the same request.
    StrataServe {
        request: Value,
    },
    StrataStop,
    /// Deletes a prepared model.
    StrataRemove {
        model: String,
    },
    /// Re-pins and installs a local engine build through Hermes. Only `llamacpp` today.
    EnginesUpdate {
        engine: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        version: Option<String>,
    },
    /// Every managed Hermes skill in every profile, and whether it is current.
    SkillsStatus,
    /// Reinstalls managed skills, keeping any local edit beside the skill.
    SkillsReset {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        name: Option<String>,
    },
    /// What the open Avatar window shows: readiness, onboarding, the active conversation.
    UiState,
    /// Every action the open Avatar window can run for `UiCall`.
    UiActions,
    /// Runs one window action, the same code a button runs.
    UiCall {
        action: String,
        #[serde(default)]
        args: Value,
    },
    /// Reads launch at login, or turns it on or off.
    LaunchAtLogin {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        enabled: Option<bool>,
    },
    /// Built-in and saved avatar motions.
    MotionList,
    /// Plays a motion on the avatar overlay: a built-in or saved one by name, or a
    /// supplied script. `save` keeps a supplied script for later plays by name.
    MotionPlay {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        name: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        motion: Option<Value>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        seconds: Option<f64>,
        #[serde(default)]
        save: bool,
    },
    MotionStop,
    /// One step of a Hermes computer-use action, so the avatar can be seen doing it.
    /// Presentation only: it carries no typed text and starts no input.
    Drive {
        step: Value,
    },
    MotionRemove {
        name: String,
    },
    /// Tells the avatar it is doing work of its own (a scheduled exploration or
    /// research run) for a while; `kind: None` clears it.
    Background {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        kind: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        seconds: Option<f64>,
    },
    /// How long the person has been away and what keeps background profiles out.
    Activity,
    /// A background profile's gate asks to run now; at most one holds the claim.
    ActivityAdmit {
        profile: String,
        idle_seconds: u64,
    },
    /// What kind of step a running free period is at, for the body: one word from a closed list.
    ActivityDoing {
        run_id: String,
        profile: String,
        word: String,
    },
    /// A background profile finished, or its gate found nothing to do.
    ActivityRelease {
        run_id: String,
        profile: String,
    },
    /// The companion's background state: mood, traits, interests, free time, learned items, suggestions.
    MindRead,
    /// The finished conversation messages Personality has not reviewed yet, and the state it may change.
    MindConversation { run_id: String },
    /// Personality's proposal: mood and interests apply at once; traits, preferences, cues and memories wait for the owner.
    MindPropose {
        proposal: Value,
    },
    /// The kinds of activity this free period may be, and the notebook to go on from.
    MindOffer { run_id: String },
    /// She picked one kind and what it is about.
    MindChoose {
        choice: Value,
    },
    /// She is done for this period: what came of it, and the next step if it stays open.
    MindFinish {
        result: Value,
    },
    /// The short state block the companion receives with each turn.
    MindContext,
    /// The companion's memory tool saved (or removed) an approved memory.
    MindMemorySaved {
        text: String,
        #[serde(default)]
        removed: bool,
    },
    /// The owner accepts or rejects a suggestion.
    MindReview {
        id: String,
        accept: bool,
    },
    /// The owner removes a learned item, interest, activity or notebook entry.
    MindForget {
        id: String,
    },
    /// The owner clears mood, interests, hobbies, learned items or all of it.
    MindReset {
        scope: String,
    },
}
/// Set (to `CALLER_AGENT`) in every process Hermes launches. `avatar`
/// reports it so the desktop asks the owner before an agent changes anything.
pub const CALLER_ENV: &str = "ASSISTANT_CTL_CALLER";
pub const CALLER_AGENT: &str = "agent";

/// One line on the control endpoint: the request, plus whether the caller says
/// it is an agent. The desktop also decides this itself where the OS lets it
/// (see `agent_ctl`), so leaving the marker off does not skip approval.
#[derive(Debug, Serialize, Deserialize)]
#[serde(try_from = "Value")]
pub struct ControlCall {
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub agent: bool,
    #[serde(flatten)]
    pub request: ControlRequest,
}

/// Serde cannot enforce `deny_unknown_fields` through `flatten`, so the marker
/// is taken out first and the rest must be exactly one request.
impl TryFrom<Value> for ControlCall {
    type Error = String;
    fn try_from(mut value: Value) -> Result<Self, String> {
        let agent = match value.as_object_mut().and_then(|fields| fields.remove("agent")) {
            None => false,
            Some(Value::Bool(agent)) => agent,
            Some(_) => return Err("agent must be true or false".into()),
        };
        let request = serde_json::from_value(value).map_err(|e| e.to_string())?;
        Ok(Self { agent, request })
    }
}

#[derive(Debug, Serialize, Deserialize)]
pub struct ControlResponse {
    pub result: Option<Value>,
    pub error: Option<String>,
}
impl ControlResponse {
    pub fn from_result(result: Result<Value, String>) -> Self {
        match result {
            Ok(value) => Self {
                result: Some(value),
                error: None,
            },
            Err(error) => Self {
                result: None,
                error: Some(error),
            },
        }
    }
}

pub fn endpoint() -> Result<std::path::PathBuf, String> {
    if let Some(value) = std::env::var_os("ASSISTANT_CTL_SOCKET") {
        return Ok(value.into());
    }
    #[cfg(windows)]
    {
        Ok(r"\\.\pipe\openrtc-avatar-ctl".into())
    }
    #[cfg(not(windows))]
    {
        dirs::data_dir()
            .map(|p| {
                p.join("app.openrtc.avatar.desktop")
                    .join("ctl")
                    .join("control.sock")
            })
            .ok_or_else(|| "Cannot determine application data directory".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_call_carries_the_agent_marker_beside_the_request() {
        let call: ControlCall = serde_json::from_str(r#"{"agent":true,"command":"models_pull","model_ref":"a:b"}"#).unwrap();
        assert!(call.agent);
        assert!(matches!(call.request, ControlRequest::ModelsPull { ref model_ref, .. } if model_ref == "a:b"));
        let owner: ControlCall = serde_json::from_str(r#"{"command":"config_read"}"#).unwrap();
        assert!(!owner.agent);
        assert_eq!(serde_json::to_string(&owner).unwrap(), r#"{"command":"config_read","hosts_only":false}"#);
        assert!(serde_json::from_str::<ControlCall>(r#"{"command":"models_pull","model_ref":"a:b","other":1}"#).is_err());
    }

    #[test]
    fn routes_json_requests_and_rejects_unrecognized_fields() {
        assert!(
            matches!(serde_json::from_str::<ControlRequest>(r#"{"command":"devices_revoke","device_id":"phone"}"#).unwrap(), ControlRequest::DevicesRevoke { device_id } if device_id == "phone")
        );
        assert!(
            matches!(serde_json::from_str::<ControlRequest>(r#"{"command":"devices_restore","device_id":"phone","expected_revoked_at":"v1"}"#).unwrap(), ControlRequest::DevicesRestore { device_id, expected_revoked_at } if device_id == "phone" && expected_revoked_at == "v1")
        );
        assert!(serde_json::from_str::<ControlRequest>(
            r#"{"command":"devices_restore","device_id":"phone"}"#
        )
        .is_err());
        assert!(serde_json::from_str::<ControlRequest>(
            r#"{"command":"devices_revoke","device_id":"phone","unexpected":true}"#
        )
        .is_err());
        assert!(serde_json::from_str::<ControlRequest>(r#"{"command":"unknown"}"#).is_err());
        assert!(matches!(
            serde_json::from_str::<ControlRequest>(r#"{"command":"config_read"}"#).unwrap(),
            ControlRequest::ConfigRead { hosts_only: false }
        ));
        assert!(matches!(
            serde_json::from_str::<ControlRequest>(r#"{"command":"config_read","hosts_only":true}"#).unwrap(),
            ControlRequest::ConfigRead { hosts_only: true }
        ));
        assert!(matches!(
            serde_json::from_str::<ControlRequest>(r#"{"command":"models_inspect","model_ref":"qwen3.5:4b"}"#).unwrap(),
            ControlRequest::ModelsInspect { model_ref } if model_ref == "qwen3.5:4b"
        ));
        assert!(matches!(
            serde_json::from_str::<ControlRequest>(r#"{"command":"models_pull","model_ref":"qwen3.5:4b"}"#).unwrap(),
            ControlRequest::ModelsPull { model_ref, device_id: None } if model_ref == "qwen3.5:4b"
        ));
        assert!(matches!(
            serde_json::from_str::<ControlRequest>(r#"{"command":"models_pull","model_ref":"qwen3.5:4b","device_id":"host-1"}"#).unwrap(),
            ControlRequest::ModelsPull { model_ref, device_id: Some(id) } if model_ref == "qwen3.5:4b" && id == "host-1"
        ));
        assert!(matches!(
            serde_json::from_str::<ControlRequest>(r#"{"command":"config_snapshot_create"}"#).unwrap(),
            ControlRequest::ConfigSnapshotCreate { label: None }
        ));
        assert!(matches!(
            serde_json::from_str::<ControlRequest>(r#"{"command":"ollama_residency_set","enabled":true}"#).unwrap(),
            ControlRequest::OllamaResidencySet { enabled: true }
        ));
        assert!(matches!(
            serde_json::from_str::<ControlRequest>(r#"{"command":"engines_update","engine":"llamacpp","version":"b12969"}"#).unwrap(),
            ControlRequest::EnginesUpdate { engine, version: Some(v) } if engine == "llamacpp" && v == "b12969"
        ));
        assert!(matches!(
            serde_json::from_str::<ControlRequest>(r#"{"command":"ui_call","action":"prompt.send","args":{"text":"hi"}}"#).unwrap(),
            ControlRequest::UiCall { action, args } if action == "prompt.send" && args["text"] == "hi"
        ));
        assert!(matches!(
            serde_json::from_str::<ControlRequest>(r#"{"command":"skills_reset"}"#).unwrap(),
            ControlRequest::SkillsReset { name: None }
        ));
        assert!(matches!(
            serde_json::from_str::<ControlRequest>(r#"{"command":"ui_call","action":"onboarding.completeAll"}"#).unwrap(),
            ControlRequest::UiCall { args: Value::Null, .. }
        ));
    }
}
