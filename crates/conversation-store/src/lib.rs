mod diagnostics;
mod result_media;
mod executor;
pub use executor::{AdmitRunRequest, CancelRunRequest, FinishRunRequest, RecoveredRunOwner, StartRunRequest};
pub mod profile_lifecycle;
pub mod replica_log;
pub mod replica_projection;
pub mod replica_store;
mod device_runtime_state;
#[cfg(feature = "replica-harness")]
#[doc(hidden)]
pub mod replica_harness;

use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, OnceLock},
    time::Instant,
};

use diagnostics::{
    ClientProjectionCounts, DiagnosticsState, MigrationStep, RepositoryCounts,
    RepositoryMode, WorkspaceDiagnostics,
};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::Manager;
use uuid::Uuid;

const MAX_RECORD_BYTES: usize = 1024 * 1024;
const MAX_CLIENT_WORKSPACE_PROJECTION_BYTES: usize = 32 * 1024 * 1024;
const SQLITE_APPLICATION_ID: i64 = 0x4153_5354;
const CURRENT_SCHEMA_VERSION: usize = 23;
const SCHEMA: &str = include_str!("schema.sql");

static REPOSITORIES: OnceLock<Mutex<HashMap<PathBuf, Arc<Mutex<Repository>>>>> = OnceLock::new();

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceMetadata {
    pub schema_version: usize,
    pub host_epoch: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HarnessSessionRequest {
    pub conversation_id: String,
    pub adapter_id: String,
    pub harness_kind: String,
    pub harness_session_id: String,
    pub cwd: Option<String>,
    pub state: String,
    pub updated_at_ms: i64,
    /// Hermes' admission head when this binding was made. Worker results at or
    /// below it belong to whatever used the session before this conversation.
    #[serde(default)]
    pub bot_history_after_seq: Option<i64>,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
enum RepositoryRequest {
    Initialize,
    WorkspaceDiagnostics,
    RetryWritableStorage,
    InitializeWorkspace { host_device_id: String },
    AdmitRun { request: AdmitRunRequest },
    StartRun { request: StartRunRequest },
    FinishRun { request: FinishRunRequest },
    CancelRun { request: CancelRunRequest },
    GetRun { run_id: String },
    ListRecoverableRuns,
    ListNativeHumanObservations,
    SaveHarnessSession { request: HarnessSessionRequest },
    GetHarnessSession { conversation_id: String, adapter_id: String },
    ListHarnessSessions { adapter_id: String },
    SaveHarnessLineage { request: Value },
    ListHarnessLineage { logical_assistant_id: String },
    SaveCompactionCheckpoint { request: Value },
    ListCompactionCheckpoints { logical_assistant_id: String },
    SaveMemoryProviderStatus { request: Value },
    GetMemoryProviderStatus { logical_assistant_id: String },
    LoadClientWorkspaceState { host_device_id: String, host_epoch: String },
    SaveClientWorkspaceIntent { host_device_id: String, host_epoch: String, intent: Value },
    PairDevice {
        record: Value,
    },
    ListPairedDevices,
    RevokeDevice {
        device_id: String,
        revoked_at: String,
    },
    RestoreDevice {
        device_id: String,
        expected_revoked_at: String,
    },
    RemoveDevice {
        device_id: String,
    },
    GetPairedDevice {
        device_id: String,
    },
}

impl RepositoryRequest {
    fn is_durable_write(&self) -> bool {
        matches!(
            self,
            Self::InitializeWorkspace { .. }
                | Self::AdmitRun { .. }
                | Self::StartRun { .. }
                | Self::FinishRun { .. }
                | Self::CancelRun { .. }
                | Self::SaveHarnessSession { .. }
                | Self::SaveHarnessLineage { .. }
                | Self::SaveCompactionCheckpoint { .. }
                | Self::SaveMemoryProviderStatus { .. }
                | Self::SaveClientWorkspaceIntent { .. }
                | Self::PairDevice { .. }
                | Self::RevokeDevice { .. }
                | Self::RestoreDevice { .. }
                | Self::RemoveDevice { .. }
        )
    }
}

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum WorkspaceRepositoryRequest {
    Initialize,
    WorkspaceDiagnostics,
    RetryWritableStorage,
    InitializeWorkspace { host_device_id: String },
    AdmitRun { request: AdmitRunRequest },
    StartRun { request: StartRunRequest },
    FinishRun { request: FinishRunRequest },
    CancelRun { request: CancelRunRequest },
    GetRun { run_id: String },
    ListRecoverableRuns,
    ListNativeHumanObservations,
    SaveHarnessSession { request: HarnessSessionRequest },
    GetHarnessSession { conversation_id: String, adapter_id: String },
    ListHarnessSessions { adapter_id: String },
    SaveHarnessLineage { request: Value },
    ListHarnessLineage { logical_assistant_id: String },
    SaveCompactionCheckpoint { request: Value },
    ListCompactionCheckpoints { logical_assistant_id: String },
    SaveMemoryProviderStatus { request: Value },
    GetMemoryProviderStatus { logical_assistant_id: String },
    LoadClientWorkspaceState { host_device_id: String, host_epoch: String },
    SaveClientWorkspaceIntent { host_device_id: String, host_epoch: String, intent: Value },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PairingDeviceRecord {
    pub device_id: String,
    pub host_device_id: String,
    pub signing_public_key: String,
    pub pairing_epoch: Option<String>,
    pub paired_at: String,
    pub revoked_at: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum PairingRepositoryRequest {
    PairDevice {
        record: PairingDeviceRecord,
    },
    ListPairedDevices {},
    RevokeDevice {
        device_id: String,
        revoked_at: String,
    },
    RestoreDevice {
        device_id: String,
        expected_revoked_at: String,
    },
    RemoveDevice {
        device_id: String,
    },
    GetPairedDevice {
        device_id: String,
    },
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PairingRepositoryResponse {
    /// Serialization envelope only. Every payload is validated against the
    /// request-specific pairing response before it crosses Tauri IPC.
    pub payload: Value,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceRepositoryResponse {
    /// Serialization envelope only. Every payload is deserialized into its
    /// request-specific DTO and serialized again before it crosses Tauri IPC.
    pub payload: Value,
}

#[derive(Clone, Copy)]
enum WorkspaceResponseKind {
    Ready,
    Diagnostics,
    Recovery,
    Metadata,
    RunTransition,
    FinishedRun,
    Run,
    OptionalRun,
    Runs,
    NativeHumanObservations,
    HarnessSession,
    OptionalHarnessSession,
    HarnessSessions,
    JsonObject,
    JsonObjects,
    OptionalJsonObject,
    ClientLoad,
    ClientSave,
}

impl WorkspaceRepositoryRequest {
    fn response_kind(&self) -> WorkspaceResponseKind {
        use WorkspaceResponseKind as Kind;
        match self {
            Self::Initialize => Kind::Ready,
            Self::WorkspaceDiagnostics => Kind::Diagnostics,
            Self::RetryWritableStorage => Kind::Recovery,
            Self::InitializeWorkspace { .. } => Kind::Metadata,
            Self::AdmitRun { .. } | Self::CancelRun { .. } => Kind::RunTransition,
            Self::FinishRun { .. } => Kind::FinishedRun,
            Self::StartRun { .. } => Kind::Run,
            Self::GetRun { .. } => Kind::OptionalRun,
            Self::ListRecoverableRuns => Kind::Runs,
            Self::ListNativeHumanObservations => Kind::NativeHumanObservations,
            Self::SaveHarnessSession { .. } => Kind::HarnessSession,
            Self::GetHarnessSession { .. } => Kind::OptionalHarnessSession,
            Self::ListHarnessSessions { .. } => Kind::HarnessSessions,
            Self::SaveHarnessLineage { .. }
            | Self::SaveCompactionCheckpoint { .. }
            | Self::SaveMemoryProviderStatus { .. } => Kind::JsonObject,
            Self::ListHarnessLineage { .. } | Self::ListCompactionCheckpoints { .. } => Kind::JsonObjects,
            Self::GetMemoryProviderStatus { .. } => Kind::OptionalJsonObject,
            Self::LoadClientWorkspaceState { .. } => Kind::ClientLoad,
            Self::SaveClientWorkspaceIntent { .. } => Kind::ClientSave,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReadyDto {
    ready: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WritableStorageRecoveryDto {
    recovered: bool,
    writable: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WorkspaceMetadataDto {
    ready: bool,
    schema_version: usize,
    host_epoch: String,
    host_device_id: String,
}

#[derive(Clone)]
enum PairingResponseKind {
    Stored,
    Devices,
    Revoked,
    Restored,
    Removed,
    OptionalDevice,
}

impl PairingRepositoryRequest {
    fn response_kind(&self) -> PairingResponseKind {
        match self {
            Self::PairDevice { .. } => PairingResponseKind::Stored,
            Self::ListPairedDevices {} => PairingResponseKind::Devices,
            Self::RevokeDevice { .. } => PairingResponseKind::Revoked,
            Self::RestoreDevice { .. } => PairingResponseKind::Restored,
            Self::RemoveDevice { .. } => PairingResponseKind::Removed,
            Self::GetPairedDevice { .. } => PairingResponseKind::OptionalDevice,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ConversationRunDto {
    run_id: String,
    conversation_id: String,
    user_message_id: String,
    assistant_message_id: String,
    requested_by_device_id: String,
    harness_kind: String,
    state: String,
    started_at: Option<String>,
    finished_at: Option<String>,
    error_code: Option<String>,
    error_message: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct NativeHumanObservationDto {
    run: ConversationRunDto,
    owner: RecoveredRunOwner,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RunTransitionDto {
    duplicate: bool,
    run: ConversationRunDto,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct FinishedRunDto {
    duplicate: bool,
    run: ConversationRunDto,
    cancellation_wins: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct HarnessSessionDto {
    conversation_id: String,
    adapter_id: String,
    harness_kind: String,
    harness_session_id: String,
    state: String,
    updated_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    cwd: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    bot_history_after_seq: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PairingStoredDto {
    stored: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PairingRevokedDto {
    revoked: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PairingRestoredDto {
    restored: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PairingRemovedDto {
    removed: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ClientLoadDto {
    status: String,
    intent: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ClientSaveDto {
    stored: bool,
    intent_stored: bool,
    error: Option<ClientStorageErrorDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ClientStorageErrorDto {
    code: String,
    message: String,
    recoverable: bool,
}

fn typed_workspace_payload<T>(payload: Value, label: &str) -> Result<Value, String>
where
    T: serde::de::DeserializeOwned + Serialize,
{
    let typed = serde_json::from_value::<T>(payload)
        .map_err(|error| format!("validate typed {label} response: {error}"))?;
    serde_json::to_value(typed)
        .map_err(|error| format!("serialize typed {label} response: {error}"))
}

fn validate_workspace_response(
    kind: WorkspaceResponseKind,
    payload: Value,
) -> Result<Value, String> {
    use WorkspaceResponseKind as Kind;
    match kind {
        Kind::Ready => typed_workspace_payload::<ReadyDto>(payload, "ready"),
        Kind::Diagnostics => typed_workspace_payload::<WorkspaceDiagnostics>(payload, "workspace diagnostics"),
        Kind::Recovery => typed_workspace_payload::<WritableStorageRecoveryDto>(payload, "writable storage recovery"),
        Kind::Metadata => typed_workspace_payload::<WorkspaceMetadataDto>(payload, "workspace metadata"),
        Kind::RunTransition => typed_workspace_payload::<RunTransitionDto>(payload, "run transition"),
        Kind::FinishedRun => typed_workspace_payload::<FinishedRunDto>(payload, "finished run"),
        Kind::Run => typed_workspace_payload::<ConversationRunDto>(payload, "run"),
        Kind::OptionalRun => typed_workspace_payload::<Option<ConversationRunDto>>(payload, "optional run"),
        Kind::Runs => typed_workspace_payload::<Vec<ConversationRunDto>>(payload, "recoverable runs"),
        Kind::NativeHumanObservations => {
            typed_workspace_payload::<Vec<NativeHumanObservationDto>>(payload, "native human observations")
        }
        Kind::HarnessSession => typed_workspace_payload::<HarnessSessionDto>(payload, "harness session"),
        Kind::OptionalHarnessSession => {
            typed_workspace_payload::<Option<HarnessSessionDto>>(payload, "optional harness session")
        }
        Kind::HarnessSessions => typed_workspace_payload::<Vec<HarnessSessionDto>>(payload, "harness sessions"),
        Kind::JsonObject => typed_workspace_payload::<serde_json::Map<String, Value>>(payload, "JSON object"),
        Kind::JsonObjects => {
            typed_workspace_payload::<Vec<serde_json::Map<String, Value>>>(payload, "JSON object list")
        }
        Kind::OptionalJsonObject => {
            typed_workspace_payload::<Option<serde_json::Map<String, Value>>>(payload, "optional JSON object")
        }
        Kind::ClientLoad => {
            let payload = typed_workspace_payload::<ClientLoadDto>(payload, "client workspace load")?;
            let load = serde_json::from_value::<ClientLoadDto>(payload.clone())
                .map_err(|error| format!("validate typed client workspace load: {error}"))?;
            if !matches!(load.status.as_str(), "ready" | "empty") {
                return Err("validate typed client workspace load: status is invalid".to_string());
            }
            validate_client_workspace_intent(&load.intent)
                .map_err(|error| format!("validate typed client workspace load: {error}"))?;
            Ok(payload)
        }
        Kind::ClientSave => typed_workspace_payload::<ClientSaveDto>(payload, "client workspace save"),
    }
}

fn validate_pairing_response(kind: PairingResponseKind, payload: Value) -> Result<Value, String> {
    match kind {
        PairingResponseKind::Stored => {
            typed_workspace_payload::<PairingStoredDto>(payload, "pairing stored")
        }
        PairingResponseKind::Devices => {
            typed_workspace_payload::<Vec<PairingDeviceRecord>>(payload, "paired devices")
        }
        PairingResponseKind::Revoked => {
            typed_workspace_payload::<PairingRevokedDto>(payload, "pairing revocation")
        }
        PairingResponseKind::Restored => {
            typed_workspace_payload::<PairingRestoredDto>(payload, "pairing restoration")
        }
        PairingResponseKind::Removed => {
            typed_workspace_payload::<PairingRemovedDto>(payload, "pairing removal")
        }
        PairingResponseKind::OptionalDevice => {
            typed_workspace_payload::<Option<PairingDeviceRecord>>(
                payload,
                "optional paired device",
            )
        }
    }
}

impl From<WorkspaceRepositoryRequest> for RepositoryRequest {
    fn from(request: WorkspaceRepositoryRequest) -> Self {
        use WorkspaceRepositoryRequest as Workspace;
        match request {
            Workspace::Initialize => Self::Initialize,
            Workspace::WorkspaceDiagnostics => Self::WorkspaceDiagnostics,
            Workspace::RetryWritableStorage => Self::RetryWritableStorage,
            Workspace::ListRecoverableRuns => Self::ListRecoverableRuns,
            Workspace::ListNativeHumanObservations => Self::ListNativeHumanObservations,
            Workspace::InitializeWorkspace { host_device_id } => Self::InitializeWorkspace { host_device_id },
            Workspace::AdmitRun { request } => Self::AdmitRun { request },
            Workspace::StartRun { request } => Self::StartRun { request },
            Workspace::FinishRun { request } => Self::FinishRun { request },
            Workspace::CancelRun { request } => Self::CancelRun { request },
            Workspace::GetRun { run_id } => Self::GetRun { run_id },
            Workspace::SaveHarnessSession { request } => Self::SaveHarnessSession { request },
            Workspace::GetHarnessSession { conversation_id, adapter_id } => Self::GetHarnessSession { conversation_id, adapter_id },
            Workspace::ListHarnessSessions { adapter_id } => Self::ListHarnessSessions { adapter_id },
            Workspace::SaveHarnessLineage { request } => Self::SaveHarnessLineage { request },
            Workspace::ListHarnessLineage { logical_assistant_id } => Self::ListHarnessLineage { logical_assistant_id },
            Workspace::SaveCompactionCheckpoint { request } => Self::SaveCompactionCheckpoint { request },
            Workspace::ListCompactionCheckpoints { logical_assistant_id } => Self::ListCompactionCheckpoints { logical_assistant_id },
            Workspace::SaveMemoryProviderStatus { request } => Self::SaveMemoryProviderStatus { request },
            Workspace::GetMemoryProviderStatus { logical_assistant_id } => Self::GetMemoryProviderStatus { logical_assistant_id },
            Workspace::LoadClientWorkspaceState { host_device_id, host_epoch } => Self::LoadClientWorkspaceState { host_device_id, host_epoch },
            Workspace::SaveClientWorkspaceIntent { host_device_id, host_epoch, intent } => Self::SaveClientWorkspaceIntent { host_device_id, host_epoch, intent },
        }
    }
}

impl From<PairingRepositoryRequest> for RepositoryRequest {
    fn from(request: PairingRepositoryRequest) -> Self {
        match request {
            PairingRepositoryRequest::PairDevice { record } => Self::PairDevice {
                record: serde_json::to_value(record)
                    .expect("typed pairing records always serialize"),
            },
            PairingRepositoryRequest::ListPairedDevices {} => Self::ListPairedDevices,
            PairingRepositoryRequest::RevokeDevice {
                device_id,
                revoked_at,
            } => Self::RevokeDevice {
                device_id,
                revoked_at,
            },
            PairingRepositoryRequest::RestoreDevice { device_id, expected_revoked_at } => {
                Self::RestoreDevice { device_id, expected_revoked_at }
            }
            PairingRepositoryRequest::RemoveDevice { device_id } => {
                Self::RemoveDevice { device_id }
            }
            PairingRepositoryRequest::GetPairedDevice { device_id } => {
                Self::GetPairedDevice { device_id }
            }
        }
    }
}

fn execute(app: &tauri::AppHandle, request: RepositoryRequest) -> Result<Value, String> {
    execute_with_mode(app, request, false)
}

pub fn execute_workspace(
    app: &tauri::AppHandle,
    request: WorkspaceRepositoryRequest,
) -> Result<WorkspaceRepositoryResponse, String> {
    let response_kind = request.response_kind();
    let payload = validate_workspace_response(response_kind, execute(app, request.into())?)?;
    Ok(WorkspaceRepositoryResponse { payload })
}

pub fn execute_workspace_client(
    app: &tauri::AppHandle,
    request: WorkspaceRepositoryRequest,
) -> Result<WorkspaceRepositoryResponse, String> {
    let response_kind = request.response_kind();
    let payload = validate_workspace_response(response_kind, execute_client(app, request.into())?)?;
    Ok(WorkspaceRepositoryResponse { payload })
}

pub fn execute_pairing(
    app: &tauri::AppHandle,
    request: PairingRepositoryRequest,
) -> Result<PairingRepositoryResponse, String> {
    let response_kind = request.response_kind();
    let payload = validate_pairing_response(response_kind, execute(app, request.into())?)?;
    Ok(PairingRepositoryResponse { payload })
}

fn execute_client(app: &tauri::AppHandle, request: RepositoryRequest) -> Result<Value, String> {
    execute_with_mode(app, request, true)
}

fn execute_with_mode(
    app: &tauri::AppHandle,
    request: RepositoryRequest,
    client_only: bool,
) -> Result<Value, String> {
    let maintain_media = matches!(
        &request,
        RepositoryRequest::Initialize
            | RepositoryRequest::FinishRun { .. }
    );
    let path = repository_path(app)?;
    let mode = if client_only {
        RepositoryMode::Client
    } else {
        RepositoryMode::Host
    };
    let repositories = REPOSITORIES.get_or_init(|| Mutex::new(HashMap::new()));
    if matches!(&request, RepositoryRequest::WorkspaceDiagnostics) {
        let repository = repositories
            .lock()
            .map_err(|_| "Assistant conversation repository registry is poisoned.".to_string())?
            .get(&path)
            .cloned();
        let diagnostics = if let Some(repository) = repository {
            repository
                .lock()
                .map_err(|_| "Assistant conversation repository is poisoned.".to_string())?
                .workspace_diagnostics()
                .map_err(|error| error.to_string())?
        } else {
            let state = diagnostics::existing_state(&path, mode)
                .unwrap_or_else(|| diagnostics::state_for(&path, mode));
            state.snapshot(RepositoryCounts::default())
        };
        return serde_json::to_value(diagnostics)
            .map_err(|_| "serialize redacted conversation diagnostics".to_string());
    }
    let repository = shared_repository(&path, client_only)?;
    let mut repository = repository
        .lock()
        .map_err(|_| "Assistant conversation repository is poisoned.".to_string())?;
    let result = if client_only {
        repository.execute_client(request)
    } else {
        repository.execute(request)
    };
    // Maintenance follows the committed mutation under the canonical owner lock.
    // A file error must never turn an accepted command into a failed command.
    // Deterministic E2E repositories must not sweep the ordinary app media root.
    if result.is_ok()
        && maintain_media
        && std::env::var("VITE_ASSISTANT_E2E").ok().as_deref() != Some("1")
    {
        if let Ok(root) = app.path().app_local_data_dir() {
            if repository
                .maintain_result_media(&root.join("tool-result-images"), false)
                .is_err()
            {
                eprintln!("[assistant-media] Retention cleanup deferred.");
            }
        }
    }
    result.map_err(|error| error.to_string())
}

/// Native credentials for one replica request, resolved by the app under the
/// repository lock from its own credential store, never from the webview.
pub struct ReplicaCredentials {
    pub signing_key: Option<p256::ecdsa::SigningKey>,
    pub marks: Box<dyn replica_store::AuthoringMarks>,
    pub client_enrollment: Option<replica_store::ClientEnrollment>,
}

/// Replicated-history requests against the app's conversation
/// database, under the same owner lock as every other repository request.
/// `resolve` reads the device's signing key, keychain marks and (for clients)
/// stored enrollment; it receives the connection so a host can find its own
/// device id.
pub fn execute_replica(
    app: &tauri::AppHandle,
    request: replica_store::ReplicaRequest,
    client_only: bool,
    resolve: impl FnOnce(&rusqlite::Connection) -> Result<ReplicaCredentials, String>,
) -> Result<Value, String> {
    let path = repository_path(app)?;
    let repository = shared_repository(&path, client_only)?;
    let mut repository = repository
        .lock()
        .map_err(|_| "Assistant conversation repository is poisoned.".to_string())?;
    let credentials = resolve(&repository.connection)?;
    let now_ms = chrono::Utc::now().timestamp_millis().max(0) as u64;
    replica_store::execute(
        &mut repository.connection,
        request,
        &replica_store::RequestContext {
            database_path: Some(&path),
            signing_key: credentials.signing_key.as_ref(),
            marks: credentials.marks.as_ref(),
            client_enrollment: credentials.client_enrollment.as_ref(),
            pairing_authority: !client_only,
            now_ms,
        },
    )
    .map_err(|error| error.to_string())
}

fn shared_repository(path: &Path, client_only: bool) -> Result<Arc<Mutex<Repository>>, String> {
    let repositories = REPOSITORIES.get_or_init(|| Mutex::new(HashMap::new()));
    let mut repositories = repositories
        .lock()
        .map_err(|_| "Assistant conversation repository registry is poisoned.".to_string())?;
    if let Some(repository) = repositories.get(path) {
        return Ok(Arc::clone(repository));
    }
    let repository = Arc::new(Mutex::new(
        if client_only { Repository::open_client(path) } else { Repository::open(path) }
            .map_err(|error| error.to_string())?,
    ));
    repositories.insert(path.to_path_buf(), Arc::clone(&repository));
    Ok(repository)
}

/// Setup can check the current workspace's projection before the WebView starts.
/// This read does not require a device signing key.
pub fn has_replicated_model_configs(app: &tauri::AppHandle) -> Result<bool, String> {
    let path = repository_path(app)?;
    if !path.is_file() { return Ok(false); }
    let repository = shared_repository(&path, false)?;
    let repository = repository
        .lock()
        .map_err(|_| "Assistant conversation repository is poisoned.".to_string())?;
    repository.connection.query_row(
        "SELECT EXISTS (
            SELECT 1 FROM replica_model_configs AS configs
            JOIN replica_workspace AS workspace ON workspace.workspace_id = configs.workspace_id
            WHERE workspace.singleton = 1 AND json_extract(configs.event_json, '$.kind') = 'model_config_put'
        )",
        [],
        |row| row.get(0),
    ).map_err(|error| error.to_string())
}

/// The host's device id, for resolving its signing identity.
pub fn replica_host_device_id(connection: &rusqlite::Connection) -> Result<Option<String>, String> {
    connection
        .query_row("SELECT host_device_id FROM workspace_metadata WHERE singleton = 1", [], |row| row.get::<_, Option<String>>(0))
        .optional()
        .map(Option::flatten)
        .map_err(|error| error.to_string())
}

fn repository_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let default_directory = app
        .path()
        .app_data_dir()
        .map_err(|error| format!("resolve Assistant app data directory: {error}"))?;
    let directory = resolve_conversation_repository_directory(
        default_directory,
        std::env::var("VITE_ASSISTANT_E2E").ok().as_deref() == Some("1"),
        std::env::var_os("ASSISTANT_E2E_CONVERSATION_DIR"),
    )?;
    std::fs::create_dir_all(&directory)
        .map_err(|error| format!("create Assistant app data directory: {error}"))?;
    set_owner_only_directory_permissions(&directory)?;
    Ok(directory.join("assistant-conversations.sqlite3"))
}

fn resolve_conversation_repository_directory(
    default_directory: PathBuf,
    e2e_enabled: bool,
    e2e_directory: Option<std::ffi::OsString>,
) -> Result<PathBuf, String> {
    if !e2e_enabled {
        return Ok(default_directory);
    }
    let directory = e2e_directory
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .ok_or_else(|| {
            "ASSISTANT_E2E_CONVERSATION_DIR is required when VITE_ASSISTANT_E2E=1.".to_string()
        })?;
    if !directory.is_absolute() {
        return Err("ASSISTANT_E2E_CONVERSATION_DIR must be an absolute path.".to_string());
    }
    Ok(directory)
}

struct Repository {
    connection: Connection,
    mode: RepositoryMode,
    diagnostics: Arc<DiagnosticsState>,
    last_media_maintenance: Option<Instant>,
}

impl Repository {
    fn maintain_result_media(
        &mut self,
        root: &Path,
        force: bool,
    ) -> Result<Option<assistant_result_media_store::CleanupStats>, String> {
        if !force
            && self.last_media_maintenance.is_some_and(|time| {
                time.elapsed() < std::time::Duration::from_secs(3600)
            })
        {
            return Ok(None);
        }
        self.last_media_maintenance = Some(Instant::now());
        result_media::cleanup(&self.connection, root).map(Some)
    }

    fn open(path: &Path) -> rusqlite::Result<Self> {
        Self::open_with_mode(path, false)
    }

    fn open_client(path: &Path) -> rusqlite::Result<Self> {
        Self::open_with_mode(path, true)
    }

    fn open_with_mode(path: &Path, client_only: bool) -> rusqlite::Result<Self> {
        let mode = if client_only {
            RepositoryMode::Client
        } else {
            RepositoryMode::Host
        };
        let diagnostics = diagnostics::state_for(path, mode);
        diagnostics.record_open_step(MigrationStep::OpenDatabase, 0);
        let result = (|| {
            let mut connection = Connection::open(path)?;
            connection.busy_timeout(std::time::Duration::from_secs(5))?;
            connection.pragma_update(None, "trusted_schema", "OFF")?;
            diagnostics.record_open_step(MigrationStep::ReadSchemaVersion, 0);
            let previous_version =
                connection.query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0))?;
            diagnostics.record_open_step(
                MigrationStep::ReadSchemaVersion,
                previous_version.max(0) as usize,
            );
            if previous_version > CURRENT_SCHEMA_VERSION as i64 {
                return Err(invalid(
                    "conversation database was created by a newer Assistant version; downgrade is refused",
                ));
            }
            connection.pragma_update(None, "application_id", SQLITE_APPLICATION_ID)?;
            connection.pragma_update(None, "journal_mode", "WAL")?;
            connection.pragma_update(None, "foreign_keys", "ON")?;
            connection.pragma_update(None, "synchronous", "NORMAL")?;
            connection.pragma_update(None, "wal_autocheckpoint", 1000_i64)?;
            connection.pragma_update(None, "journal_size_limit", 16_i64 * 1024 * 1024)?;

            diagnostics.record_open_step(
                MigrationStep::ApplyMigrations,
                previous_version.max(0) as usize,
            );
            verify_quick_check(&connection)?;
            diagnostics.record_quick_check(true);
            backup_before_schema_reset(&connection, path, previous_version)?;
            create_schema(&mut connection, previous_version)?;
            profile_lifecycle::purge(&mut connection)?;
            replica_store::ensure_device_runtime_states(&mut connection)?;
            replica_store::rebuild_forked_settings(&mut connection)
                .map_err(|error| invalid(&format!("rebuild settings after a fork: {error}")))?;
            diagnostics
                .record_open_step(MigrationStep::VerifyPostMigration, CURRENT_SCHEMA_VERSION);
            verify_quick_check(&connection)?;
            diagnostics.record_quick_check(true);
            diagnostics.record_open_step(MigrationStep::SecurePermissions, CURRENT_SCHEMA_VERSION);
            set_owner_only_file_permissions(path)
                .map_err(|error| invalid(&format!("secure conversation database: {error}")))?;
            Ok(Self {
                connection,
                mode,
                diagnostics: Arc::clone(&diagnostics),
                last_media_maintenance: None,
            })
        })();
        match result {
            Ok(repository) => {
                diagnostics.record_open_success(CURRENT_SCHEMA_VERSION);
                Ok(repository)
            }
            Err(error) => {
                diagnostics.record_open_failure(&error);
                Err(error)
            }
        }
    }

    fn execute_client(&mut self, request: RepositoryRequest) -> rusqlite::Result<Value> {
        if !matches!(
            &request,
            RepositoryRequest::Initialize
                | RepositoryRequest::LoadClientWorkspaceState { .. }
                | RepositoryRequest::SaveClientWorkspaceIntent { .. }
                | RepositoryRequest::WorkspaceDiagnostics
                | RepositoryRequest::RetryWritableStorage
        ) {
            return Err(invalid(
                "mobile clients cannot mutate host conversation workspace state",
            ));
        }
        self.execute(request)
    }

    fn execute(&mut self, request: RepositoryRequest) -> rusqlite::Result<Value> {
        let started = Instant::now();
        if request.is_durable_write() {
            if let Err(error) = self.diagnostics.ensure_write_capacity() {
                let result =
                    if matches!(&request, RepositoryRequest::SaveClientWorkspaceIntent { .. })
                        && is_storage_full_error(&error)
                    {
                        Ok(client_workspace_storage_full_result(false))
                    } else {
                        Err(error)
                    };
                self.diagnostics
                    .record_operation(started.elapsed(), &result);
                return result;
            }
        }
        let result = self.execute_inner(request);
        if result
            .as_ref()
            .ok()
            .and_then(|value| value.get("duplicate"))
            .and_then(Value::as_bool)
            == Some(true)
        {
            self.diagnostics.record_duplicate();
        }
        self.diagnostics
            .record_operation(started.elapsed(), &result);
        result
    }

    fn initialize_workspace(&self, host_device_id: &str) -> rusqlite::Result<Value> {
        require_non_empty(host_device_id, "host device id")?;
        initialize_workspace_metadata(&self.connection)?;
        let (host_epoch, existing_host) = self.connection.query_row(
            "SELECT host_epoch, host_device_id
             FROM workspace_metadata WHERE singleton = 1",
            [],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?)),
        )?;
        if existing_host
            .as_deref()
            .is_some_and(|existing| existing != host_device_id)
        {
            return Err(invalid(
                "workspace host changed without an explicit host migration",
            ));
        }
        self.connection.execute(
            "UPDATE workspace_metadata
             SET host_device_id = COALESCE(host_device_id, ?1),
                 schema_version = ?2
             WHERE singleton = 1",
            params![host_device_id, CURRENT_SCHEMA_VERSION as i64],
        )?;
        Ok(json!({
            "ready": true,
            "schemaVersion": CURRENT_SCHEMA_VERSION,
            "hostEpoch": host_epoch,
            "hostDeviceId": host_device_id,
        }))
    }

    fn save_harness_session(&self, request: &HarnessSessionRequest) -> rusqlite::Result<Value> {
        validate_harness_session(request)?;
        let previous: Option<(String, String)> = self
            .connection
            .query_row(
                "SELECT harness_session_id, metadata_json FROM conversation_harness_sessions
                 WHERE conversation_id = ?1 AND adapter_id = ?2",
                params![request.conversation_id, request.adapter_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;
        // Omitted fields keep their stored value. A watermark only describes
        // the session it was read from, so a different session drops it.
        let mut metadata = previous
            .as_ref()
            .and_then(|(_, stored)| serde_json::from_str::<Value>(stored).ok())
            .filter(Value::is_object)
            .unwrap_or_else(|| json!({}));
        if let Some(fields) = metadata.as_object_mut() {
            if previous.as_ref().is_some_and(|(session, _)| *session != request.harness_session_id) {
                fields.remove("botHistoryAfterSeq");
            }
            if let Some(cwd) = &request.cwd {
                fields.insert("cwd".into(), json!(cwd));
            }
            if let Some(seq) = request.bot_history_after_seq {
                fields.insert("botHistoryAfterSeq".into(), json!(seq));
            }
        }
        let metadata = metadata.to_string();
        self.connection.execute(
            "INSERT INTO conversation_harness_sessions(
               conversation_id, adapter_id, harness_kind, harness_session_id,
               state, metadata_json, updated_at_ms
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
             ON CONFLICT(conversation_id, adapter_id) DO UPDATE SET
               harness_kind = excluded.harness_kind,
               harness_session_id = excluded.harness_session_id,
               state = excluded.state,
               metadata_json = excluded.metadata_json,
               updated_at_ms = excluded.updated_at_ms",
            params![
                request.conversation_id,
                request.adapter_id,
                request.harness_kind,
                request.harness_session_id,
                request.state,
                metadata,
                request.updated_at_ms,
            ],
        )?;
        self.get_harness_session(&request.conversation_id, &request.adapter_id)
    }

    fn get_harness_session(
        &self,
        conversation_id: &str,
        adapter_id: &str,
    ) -> rusqlite::Result<Value> {
        require_non_empty(conversation_id, "conversation id")?;
        require_non_empty(adapter_id, "adapter id")?;
        self.connection
            .query_row(
                "SELECT conversation_id, adapter_id, harness_kind,
                        harness_session_id, state, updated_at_ms, metadata_json
                 FROM conversation_harness_sessions
                 WHERE conversation_id = ?1 AND adapter_id = ?2",
                params![conversation_id, adapter_id],
                |row| {
                    let updated_at_ms = row.get::<_, i64>(5)?;
                    let metadata: Value = serde_json::from_str(&row.get::<_, String>(6)?)
                        .unwrap_or_else(|_| json!({}));
                    let mut result = json!({
                        "conversationId": row.get::<_, String>(0)?,
                        "adapterId": row.get::<_, String>(1)?,
                        "harnessKind": row.get::<_, String>(2)?,
                        "harnessSessionId": row.get::<_, String>(3)?,
                        "state": row.get::<_, String>(4)?,
                        "updatedAt": format_timestamp_ms(updated_at_ms)?,
                    });
                    if let Some(cwd) = metadata.get("cwd").and_then(Value::as_str) {
                        result["cwd"] = json!(cwd);
                    }
                    if let Some(seq) = metadata.get("botHistoryAfterSeq").and_then(Value::as_i64) {
                        result["botHistoryAfterSeq"] = json!(seq);
                    }
                    Ok(result)
                },
            )
            .optional()
            .map(|value| value.unwrap_or(Value::Null))
    }

    fn save_assistant_record(
        &self,
        table: &str,
        id_field: &str,
        request: &Value,
    ) -> rusqlite::Result<Value> {
        let field = if id_field == "lineageEntryId" {
            "entry"
        } else {
            "checkpoint"
        };
        let record = request
            .get(field)
            .ok_or_else(|| invalid("assistant record payload is missing"))?;
        let record_id = required_string(record, id_field)?;
        let logical_assistant_id = required_string(record, "logicalAssistantId")?;
        let conversation_id = required_string(record, "conversationId")?;
        let created_at = required_string(record, "createdAt")?;
        let created_at_ms = parse_timestamp_ms(created_at)
            .ok_or_else(|| invalid("assistant record timestamp is invalid"))?;
        let encoded = encode_record(record)?;
        if encoded.len() > 65_536 {
            return Err(invalid("assistant record exceeds the size limit"));
        }
        let existing = self
            .connection
            .query_row(
                &format!("SELECT record_json FROM {table} WHERE record_id = ?1"),
                params![record_id],
                |row| row.get::<_, String>(0),
            )
            .optional()?;
        if let Some(existing) = existing {
            if existing != encoded {
                return Err(invalid(
                    "assistant record id was reused with different content",
                ));
            }
            return parse_stored_json_result(&existing);
        }
        self.connection.execute(
            &format!(
                "INSERT INTO {table}(
                   record_id, logical_assistant_id, conversation_id,
                   created_at_ms, record_json
                 ) VALUES (?1, ?2, ?3, ?4, ?5)"
            ),
            params![
                record_id,
                logical_assistant_id,
                conversation_id,
                created_at_ms,
                encoded,
            ],
        )?;
        Ok(record.clone())
    }

    fn list_assistant_records(
        &self,
        table: &str,
        logical_assistant_id: &str,
    ) -> rusqlite::Result<Value> {
        require_non_empty(logical_assistant_id, "logical assistant id")?;
        let mut statement = self.connection.prepare(&format!(
            "SELECT record_json FROM {table}
             WHERE logical_assistant_id = ?1
             ORDER BY created_at_ms ASC, record_id ASC"
        ))?;
        let records = statement
            .query_map(params![logical_assistant_id], |row| {
                parse_stored_json_result(&row.get::<_, String>(0)?)
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(Value::Array(records))
    }

    fn save_memory_provider_status(&self, request: &Value) -> rusqlite::Result<Value> {
        let logical_assistant_id = required_string(request, "logicalAssistantId")?;
        let status = request
            .get("status")
            .ok_or_else(|| invalid("memory provider status is missing"))?;
        let provider_id = required_string(status, "providerId")?;
        let updated_at = required_string(status, "updatedAt")?;
        let updated_at_ms = parse_timestamp_ms(updated_at)
            .ok_or_else(|| invalid("memory provider status timestamp is invalid"))?;
        let encoded = encode_record(status)?;
        if encoded.len() > 65_536 {
            return Err(invalid("memory provider status exceeds the size limit"));
        }
        self.connection.execute(
            "INSERT INTO assistant_memory_provider_status(
               logical_assistant_id, provider_id, updated_at_ms, status_json
             ) VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(logical_assistant_id) DO UPDATE SET
               provider_id = excluded.provider_id,
               updated_at_ms = excluded.updated_at_ms,
               status_json = excluded.status_json",
            params![logical_assistant_id, provider_id, updated_at_ms, encoded,],
        )?;
        Ok(status.clone())
    }

    fn get_memory_provider_status(&self, logical_assistant_id: &str) -> rusqlite::Result<Value> {
        require_non_empty(logical_assistant_id, "logical assistant id")?;
        self.connection
            .query_row(
                "SELECT status_json FROM assistant_memory_provider_status
                 WHERE logical_assistant_id = ?1",
                params![logical_assistant_id],
                |row| parse_stored_json_result(&row.get::<_, String>(0)?),
            )
            .optional()
            .map(|value| value.unwrap_or(Value::Null))
    }

    fn load_client_workspace_state(
        &self,
        host_device_id: &str,
        host_epoch: &str,
    ) -> rusqlite::Result<Value> {
        validate_client_workspace_projection_key(host_device_id, host_epoch)?;
        let (active_conversation_id, drafts, outbox) =
            load_client_workspace_local_intent(&self.connection, host_device_id, host_epoch)?;
        let empty = active_conversation_id.is_none()
            && drafts.as_object().is_none_or(|value| value.is_empty())
            && outbox.as_array().is_none_or(|value| value.is_empty());
        let mut intent = json!({ "drafts": drafts, "outbox": outbox });
        if let Some(active) = active_conversation_id {
            intent["activeConversationId"] = Value::String(active);
        }
        Ok(json!({ "status": if empty { "empty" } else { "ready" }, "intent": intent }))
    }

    fn save_client_workspace_intent(
        &self,
        host_device_id: &str,
        host_epoch: &str,
        intent: &Value,
    ) -> rusqlite::Result<Value> {
        validate_client_workspace_projection_key(host_device_id, host_epoch)?;
        validate_client_workspace_intent(intent)?;
        if !self.diagnostics.is_writable() {
            return Ok(client_workspace_storage_full_result(false));
        }
        match persist_client_workspace_local_intent(
            &self.connection,
            host_device_id,
            host_epoch,
            intent,
        ) {
            Ok(()) => Ok(json!({ "stored": true, "intentStored": true })),
            Err(error) if is_storage_full_error(&error) => {
                self.diagnostics.record_storage_full();
                Ok(client_workspace_storage_full_result(false))
            }
            Err(error) => Err(error),
        }
    }

    fn pair_device(&mut self, record: &Value) -> rusqlite::Result<Value> {
        let device_id = required_string(record, "deviceId")?;
        let host_device_id = required_string(record, "hostDeviceId")?;
        let signing_public_key = required_string(record, "signingPublicKey")?;
        let pairing_epoch = optional_string(record, "pairingEpoch");
        let paired_at = required_string(record, "pairedAt")?;
        parse_timestamp_ms(paired_at).ok_or_else(|| invalid("device enrollment timestamp is invalid"))?;
        let revoked_at = optional_string(record, "revokedAt");
        let transaction = self
            .connection
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let existing = transaction
            .query_row(
                "SELECT host_device_id, revoked_at FROM paired_devices WHERE device_id = ?1",
                params![device_id],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?)),
            )
            .optional()?;
        if existing.is_some_and(|(host, revoked)| host != host_device_id && revoked.is_none()) {
            return Err(invalid(
                "current pairing must be revoked before host migration",
            ));
        }
        let encoded = encode_record(record)?;
        transaction.execute(
            "INSERT INTO paired_devices(
               device_id, host_device_id, signing_public_key, paired_at,
               revoked_at, pairing_epoch, record_json
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
             ON CONFLICT(device_id) DO UPDATE SET
               host_device_id = excluded.host_device_id,
               signing_public_key = excluded.signing_public_key,
               paired_at = excluded.paired_at,
               revoked_at = excluded.revoked_at,
               pairing_epoch = excluded.pairing_epoch,
               record_json = excluded.record_json",
            params![
                device_id,
                host_device_id,
                signing_public_key,
                paired_at,
                revoked_at,
                pairing_epoch,
                encoded
            ],
        )?;
        transaction.commit()?;
        Ok(json!({ "stored": true }))
    }

    fn list_paired_devices(&self) -> rusqlite::Result<Value> {
        let mut statement = self.connection.prepare(
            "SELECT record_json, revoked_at FROM paired_devices ORDER BY paired_at DESC",
        )?;
        let records = statement
            .query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?
            .into_iter()
            .map(|(raw, revoked_at)| {
                let mut value = parse_stored_json_result(&raw)?;
                if let (Some(object), Some(revoked_at)) = (value.as_object_mut(), revoked_at) {
                    object.insert("revokedAt".into(), Value::String(revoked_at));
                }
                Ok(value)
            })
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(Value::Array(records))
    }

    fn execute_inner(&mut self, request: RepositoryRequest) -> rusqlite::Result<Value> {
        match request {
            RepositoryRequest::Initialize => Ok(json!({ "ready": true })),
            RepositoryRequest::WorkspaceDiagnostics => serde_json::to_value(self.workspace_diagnostics()?)
                .map_err(|_| invalid("serialize redacted conversation diagnostics")),
            RepositoryRequest::RetryWritableStorage => {
                let quick_check_ok = verify_quick_check(&self.connection).is_ok();
                let recovered = self.diagnostics.recover_writable_storage(quick_check_ok)?;
                Ok(json!({ "recovered": recovered, "writable": self.diagnostics.is_writable() }))
            }
            RepositoryRequest::InitializeWorkspace { host_device_id } => self.initialize_workspace(&host_device_id),
            RepositoryRequest::AdmitRun { request } => self.admit_run(&request),
            RepositoryRequest::StartRun { request } => self.start_run(&request),
            RepositoryRequest::FinishRun { request } => self.finish_run(&request),
            RepositoryRequest::CancelRun { request } => self.cancel_run(&request),
            RepositoryRequest::GetRun { run_id } => self.get_run(&run_id),
            RepositoryRequest::ListRecoverableRuns => self.list_recoverable_runs(),
            RepositoryRequest::ListNativeHumanObservations => self.list_native_human_observations(),
            RepositoryRequest::SaveHarnessSession { request } => self.save_harness_session(&request),
            RepositoryRequest::GetHarnessSession { conversation_id, adapter_id } => {
                self.get_harness_session(&conversation_id, &adapter_id)
            }
            RepositoryRequest::ListHarnessSessions { adapter_id } => self.list_harness_sessions(&adapter_id),
            RepositoryRequest::SaveHarnessLineage { request } => {
                self.save_assistant_record("assistant_harness_lineage", "lineageEntryId", &request)
            }
            RepositoryRequest::ListHarnessLineage { logical_assistant_id } => {
                self.list_assistant_records("assistant_harness_lineage", &logical_assistant_id)
            }
            RepositoryRequest::SaveCompactionCheckpoint { request } => {
                self.save_assistant_record("assistant_compaction_checkpoints", "checkpointId", &request)
            }
            RepositoryRequest::ListCompactionCheckpoints { logical_assistant_id } => {
                self.list_assistant_records("assistant_compaction_checkpoints", &logical_assistant_id)
            }
            RepositoryRequest::SaveMemoryProviderStatus { request } => self.save_memory_provider_status(&request),
            RepositoryRequest::GetMemoryProviderStatus { logical_assistant_id } => {
                self.get_memory_provider_status(&logical_assistant_id)
            }
            RepositoryRequest::LoadClientWorkspaceState { host_device_id, host_epoch } => {
                self.load_client_workspace_state(&host_device_id, &host_epoch)
            }
            RepositoryRequest::SaveClientWorkspaceIntent { host_device_id, host_epoch, intent } => {
                self.save_client_workspace_intent(&host_device_id, &host_epoch, &intent)
            }
            RepositoryRequest::PairDevice { record } => self.pair_device(&record),
            RepositoryRequest::ListPairedDevices => self.list_paired_devices(),
            RepositoryRequest::RevokeDevice {
                device_id,
                revoked_at,
            } => {
                self.connection.execute(
                    "UPDATE paired_devices SET revoked_at = ?2 WHERE device_id = ?1",
                    params![device_id, revoked_at],
                )?;
                Ok(json!({ "revoked": true }))
            }
            RepositoryRequest::GetPairedDevice { device_id } => {
                let record = self
                    .connection
                    .query_row(
                        "SELECT record_json, revoked_at FROM paired_devices WHERE device_id = ?1",
                        params![device_id],
                        |row| Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?)),
                    )
                    .optional()?;
                match record {
                    None => Ok(Value::Null),
                    Some((raw, revoked_at)) => {
                        let mut value = parse_stored_json_result(&raw)?;
                        if let (Some(object), Some(revoked_at)) =
                            (value.as_object_mut(), revoked_at)
                        {
                            object.insert("revokedAt".into(), Value::String(revoked_at));
                        }
                        Ok(value)
                    }
                }
            }
            RepositoryRequest::RestoreDevice { device_id, expected_revoked_at } => {
                // Restore only the exact revocation the user confirmed. A later
                // revocation must not be undone by a stale dialog or IPC retry.
                let changed = self.connection.execute(
                    "UPDATE paired_devices
                     SET revoked_at = NULL,
                         record_json = json_set(record_json, '$.revokedAt', NULL)
                     WHERE device_id = ?1 AND revoked_at = ?2",
                    params![device_id, expected_revoked_at],
                )?;
                let already_active = self.connection.query_row(
                    "SELECT EXISTS(SELECT 1 FROM paired_devices
                     WHERE device_id = ?1 AND revoked_at IS NULL)",
                    params![device_id],
                    |row| row.get::<_, bool>(0),
                )?;
                Ok(json!({ "restored": changed > 0 || already_active }))
            }
            RepositoryRequest::RemoveDevice { device_id } => {
                require_non_empty(&device_id, "device id")?;
                let removed = self.connection.execute(
                    "DELETE FROM paired_devices WHERE device_id = ?1",
                    params![device_id],
                )?;
                Ok(json!({ "removed": removed > 0 }))
            }
        }
    }

    fn list_harness_sessions(&self, adapter_id: &str) -> rusqlite::Result<Value> {
        require_non_empty(adapter_id, "adapter id")?;
        let mut statement = self.connection.prepare(
            "SELECT conversation_id FROM conversation_harness_sessions WHERE adapter_id = ?1 ORDER BY conversation_id",
        )?;
        let conversations = statement
            .query_map(params![adapter_id], |row| row.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(Value::Array(
            conversations
                .iter()
                .map(|conversation| self.get_harness_session(conversation, adapter_id))
                .collect::<rusqlite::Result<Vec<_>>>()?,
        ))
    }

    /// Counts only: nothing about content leaves the database.
    fn workspace_diagnostics(&self) -> rusqlite::Result<WorkspaceDiagnostics> {
        let client_projection = match self.mode {
            RepositoryMode::Host => None,
            RepositoryMode::Client => {
                let count = |table: &str| {
                    self.connection
                        .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| row.get::<_, i64>(0))
                        .map(nonnegative_u64)
                };
                Some(ClientProjectionCounts {
                    rebuild_required: false,
                    conversation_count: 0,
                    draft_count: count("client_workspace_drafts")?,
                    queued_command_count: count("client_workspace_signed_outbox")?,
                })
            }
        };
        let pending = client_projection.as_ref().map_or(0, |counts| counts.queued_command_count);
        Ok(self.diagnostics.snapshot(RepositoryCounts {
            current_cursor: 0,
            oldest_retained_cursor: 0,
            cursor_lag: None,
            retained_snapshot_count: 0,
            retained_snapshot_bytes: 0,
            outbox_pending: pending,
            outbox_leased: 0,
            outbox_retry_scheduled: 0,
            outbox_dead_letter: 0,
            client_projection,
        }))
    }
}

fn persist_client_workspace_local_intent(
    connection: &Connection,
    host_device_id: &str,
    host_epoch: &str,
    snapshot: &Value,
) -> rusqlite::Result<()> {
    let object = snapshot
        .as_object()
        .ok_or_else(|| invalid("client workspace snapshot must be an object"))?;
    let drafts = object
        .get("drafts")
        .and_then(Value::as_object)
        .ok_or_else(|| invalid("client workspace drafts are invalid"))?;
    let outbox = object
        .get("outbox")
        .and_then(Value::as_array)
        .ok_or_else(|| invalid("client workspace outbox is invalid"))?;
    let active_conversation_id = object.get("activeConversationId").and_then(Value::as_str);
    let updated_at_ms = chrono::Utc::now().timestamp_millis().max(0);
    let transaction = connection.unchecked_transaction()?;
    transaction.execute(
        "INSERT INTO client_workspace_ui_state(
           host_device_id, host_epoch, active_conversation_id, updated_at_ms
         ) VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(host_device_id, host_epoch) DO UPDATE SET
           active_conversation_id = excluded.active_conversation_id,
           updated_at_ms = excluded.updated_at_ms",
        params![
            host_device_id,
            host_epoch,
            active_conversation_id,
            updated_at_ms
        ],
    )?;
    transaction.execute(
        "DELETE FROM client_workspace_drafts
         WHERE host_device_id = ?1 AND host_epoch = ?2",
        params![host_device_id, host_epoch],
    )?;
    for (conversation_id, draft) in drafts {
        transaction.execute(
            "INSERT INTO client_workspace_drafts(
               host_device_id, host_epoch, conversation_id, draft_text, updated_at_ms
             ) VALUES (?1, ?2, ?3, ?4, ?5)",
            params![
                host_device_id,
                host_epoch,
                conversation_id,
                draft
                    .as_str()
                    .ok_or_else(|| invalid("client workspace draft is invalid"))?,
                updated_at_ms
            ],
        )?;
    }
    transaction.execute(
        "DELETE FROM client_workspace_signed_outbox
         WHERE host_device_id = ?1 AND host_epoch = ?2",
        params![host_device_id, host_epoch],
    )?;
    for record in outbox {
        let (command_id, conversation_id, expected_action, subject_digest) =
            validate_client_signed_outbox_record(record)?;
        transaction.execute(
            "INSERT INTO client_workspace_signed_outbox(
               host_device_id, host_epoch, command_id, conversation_id,
               expected_action, subject_digest, record_json, updated_at_ms
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![
                host_device_id,
                host_epoch,
                command_id,
                conversation_id,
                expected_action,
                subject_digest,
                encode_record(record)?,
                updated_at_ms
            ],
        )?;
    }
    transaction.commit()
}

fn load_client_workspace_local_intent(
    connection: &Connection,
    host_device_id: &str,
    host_epoch: &str,
) -> rusqlite::Result<(Option<String>, Value, Value)> {
    let active_conversation_id = connection
        .query_row(
            "SELECT active_conversation_id FROM client_workspace_ui_state
             WHERE host_device_id = ?1 AND host_epoch = ?2",
            params![host_device_id, host_epoch],
            |row| row.get::<_, Option<String>>(0),
        )
        .optional()?
        .flatten();
    let drafts = {
        let mut statement = connection.prepare(
            "SELECT conversation_id, draft_text FROM client_workspace_drafts
             WHERE host_device_id = ?1 AND host_epoch = ?2
             ORDER BY conversation_id ASC",
        )?;
        let rows = statement
            .query_map(params![host_device_id, host_epoch], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Value::Object(
            rows.into_iter()
                .map(|(conversation_id, draft)| (conversation_id, Value::String(draft)))
                .collect(),
        )
    };
    let outbox = {
        let mut statement = connection.prepare(
            "SELECT record_json FROM client_workspace_signed_outbox
             WHERE host_device_id = ?1 AND host_epoch = ?2
             ORDER BY updated_at_ms ASC, command_id ASC",
        )?;
        let raws = statement
            .query_map(params![host_device_id, host_epoch], |row| {
                row.get::<_, String>(0)
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let mut records = Vec::with_capacity(raws.len());
        for raw in raws {
            let record = parse_stored_json_result(&raw)?;
            validate_client_signed_outbox_record(&record)?;
            records.push(record);
        }
        Value::Array(records)
    };
    Ok((active_conversation_id, drafts, outbox))
}

fn validate_client_signed_outbox_record(
    record: &Value,
) -> rusqlite::Result<(&str, &str, &str, &str)> {
    let object = record
        .as_object()
        .ok_or_else(|| invalid("client workspace outbox record is invalid"))?;
    let command_id =
        bounded_json_string(object.get("commandId"), 128, "client workspace command id")?;
    let conversation_id = bounded_json_string(
        object.get("conversationId"),
        128,
        "client workspace outbox conversation id",
    )?;
    let expected_action = bounded_json_string(
        object.get("expectedAction"),
        128,
        "client workspace expected action",
    )?;
    let subject_digest = bounded_json_string(
        object.get("subjectDigest"),
        64,
        "client workspace subject digest",
    )?;
    validate_digest(subject_digest, "client workspace subject digest")?;
    let envelope = object
        .get("envelope")
        .and_then(Value::as_object)
        .ok_or_else(|| invalid("client workspace signed envelope is invalid"))?;
    if envelope.get("payloadDigest").and_then(Value::as_str) != Some(subject_digest) {
        return Err(invalid(
            "client workspace outbox digest does not match its signed envelope",
        ));
    }
    let payload = envelope
        .get("payload")
        .and_then(Value::as_object)
        .ok_or_else(|| invalid("client workspace signed payload is invalid"))?;
    if payload.get("commandId").and_then(Value::as_str) != Some(command_id)
        || payload.get("conversationId").and_then(Value::as_str) != Some(conversation_id)
        || expected_client_mutation_action(payload.get("kind").and_then(Value::as_str))
            != Some(expected_action)
    {
        return Err(invalid(
            "client workspace outbox record does not match its signed command",
        ));
    }
    bounded_json_string(
        envelope.get("signature"),
        2048,
        "client workspace envelope signature",
    )?;
    Ok((command_id, conversation_id, expected_action, subject_digest))
}

fn expected_client_mutation_action(kind: Option<&str>) -> Option<&'static str> {
    match kind {
        Some("create_conversation") => Some("conversation.created"),
        Some("rename_conversation") => Some("conversation.renamed"),
        Some("archive_conversation") => Some("conversation.archived"),
        Some("restore_conversation") => Some("conversation.restored"),
        Some("submit_prompt") => Some("prompt.committed"),
        Some("cancel_run") => Some("run.cancelled"),
        Some("decide_approval") => Some("approval.applied"),
        _ => None,
    }
}

fn is_storage_full_error(error: &rusqlite::Error) -> bool {
    matches!(
        error,
        rusqlite::Error::SqliteFailure(code, _)
            if code.code == rusqlite::ErrorCode::DiskFull
    )
}

fn client_workspace_storage_full_result(intent_stored: bool) -> Value {
    json!({
        "stored": false,
        "intentStored": intent_stored,
        "error": {
            "code": "storage_full",
            "message": if intent_stored {
                "Local drafts and queued commands were saved, but the cached history could not be updated because the device is low on storage."
            } else {
                "The device does not have enough storage to save conversation state."
            },
            "recoverable": true
        }
    })
}

/// A consistent, private snapshot of the database, including committed WAL rows.
/// Publish only after checking it and never replace an existing backup.
pub fn backup_snapshot(source: &Connection, path: &Path) -> rusqlite::Result<()> {
    let io_error = |error: std::io::Error| invalid(&format!("save conversation backup: {error}"));
    let directory = path
        .parent()
        .ok_or_else(|| invalid("invalid conversation backup path"))?;
    let file = tempfile::NamedTempFile::new_in(directory).map_err(io_error)?;
    let mut destination = Connection::open(file.path())?;
    let backup = rusqlite::backup::Backup::new(source, &mut destination)?;
    if !matches!(backup.step(-1)?, rusqlite::backup::StepResult::Done) {
        return Err(invalid(
            "conversation backup could not finish while the database was busy",
        ));
    }
    drop(backup);
    verify_quick_check(&destination)?;
    destination.close().map_err(|(_, error)| error)?;
    file.as_file().sync_all().map_err(io_error)?;
    file.persist_noclobber(path)
        .map_err(|error| io_error(error.error))?;
    #[cfg(unix)]
    std::fs::File::open(directory)
        .and_then(|dir| dir.sync_all())
        .map_err(io_error)?;
    Ok(())
}

fn backup_before_schema_reset(
    connection: &Connection,
    path: &Path,
    version: i64,
) -> rusqlite::Result<()> {
    if version == CURRENT_SCHEMA_VERSION as i64 {
        return Ok(());
    }
    let has_tables = connection.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%')",
        [], |row| row.get::<_, bool>(0),
    )?;
    if !has_tables {
        return Ok(());
    }
    let mut name = path
        .file_name()
        .ok_or_else(|| invalid("invalid conversation database path"))?
        .to_os_string();
    name.push(format!(".pre-v{version}-{}.bak", Uuid::new_v4()));
    backup_snapshot(connection, &path.with_file_name(name))
}

/// There are no migrations: a database of another version
/// loses its tables and has them created again. Once a device has joined an
/// account, its replicated log and pairings stay: without them it would reuse
/// sequence numbers its peers already hold.
fn create_schema(connection: &mut Connection, previous_version: i64) -> rusqlite::Result<()> {
    // Additive: existing version-21 databases keep their log and gain this table.
    replica_store::ensure_cloud_providers(connection)?;
    if previous_version == CURRENT_SCHEMA_VERSION as i64 {
        return Ok(());
    }
    replica_store::ensure_writer_id(connection)?;
    // 22 retired `assistant-teto` (purged after this step on every open) and 23
    // lets a device replace its log. Moving the version makes an older binary,
    // which would write to the retired log, refuse this database. Tables stay.
    if matches!(previous_version, 21 | 22) {
        return connection.pragma_update(None, "user_version", CURRENT_SCHEMA_VERSION as i64);
    }
    connection.pragma_update(None, "foreign_keys", "OFF")?;
    let transaction = connection.transaction()?;
    let joined = table_exists(&transaction, "replica_workspace")?
        && transaction.query_row("SELECT EXISTS(SELECT 1 FROM replica_workspace)", [], |row| row.get::<_, bool>(0))?;
    let kept = if joined { "AND name NOT LIKE 'replica\\_%' ESCAPE '\\' AND tbl_name NOT LIKE 'replica\\_%' ESCAPE '\\' AND tbl_name <> 'paired_devices'" } else { "" };
    // Triggers first, then virtual tables, which remove their own shadow tables.
    for filter in ["type IN ('trigger', 'view')", "sql LIKE 'CREATE VIRTUAL TABLE%'", "type = 'table'"] {
        let objects = transaction
            .prepare(&format!("SELECT type, name FROM sqlite_master WHERE {filter} AND name NOT LIKE 'sqlite_%' {kept}"))?
            .query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        for (kind, name) in objects {
            transaction.execute_batch(&format!("DROP {kind} IF EXISTS \"{}\"", name.replace('"', "\"\"")))?;
        }
    }
    for schema in [SCHEMA, replica_log::SCHEMA, replica_store::SCHEMA, replica_store::RUN_SCHEMA] {
        transaction.execute_batch(schema)?;
    }
    transaction.pragma_update(None, "user_version", CURRENT_SCHEMA_VERSION as i64)?;
    transaction.commit()?;
    connection.pragma_update(None, "foreign_keys", "ON")
}

fn initialize_workspace_metadata(connection: &Connection) -> rusqlite::Result<()> {
    let created_at_ms = chrono::Utc::now().timestamp_millis().max(0);
    connection.execute(
        "INSERT OR IGNORE INTO workspace_metadata(
           singleton, schema_version, host_epoch, host_device_id, created_at_ms
         ) VALUES (1, ?1, ?2, NULL, ?3)",
        params![
            CURRENT_SCHEMA_VERSION as i64,
            Uuid::new_v4().to_string(),
            created_at_ms
        ],
    )?;
    connection.execute(
        "UPDATE workspace_metadata SET schema_version = ?1 WHERE singleton = 1",
        params![CURRENT_SCHEMA_VERSION as i64],
    )?;
    Ok(())
}

fn nonnegative_u64(value: i64) -> u64 {
    u64::try_from(value).unwrap_or_default()
}

fn validate_harness_session(request: &HarnessSessionRequest) -> rusqlite::Result<()> {
    require_non_empty(&request.conversation_id, "conversation id")?;
    require_non_empty(&request.adapter_id, "adapter id")?;
    require_non_empty(&request.harness_session_id, "harness session id")?;
    if request.cwd.as_ref().is_some_and(|cwd| {
        cwd.len() > 4096 || !Path::new(cwd).is_absolute() || cwd.contains('\0')
    }) {
        return Err(invalid("harness working directory is invalid"));
    }
    if !matches!(request.harness_kind.as_str(), "hermes" | "openclaw") {
        return Err(invalid("harness kind is invalid"));
    }
    if !matches!(
        request.state.as_str(),
        "active" | "recovering" | "unavailable" | "retired"
    ) || request.updated_at_ms < 0
    {
        return Err(invalid("harness session state is invalid"));
    }
    if request.bot_history_after_seq.is_some_and(|seq| seq < 0) {
        return Err(invalid("harness history watermark is invalid"));
    }
    Ok(())
}

fn verify_quick_check(connection: &Connection) -> rusqlite::Result<()> {
    let result = connection.query_row("PRAGMA quick_check", [], |row| row.get::<_, String>(0))?;
    if result == "ok" {
        Ok(())
    } else {
        Err(invalid(&format!(
            "conversation database integrity check failed: {result}"
        )))
    }
}

pub(crate) fn table_exists(connection: &Connection, table: &str) -> rusqlite::Result<bool> {
    connection
        .query_row(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1",
            params![table],
            |_| Ok(true),
        )
        .optional()
        .map(|value| value.unwrap_or(false))
}

fn require_non_empty(value: &str, label: &str) -> rusqlite::Result<()> {
    if value.trim().is_empty() {
        Err(invalid(&format!("{label} is required")))
    } else {
        Ok(())
    }
}

fn parse_stored_json_result(raw: &str) -> rusqlite::Result<Value> {
    serde_json::from_str(raw)
        .map_err(|error| invalid(&format!("stored conversation JSON is malformed: {error}")))
}

fn format_timestamp_ms(timestamp_ms: i64) -> rusqlite::Result<String> {
    chrono::DateTime::<chrono::Utc>::from_timestamp_millis(timestamp_ms)
        .map(|timestamp| timestamp.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
        .ok_or_else(|| invalid("conversation timestamp is out of range"))
}

fn parse_timestamp_ms(timestamp: &str) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(timestamp)
        .ok()
        .map(|value| value.timestamp_millis())
}

#[cfg(unix)]
fn set_owner_only_directory_permissions(path: &Path) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700))
        .map_err(|error| format!("secure Assistant app data directory: {error}"))
}

#[cfg(not(unix))]
fn set_owner_only_directory_permissions(_path: &Path) -> Result<(), String> {
    Ok(())
}

#[cfg(unix)]
fn set_owner_only_file_permissions(path: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))
}

#[cfg(not(unix))]
fn set_owner_only_file_permissions(_path: &Path) -> std::io::Result<()> {
    Ok(())
}

fn encode_record(value: &Value) -> rusqlite::Result<String> {
    let encoded = serde_json::to_string(value)
        .map_err(|error| invalid(&format!("serialize repository record: {error}")))?;
    if encoded.len() > MAX_RECORD_BYTES {
        return Err(invalid("repository record exceeds the size limit"));
    }
    Ok(encoded)
}

fn required_string<'a>(value: &'a Value, key: &str) -> rusqlite::Result<&'a str> {
    value
        .get(key)
        .and_then(Value::as_str)
        .filter(|text| !text.trim().is_empty())
        .ok_or_else(|| invalid(&format!("{key} is required")))
}

fn validate_client_workspace_projection_key(
    host_device_id: &str,
    host_epoch: &str,
) -> rusqlite::Result<()> {
    for (value, name) in [
        (host_device_id, "client workspace host device id"),
        (host_epoch, "client workspace host epoch"),
    ] {
        if value.trim() != value || value.is_empty() || value.chars().count() > 128 {
            return Err(invalid(&format!("{name} is invalid")));
        }
    }
    Ok(())
}

fn validate_client_workspace_intent(intent: &Value) -> rusqlite::Result<()> {
    let encoded = serde_json::to_vec(intent)
        .map_err(|error| invalid(&format!("serialize client workspace intent: {error}")))?;
    if encoded.len() > MAX_CLIENT_WORKSPACE_PROJECTION_BYTES {
        return Err(invalid("client workspace intent exceeds the size limit"));
    }
    let object = intent
        .as_object()
        .ok_or_else(|| invalid("client workspace intent must be an object"))?;
    if !object.contains_key("drafts")
        || !object.contains_key("outbox")
        || object
            .keys()
            .any(|key| !matches!(key.as_str(), "activeConversationId" | "drafts" | "outbox"))
    {
        return Err(invalid("client workspace intent fields are invalid"));
    }
    if let Some(active) = object.get("activeConversationId") {
        if !active.is_null() {
            let active = active
                .as_str()
                .ok_or_else(|| invalid("client workspace active conversation id is invalid"))?;
            if active.trim() != active || active.is_empty() || active.chars().count() > 128 {
                return Err(invalid(
                    "client workspace active conversation id is invalid",
                ));
            }
        }
    }
    let drafts = object
        .get("drafts")
        .and_then(Value::as_object)
        .ok_or_else(|| invalid("client workspace drafts are invalid"))?;
    if drafts.len() > 10_000
        || drafts.iter().any(|(conversation_id, draft)| {
            conversation_id.trim() != conversation_id
                || conversation_id.is_empty()
                || conversation_id.chars().count() > 128
                || draft.as_str().is_none_or(|draft| draft.len() > 256 * 1024)
        })
    {
        return Err(invalid("client workspace drafts exceed their bounds"));
    }
    let outbox = bounded_json_array(object.get("outbox"), 10_000, "client workspace outbox")?;
    for record in outbox {
        validate_client_signed_outbox_record(record)?;
    }
    Ok(())
}

fn optional_string<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value.get(key).and_then(Value::as_str)
}

fn bounded_json_array<'a>(
    value: Option<&'a Value>,
    maximum: usize,
    name: &str,
) -> rusqlite::Result<&'a Vec<Value>> {
    let values = value
        .and_then(Value::as_array)
        .ok_or_else(|| invalid(&format!("{name} are invalid")))?;
    if values.len() > maximum {
        return Err(invalid(&format!("{name} exceed their bounds")));
    }
    Ok(values)
}

fn bounded_json_string<'a>(
    value: Option<&'a Value>,
    maximum: usize,
    name: &str,
) -> rusqlite::Result<&'a str> {
    let value = value
        .and_then(Value::as_str)
        .ok_or_else(|| invalid(&format!("{name} is invalid")))?;
    if value.trim() != value || value.is_empty() || value.chars().count() > maximum {
        return Err(invalid(&format!("{name} is invalid")));
    }
    Ok(value)
}

fn validate_digest(value: &str, name: &str) -> rusqlite::Result<()> {
    if value.len() != 64
        || !value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    {
        return Err(invalid(&format!("{name} is invalid")));
    }
    Ok(())
}

fn invalid(message: &str) -> rusqlite::Error {
    rusqlite::Error::InvalidParameterName(message.to_string())
}

#[cfg(test)]
mod schema_tests {
    use super::*;

    #[test]
    fn upgrading_an_old_database_backs_up_committed_history_before_resetting_tables() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("conversations.sqlite3");
        let old = Connection::open(&path).unwrap();
        old.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA wal_autocheckpoint = 0;
             CREATE VIRTUAL TABLE conversation_search_fts USING fts5(title);
             CREATE TABLE messages (message_id TEXT PRIMARY KEY, text_content TEXT);
             INSERT INTO messages VALUES ('old-turn', 'Preserve this message');
             CREATE TRIGGER old_search AFTER INSERT ON messages BEGIN SELECT missing_function(NEW.text_content); END;
             INSERT INTO conversation_search_fts VALUES ('old');
             PRAGMA user_version = 19;",
        ).unwrap();
        let repository = Repository::open(&path).unwrap();
        let count = |sql: &str| repository.connection.query_row(sql, [], |row| row.get::<_, i64>(0)).unwrap();
        assert_eq!(count("PRAGMA user_version"), CURRENT_SCHEMA_VERSION as i64);
        assert_eq!(count("SELECT COUNT(*) FROM sqlite_master WHERE name LIKE 'conversation_search%' OR name = 'old_search'"), 0);
        assert_eq!(count("SELECT COUNT(*) FROM executor_runs"), 0);
        assert_eq!(count("SELECT COUNT(*) FROM sqlite_master WHERE name = 'messages'"), 0);
        assert_eq!(count("SELECT COUNT(*) FROM replica_entries"), 0);
        let backups: Vec<_> = std::fs::read_dir(directory.path()).unwrap()
            .map(|entry| entry.unwrap().path())
            .filter(|path| path.extension().is_some_and(|extension| extension == "bak"))
            .collect();
        assert_eq!(backups.len(), 1, "an upgrade must preserve a verified backup");
        let backup = Connection::open_with_flags(&backups[0], rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
        let text: String = backup.query_row("SELECT text_content FROM messages WHERE message_id = 'old-turn'", [], |row| row.get(0)).unwrap();
        assert_eq!(text, "Preserve this message");
        assert_eq!(backup.query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0)).unwrap(), 19);
        verify_quick_check(&backup).unwrap();
    }

    #[test]
    fn a_device_that_joined_an_account_keeps_its_log_and_pairings() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("conversations.sqlite3");
        drop(Repository::open(&path).unwrap());
        let old = Connection::open(&path).unwrap();
        old.execute_batch(
            "INSERT INTO replica_workspace(singleton, workspace_id, local_device_id) VALUES (1, 'aw-1', 'desk');
             INSERT INTO paired_devices(device_id, host_device_id, signing_public_key, paired_at, record_json)
               VALUES ('phone', 'desk', 'key', 'now', '{}');
             PRAGMA user_version = 19;",
        ).unwrap();
        drop(old);
        let repository = Repository::open(&path).unwrap();
        let count = |sql: &str| repository.connection.query_row(sql, [], |row| row.get::<_, i64>(0)).unwrap();
        assert_eq!(count("SELECT COUNT(*) FROM replica_workspace"), 1);
        assert_eq!(count("SELECT COUNT(*) FROM paired_devices"), 1);
        assert_eq!(count("PRAGMA user_version"), CURRENT_SCHEMA_VERSION as i64);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn isolates_e2e_conversation_databases_and_requires_an_explicit_absolute_directory() {
        let default = PathBuf::from("/real/app/data");
        assert_eq!(
            resolve_conversation_repository_directory(default.clone(), false, None).unwrap(),
            default
        );
        assert!(resolve_conversation_repository_directory(default.clone(), true, None).is_err());
        assert!(resolve_conversation_repository_directory(
            default.clone(),
            true,
            Some("relative/e2e".into()),
        )
        .is_err());
        // A rooted path without a drive letter is not absolute on Windows.
        let isolated = std::env::temp_dir().join("isolated-mobile");
        assert_eq!(
            resolve_conversation_repository_directory(
                default,
                true,
                Some(isolated.to_str().unwrap().into()),
            )
            .unwrap(),
            isolated
        );
    }

    #[test]
    fn validates_every_primary_native_response_before_tauri_serialization() {
        assert_eq!(
            validate_workspace_response(WorkspaceResponseKind::Ready, json!({ "ready": true }))
                .unwrap(),
            json!({ "ready": true })
        );
        assert!(validate_workspace_response(
            WorkspaceResponseKind::Ready,
            json!({ "ready": "yes" })
        )
        .unwrap_err()
        .contains("validate typed ready response"));
        assert!(validate_workspace_response(
            WorkspaceResponseKind::Ready,
            json!({ "ready": true, "legacy": true })
        )
        .is_err());

        validate_workspace_response(
            WorkspaceResponseKind::ClientLoad,
            json!({ "status": "empty", "intent": { "drafts": {}, "outbox": [] } }),
        )
        .unwrap();
        assert!(validate_workspace_response(
            WorkspaceResponseKind::ClientLoad,
            json!({ "status": "empty", "intent": { "drafts": {}, "outbox": [], "unexpected": true } }),
        )
        .unwrap_err()
        .contains("client workspace intent fields are invalid"));
    }

    #[test]
    fn keeps_pairing_ipc_closed_and_validates_typed_records() {
        let record = json!({
            "deviceId": "mobile-1",
            "hostDeviceId": "desktop-1",
            "signingPublicKey": "{\"kty\":\"EC\"}",
            "pairingEpoch": "pairing-1",
            "pairedAt": "2026-07-26T12:00:00.000Z",
            "revokedAt": null
        });
        let request: PairingRepositoryRequest = serde_json::from_value(json!({
            "type": "pair_device",
            "record": record
        }))
        .unwrap();
        assert!(matches!(
            request,
            PairingRepositoryRequest::PairDevice { .. }
        ));
        assert!(serde_json::from_value::<PairingRepositoryRequest>(json!({
            "type": "pair_device",
            "record": {
                "deviceId": "mobile-1",
                "hostDeviceId": "desktop-1",
                "signingPublicKey": "{\"kty\":\"EC\"}",
                "pairingEpoch": "pairing-1",
                "pairedAt": "2026-07-26T12:00:00.000Z",
                "legacySecret": "must-not-cross-ipc"
            }
        }))
        .is_err());
        assert!(serde_json::from_value::<PairingRepositoryRequest>(json!({
            "type": "list_paired_devices",
            "unexpected": true
        }))
        .is_err());

        assert_eq!(
            validate_pairing_response(
                PairingResponseKind::Devices,
                json!([{
                    "deviceId": "mobile-1",
                    "hostDeviceId": "desktop-1",
                    "signingPublicKey": "{\"kty\":\"EC\"}",
                    "pairingEpoch": "pairing-1",
                    "pairedAt": "2026-07-26T12:00:00.000Z",
                    "revokedAt": null
                }]),
            )
            .unwrap()
            .as_array()
            .map(Vec::len),
            Some(1)
        );
        assert!(validate_pairing_response(
            PairingResponseKind::OptionalDevice,
            json!({
                "deviceId": "mobile-1",
                "hostDeviceId": "desktop-1",
                "signingPublicKey": "{\"kty\":\"EC\"}",
                "pairingEpoch": "pairing-1",
                "pairedAt": "2026-07-26T12:00:00.000Z",
                "unexpected": true
            }),
        )
        .is_err());
    }

    #[test]
    fn restores_only_confirmed_revocation_and_preserves_device_identity() {
        let directory = tempfile::tempdir().unwrap();
        let mut repository = Repository::open(&directory.path().join("restore-access.sqlite3")).unwrap();
        let revoked_at = "2026-09-24T03:02:09.832Z";
        let record = json!({
            "deviceId": "mobile-1", "hostDeviceId": "desktop-1",
            "signingPublicKey": "original-signing-key", "pairingEpoch": "original-epoch",
            "pairedAt": "2026-07-26T12:00:00.000Z", "revokedAt": revoked_at
        });
        repository.pair_device(&record).unwrap();
        let mut other = record.clone();
        other["deviceId"] = json!("mobile-2");
        repository.pair_device(&other).unwrap();
        let mut current = record.clone();
        current["deviceId"] = json!("mobile-3");
        current.as_object_mut().unwrap().remove("revokedAt");
        repository.pair_device(&current).unwrap();
        let restore = |expected: &str| RepositoryRequest::RestoreDevice {
            device_id: "mobile-1".into(), expected_revoked_at: expected.into(),
        };
        assert_eq!(repository.execute(restore("older-revocation")).unwrap(), json!({"restored": false}));
        assert_eq!(repository.execute(restore(revoked_at)).unwrap(), json!({"restored": true}));
        assert_eq!(repository.execute(restore(revoked_at)).unwrap(), json!({"restored": true}));
        let devices = repository.list_paired_devices().unwrap();
        let restored = devices.as_array().unwrap().iter().find(|r| r["deviceId"] == "mobile-1").unwrap();
        assert!(restored["revokedAt"].is_null());
        for field in ["hostDeviceId", "signingPublicKey", "pairingEpoch", "pairedAt"] {
            assert_eq!(restored[field], record[field]);
        }
        assert_eq!(devices.as_array().unwrap().iter().find(|r| r["deviceId"] == "mobile-2").unwrap()["revokedAt"], revoked_at);
        repository.execute(RepositoryRequest::RevokeDevice {
            device_id: "mobile-1".into(), revoked_at: "new-revocation".into(),
        }).unwrap();
        assert_eq!(repository.execute(restore(revoked_at)).unwrap(), json!({"restored": false}));
        assert_eq!(repository.execute(RepositoryRequest::RestoreDevice {
            device_id: "unknown-device".into(), expected_revoked_at: revoked_at.into(),
        }).unwrap(), json!({"restored": false}));
        let request: PairingRepositoryRequest = serde_json::from_value(json!({
            "type": "restore_device", "device_id": "mobile-1", "expected_revoked_at": "new-revocation"
        })).unwrap();
        assert!(matches!(request, PairingRepositoryRequest::RestoreDevice { .. }));
        assert!(validate_pairing_response(PairingResponseKind::Restored, json!({"restored": true, "extra": true})).is_err());
    }

    #[test]
    fn removes_paired_device_row_without_blocking_later_re_pairing() {
        let directory = tempfile::tempdir().unwrap();
        let mut repository = Repository::open(&directory.path().join("remove-device.sqlite3")).unwrap();
        let record = json!({
            "deviceId": "mobile-1",
            "hostDeviceId": "desktop-1",
            "signingPublicKey": "signing-key-1",
            "pairingEpoch": "epoch-1",
            "pairedAt": "2026-07-26T12:00:00.000Z",
            "revokedAt": null
        });
        let other = json!({
            "deviceId": "mobile-2",
            "hostDeviceId": "desktop-1",
            "signingPublicKey": "signing-key-2",
            "pairingEpoch": "epoch-2",
            "pairedAt": "2026-07-27T12:00:00.000Z",
            "revokedAt": null
        });
        repository.pair_device(&record).unwrap();
        repository.pair_device(&other).unwrap();

        let request: PairingRepositoryRequest = serde_json::from_value(json!({
            "type": "remove_device",
            "device_id": "mobile-1"
        }))
        .unwrap();
        assert!(matches!(request, PairingRepositoryRequest::RemoveDevice { ref device_id } if device_id == "mobile-1"));
        assert!(serde_json::from_value::<PairingRepositoryRequest>(json!({
            "type": "remove_device",
            "device_id": "mobile-1",
            "unexpected": true
        }))
        .is_err());
        assert!(validate_pairing_response(
            PairingResponseKind::Removed,
            json!({ "removed": true })
        )
        .is_ok());
        assert!(validate_pairing_response(
            PairingResponseKind::Removed,
            json!({ "removed": true, "extra": true })
        )
        .is_err());

        assert!(repository
            .execute(RepositoryRequest::RemoveDevice {
                device_id: "   ".into(),
            })
            .is_err());
        assert_eq!(
            repository
                .execute(RepositoryRequest::RemoveDevice {
                    device_id: "mobile-1".into(),
                })
                .unwrap(),
            json!({ "removed": true })
        );
        assert_eq!(
            repository
                .execute(RepositoryRequest::RemoveDevice {
                    device_id: "mobile-1".into(),
                })
                .unwrap(),
            json!({ "removed": false })
        );

        let devices = repository.list_paired_devices().unwrap();
        let ids: Vec<&str> = devices
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|item| item["deviceId"].as_str())
            .collect();
        assert_eq!(ids, vec!["mobile-2"]);

        let re_paired = json!({
            "deviceId": "mobile-1",
            "hostDeviceId": "desktop-2",
            "signingPublicKey": "signing-key-3",
            "pairingEpoch": "epoch-3",
            "pairedAt": "2026-08-01T12:00:00.000Z",
            "revokedAt": null
        });
        assert_eq!(
            repository
                .execute(RepositoryRequest::PairDevice { record: re_paired.clone() })
                .unwrap(),
            json!({ "stored": true })
        );
        let after = repository.list_paired_devices().unwrap();
        let restored = after
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["deviceId"] == "mobile-1")
            .expect("removed device should be re-pairable as a fresh record");
        assert_eq!(restored["hostDeviceId"], "desktop-2");
        assert_eq!(restored["pairingEpoch"], "epoch-3");
    }

    #[test]
    fn promotes_a_version_21_database_in_place_and_purges_retired_profiles() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("retire.sqlite3");
        drop(Repository::open(&path).unwrap());
        let connection = Connection::open(&path).unwrap();
        for conversation in ["assistant-teto", "assistant-teto:task:abc", "assistant-companion"] {
            connection.execute(
                "INSERT INTO conversation_harness_sessions VALUES (?1, 'hermes', 'hermes', ?2, 'active', '{}', 1)",
                params![conversation, format!("profile/{conversation}/session")],
            ).unwrap();
        }
        connection.execute("ALTER TABLE replica_workspace DROP COLUMN writer_id", []).unwrap();
        connection.pragma_update(None, "user_version", 21).unwrap();
        drop(connection);

        let repository = Repository::open(&path).unwrap();
        // Version 23 adds the writer id to the existing history table.
        repository.connection.prepare("SELECT writer_id FROM replica_workspace").unwrap();
        let version: i64 = repository.connection.query_row("PRAGMA user_version", [], |row| row.get(0)).unwrap();
        assert_eq!(version, CURRENT_SCHEMA_VERSION as i64);
        let kept: Vec<String> = repository.connection
            .prepare("SELECT conversation_id FROM conversation_harness_sessions").unwrap()
            .query_map([], |row| row.get(0)).unwrap().collect::<rusqlite::Result<_>>().unwrap();
        assert_eq!(kept, ["assistant-companion"]);
        drop(repository);
        // A binary that still knows the retired profile is older than 22 and refuses it.
        assert!(profile_lifecycle::RETIRED_PROFILES.iter().all(|profile| profile.retired_at_schema > 21));
    }

    #[test]
    fn keeps_a_bot_history_watermark_only_for_the_session_it_was_read_from() {
        let directory = tempfile::tempdir().unwrap();
        let repository = Repository::open(&directory.path().join("watermark.sqlite3")).unwrap();
        let cwd = directory.path().to_str().unwrap().to_owned();
        let save = |session: &str, seq: Option<i64>| {
            let mut request = json!({
                "conversationId": "assistant-companion", "adapterId": "hermes",
                "harnessKind": "hermes", "harnessSessionId": session,
                "cwd": cwd, "state": "active", "updatedAtMs": 1_000
            });
            if let Some(seq) = seq {
                request["botHistoryAfterSeq"] = json!(seq);
            }
            repository
                .save_harness_session(&serde_json::from_value(request).unwrap())
                .unwrap()
        };
        assert_eq!(save("profile/assistant-companion/a", Some(7))["botHistoryAfterSeq"], 7);
        // Saving the same session again keeps the watermark it was bound at.
        let resaved = save("profile/assistant-companion/a", None);
        assert_eq!(resaved["botHistoryAfterSeq"], 7);
        assert_eq!(resaved["cwd"], cwd.as_str());
        // The app receives the watermark through every typed session response.
        for (kind, payload) in [
            (WorkspaceResponseKind::HarnessSession, resaved.clone()),
            (WorkspaceResponseKind::OptionalHarnessSession, resaved.clone()),
            (WorkspaceResponseKind::HarnessSessions, json!([resaved.clone()])),
        ] {
            assert_eq!(validate_workspace_response(kind, payload.clone()).unwrap(), payload);
        }
        // A different session never inherits it.
        assert!(save("profile/assistant-companion/b", None).get("botHistoryAfterSeq").is_none());
        assert!(serde_json::from_value::<HarnessSessionRequest>(json!({
            "conversationId": "assistant-companion", "adapterId": "hermes", "harnessKind": "hermes",
            "harnessSessionId": "profile/assistant-companion/b", "state": "active",
            "updatedAtMs": 1_000, "botHistoryAfterSeq": -1
        }))
        .map_err(|error| error.to_string())
        .and_then(|request| repository.save_harness_session(&request).map_err(|error| error.to_string()))
        .is_err());
    }

    #[test]
    fn refuses_newer_schema_downgrades_and_recovers_after_version_restore() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("newer-schema.sqlite3");
        let repository = Repository::open(&path).unwrap();
        drop(repository);
        let connection = Connection::open(&path).unwrap();
        connection
            .pragma_update(None, "user_version", CURRENT_SCHEMA_VERSION as i64 + 1)
            .unwrap();
        drop(connection);

        let error = Repository::open(&path).err().expect("downgrade must fail");
        assert!(error.to_string().contains("downgrade is refused"));
        let connection = Connection::open(&path).unwrap();
        assert_eq!(
            connection
                .query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0))
                .unwrap(),
            CURRENT_SCHEMA_VERSION as i64 + 1
        );
        connection
            .pragma_update(None, "user_version", CURRENT_SCHEMA_VERSION as i64)
            .unwrap();
        drop(connection);
        assert!(Repository::open(&path).is_ok());
    }

    #[test]
    fn classifies_sqlite_full_as_a_recoverable_storage_condition() {
        let error = rusqlite::Error::SqliteFailure(
            rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_FULL),
            Some("database or disk is full".into()),
        );
        assert!(is_storage_full_error(&error));
        assert!(!is_storage_full_error(&invalid("not full")));
        assert_eq!(
            client_workspace_storage_full_result(false),
            json!({
                "stored": false,
                "intentStored": false,
                "error": {
                    "code": "storage_full",
                    "message": "The device does not have enough storage to save conversation state.",
                    "recoverable": true
                }
            })
        );
        assert_eq!(
            client_workspace_storage_full_result(true).pointer("/error/code"),
            Some(&json!("storage_full"))
        );
        assert_eq!(
            client_workspace_storage_full_result(true).get("intentStored"),
            Some(&json!(true))
        );
    }

    #[test]
    fn reports_newer_schema_refusal_from_process_state_without_reopening() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("newer-diagnostics.sqlite3");
        let connection = Connection::open(&path).unwrap();
        connection
            .pragma_update(None, "user_version", (CURRENT_SCHEMA_VERSION + 1) as i64)
            .unwrap();
        drop(connection);

        assert!(Repository::open(&path).is_err());
        let state = diagnostics::existing_state(&path, RepositoryMode::Host)
            .expect("failed open should retain diagnostics state");
        let value = serde_json::to_value(state.snapshot(RepositoryCounts::default())).unwrap();
        assert_eq!(
            value.pointer("/database/migrationState"),
            Some(&json!("downgrade_refused")),
        );
        assert_eq!(
            value.pointer("/database/failureCode"),
            Some(&json!("newer_schema")),
        );
        assert_eq!(
            value.pointer("/database/schemaVersion"),
            Some(&json!(CURRENT_SCHEMA_VERSION + 1)),
        );
        let encoded = serde_json::to_string(&value).unwrap();
        assert!(!encoded.contains(path.to_string_lossy().as_ref()));
        assert!(!encoded.contains("token"));
        assert!(!encoded.contains("prompt"));
    }

    #[test]
    fn corrupt_database_open_fails_closed_with_redacted_process_diagnostics() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("corrupt-open.sqlite3");
        std::fs::write(&path, b"this is not a sqlite database").unwrap();

        assert!(Repository::open(&path).is_err());
        let state = diagnostics::existing_state(&path, RepositoryMode::Host)
            .expect("corrupt open should retain process diagnostics");
        let value = serde_json::to_value(state.snapshot(RepositoryCounts::default())).unwrap();
        assert_eq!(value.pointer("/database/health"), Some(&json!("read_only")),);
        assert_eq!(
            value.pointer("/database/failureCode"),
            Some(&json!("database_corrupt")),
        );
        assert_eq!(
            value.pointer("/database/migrationState"),
            Some(&json!("failed")),
        );
        let encoded = serde_json::to_string(&value).unwrap();
        assert!(!encoded.contains(path.to_string_lossy().as_ref()));
        assert!(!encoded.contains("this is not a sqlite database"));
    }

}
