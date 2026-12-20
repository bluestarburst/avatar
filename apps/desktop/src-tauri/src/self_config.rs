//! Avatar self-configuration backend for `avatar`.
//!
//! Provides replica-safe configuration inspection, logical snapshots and
//! restoration (never touching raw SQLite files), trusted model pulls,
//! isolated pre-switch model smoke tests, and guarded config apply with
//! automatic rollback.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    future::Future,
    io::Write,
    path::{Path, PathBuf},
    pin::Pin,
    time::{Duration, Instant},
};
use tauri::{Emitter, Manager};

const GIB: u64 = 1 << 30;
const MIN_PULL_STORAGE_BYTES: u64 = 2 * GIB;
const HERMES_MIN_NUM_CTX: u64 = crate::managed_ollama::CONTEXT;
/// Reasoning models spend tokens thinking before they call a tool, so the
/// probe needs room to finish; it stops at the first tool call.
const TOOL_PROBE_MAX_TOKENS: u32 = 512;
const PROFILE_STREAM_ID: &str = "profiles";
const SNAPSHOTS_DIR_NAME: &str = "config-snapshots";
const SNAPSHOT_VERSION: u32 = 1;

static CONFIG_TX_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum TrustedModelSource {
    OllamaLibrary,
    HuggingFaceGguf,
}

impl TrustedModelSource {
    fn as_str(self) -> &'static str {
        match self {
            Self::OllamaLibrary => "ollama",
            Self::HuggingFaceGguf => "huggingface",
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ConfigSnapshot {
    pub version: u32,
    pub id: String,
    pub created_at: String,
    pub label: Option<String>,
    pub profiles: Vec<Value>,
    pub model_configs: Vec<Value>,
    pub ollama_residency: crate::ollama_residency::ResidencyState,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SnapshotSummary {
    pub id: String,
    pub created_at: String,
    pub label: Option<String>,
    pub profile_count: usize,
    pub model_config_count: usize,
    pub ollama_residency: crate::ollama_residency::ResidencyState,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ModelTestResult {
    pub model: String,
    pub passed: bool,
    /// The `num_ctx` parameter the model is configured with, when it has one.
    pub num_ctx: Option<u64>,
    /// The context the model was trained for (`/api/show` `model_info`).
    pub native_context_length: Option<u64>,
    /// What Ollama will actually run: `num_ctx` clamped to the native length.
    pub effective_context: Option<u64>,
    pub meets_hermes_64k: bool,
    /// Why the model does not reach Hermes' minimum; absent when it does.
    pub context_note: Option<String>,
    pub streaming_ok: bool,
    pub sample_output: String,
    pub ttft_ms: Option<u64>,
    pub total_ms: u64,
    pub tokens_per_sec: Option<f64>,
    pub tool_call_supported: bool,
    pub tool_call_ok: bool,
    pub warnings: Vec<String>,
    pub error: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ConfigApplyRequest {
    label: Option<String>,
    test_model: Option<String>,
    profiles: Option<Vec<Value>>,
    model_configs: Option<Vec<Value>>,
    ollama_residency: Option<OllamaResidencyApply>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct OllamaResidencyApply {
    keep_model_ready: bool,
}

#[derive(Clone, Debug)]
struct RuntimeHealthSnapshot {
    desktop_health: String,
    hermes_status: String,
    hermes_installed: bool,
    ollama_reachable: bool,
    ollama_status: String,
    ollama_models: Vec<String>,
    device_id: Option<String>,
}

trait SelfConfigBackend: Send + Sync {
    fn read_profile_rows(&self) -> BoxFuture<'_, Result<Value, String>>;
    fn read_model_config_rows(&self) -> BoxFuture<'_, Result<Value, String>>;
    fn author_profile_event(&self, event: Value) -> BoxFuture<'_, Result<Value, String>>;
    fn read_residency(&self) -> BoxFuture<'_, Result<crate::ollama_residency::ResidencyState, String>>;
    fn set_residency(&self, enabled: bool) -> BoxFuture<'_, Result<crate::ollama_residency::ResidencyState, String>>;
    fn emit_replica_changed(&self);
    fn runtime_health(&self) -> BoxFuture<'_, Result<RuntimeHealthSnapshot, String>>;
}

struct TauriBackend {
    app: tauri::AppHandle,
}

impl SelfConfigBackend for TauriBackend {
    fn read_profile_rows(&self) -> BoxFuture<'_, Result<Value, String>> {
        let app = self.app.clone();
        Box::pin(async move {
            crate::assistant_desktop_history_replica(
                app,
                assistant_conversation_store::replica_store::ReplicaRequest::ProfileTemplates {},
            )
            .await
        })
    }

    fn read_model_config_rows(&self) -> BoxFuture<'_, Result<Value, String>> {
        let app = self.app.clone();
        Box::pin(async move {
            crate::assistant_desktop_history_replica(
                app,
                assistant_conversation_store::replica_store::ReplicaRequest::ModelConfigs {},
            )
            .await
        })
    }

    fn author_profile_event(&self, event: Value) -> BoxFuture<'_, Result<Value, String>> {
        let app = self.app.clone();
        Box::pin(async move {
            let result = crate::assistant_desktop_history_replica(
                app,
                assistant_conversation_store::replica_store::ReplicaRequest::Author {
                    stream_id: PROFILE_STREAM_ID.into(),
                    event,
                },
            )
            .await?;
            ensure_author_applied(&result)?;
            Ok(result)
        })
    }

    fn read_residency(&self) -> BoxFuture<'_, Result<crate::ollama_residency::ResidencyState, String>> {
        let app = self.app.clone();
        Box::pin(async move { crate::ollama_residency::state(&app) })
    }

    fn set_residency(&self, enabled: bool) -> BoxFuture<'_, Result<crate::ollama_residency::ResidencyState, String>> {
        let app = self.app.clone();
        Box::pin(async move {
            crate::ollama_residency::setting(&app, Some(enabled)).await?;
            crate::ollama_residency::state(&app)
        })
    }

    fn emit_replica_changed(&self) {
        let _ = self.app.emit("assistant://replica-changed", ());
    }

    fn runtime_health(&self) -> BoxFuture<'_, Result<RuntimeHealthSnapshot, String>> {
        let app = self.app.clone();
        Box::pin(async move {
            let desktop_health = crate::assistant_desktop_health().to_string();
            let hermes = crate::hermes_backend::status(&app);
            let ollama = crate::llm_backend::status(&app, None).await;
            let device_id = crate::device_identity::load_or_create(&app).ok();
            Ok(RuntimeHealthSnapshot {
                desktop_health,
                hermes_status: hermes.status,
                hermes_installed: hermes.installed,
                ollama_reachable: ollama.server_reachable,
                ollama_status: ollama.status,
                ollama_models: ollama.models,
                device_id,
            })
        })
    }
}

fn ensure_author_applied(result: &Value) -> Result<(), String> {
    // `ReplicaRequest::Author` answers `{"entry": .., "outcome": {"outcome": "applied", ..}}`.
    match result["outcome"]["outcome"].as_str() {
        Some("applied") => Ok(()),
        Some(other) => Err(format!("Replica write was not applied (outcome: {other}).")),
        None => Err("Replica write returned an unexpected outcome.".into()),
    }
}

fn snapshots_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|p| p.join(SNAPSHOTS_DIR_NAME))
        .map_err(|e| e.to_string())
}

// ---------------------------------------------------------------------------
// Validation helpers
// ---------------------------------------------------------------------------

pub(crate) fn validate_model_ref(raw: &str) -> Result<TrustedModelSource, String> {
    if raw.is_empty() || raw.len() > 256 {
        return Err("Model reference must be between 1 and 256 characters.".into());
    }
    if raw.chars().any(char::is_whitespace)
        || raw.bytes().any(|b| b < 0x20 || b == 0x7f)
        || raw.contains("://")
        || raw.contains("..")
        || raw.contains('\\')
    {
        return Err("Model reference contains forbidden characters, URL scheme, or path traversal.".into());
    }
    if !raw
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-' | b'/' | b':'))
    {
        return Err("Model reference contains disallowed characters.".into());
    }

    if let Some(rest) = raw.strip_prefix("hf.co/") {
        let (repo_path, quant) = split_optional_tag(rest)?;
        let segments: Vec<&str> = repo_path.split('/').collect();
        if segments.len() != 2 {
            return Err("Hugging Face model reference must have the form hf.co/<org>/<repo>[:<quant>].".into());
        }
        validate_ref_segment(segments[0], 100, true, "Hugging Face organization")?;
        validate_ref_segment(segments[1], 100, true, "Hugging Face repository")?;
        if let Some(tag) = quant {
            validate_ref_segment(tag, 64, true, "Hugging Face quantization tag")?;
        }
        return Ok(TrustedModelSource::HuggingFaceGguf);
    }

    let (name_path, tag) = split_optional_tag(raw)?;
    let segments: Vec<&str> = name_path.split('/').collect();
    match segments.as_slice() {
        [name] => {
            validate_ref_segment(name, 128, true, "Ollama model name")?;
        }
        [namespace, name] => {
            // Disallow dots in Ollama library namespaces so untrusted third-party
            // OCI registry hostnames (e.g. evil.com/model) are rejected.
            validate_ref_segment(namespace, 64, false, "Ollama library namespace")?;
            validate_ref_segment(name, 128, true, "Ollama model name")?;
        }
        _ => {
            return Err("Ollama model reference must have the form [namespace/]name[:tag] or hf.co/<org>/<repo>[:<quant>].".into());
        }
    }
    if let Some(tag) = tag {
        validate_ref_segment(tag, 64, true, "Ollama model tag")?;
    }
    Ok(TrustedModelSource::OllamaLibrary)
}

fn split_optional_tag(input: &str) -> Result<(&str, Option<&str>), String> {
    let mut parts = input.split(':');
    let head = parts.next().unwrap_or("");
    let tag = parts.next();
    if parts.next().is_some() {
        return Err("Model reference may contain at most one ':' tag separator.".into());
    }
    if let Some(tag) = tag {
        if tag.contains('/') {
            return Err("Model reference tag must not contain '/'.".into());
        }
    }
    Ok((head, tag))
}

fn validate_ref_segment(
    segment: &str,
    max_len: usize,
    allow_dots: bool,
    label: &str,
) -> Result<(), String> {
    if segment.is_empty() || segment.len() > max_len {
        return Err(format!("{label} is empty or too long."));
    }
    let bytes = segment.as_bytes();
    if !bytes[0].is_ascii_alphanumeric() {
        return Err(format!("{label} must start with an ASCII letter or digit."));
    }
    if !bytes.iter().all(|b| {
        b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-') || (allow_dots && *b == b'.')
    }) {
        return Err(format!("{label} contains invalid characters."));
    }
    Ok(())
}

pub(crate) fn validate_model_config_id(id: &str) -> Result<(), String> {
    let valid = !id.is_empty()
        && id.len() <= 64
        && id.bytes().next().is_some_and(|b| b.is_ascii_alphanumeric())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'));
    if !valid {
        return Err("Model config ID must be 1..=64 ASCII alphanumeric, '_' or '-' characters starting with an alphanumeric character.".into());
    }
    Ok(())
}

fn valid_config_text(value: &Value) -> bool {
    value
        .as_str()
        .is_some_and(|text| !text.is_empty() && text.len() <= 128)
}

pub(crate) fn validate_model_config(config: &Value) -> Result<(String, Value), String> {
    let obj = config
        .as_object()
        .ok_or_else(|| "Model config must be a JSON object.".to_string())?;
    let has_dynamic = obj.contains_key("dynamic");
    if obj.len() != 3 + usize::from(has_dynamic)
        || !obj.contains_key("configId")
        || !obj.contains_key("name")
        || !obj.contains_key("entries")
    {
        return Err(
            "Model config must contain exact fields: configId, name, entries, and optional dynamic.".into(),
        );
    }
    if has_dynamic {
        validate_dynamic_floors(&obj["dynamic"])?;
    }
    let config_id = obj["configId"]
        .as_str()
        .ok_or_else(|| "Model config configId must be a string.".to_string())?;
    validate_model_config_id(config_id)?;
    if !valid_config_text(&obj["name"]) {
        return Err("Model config name must be a non-empty string (<= 128 bytes).".into());
    }
    let entries = obj["entries"]
        .as_array()
        .ok_or_else(|| "Model config entries must be an array.".to_string())?;
    if entries.len() > 16 {
        return Err("Model config entries may contain at most 16 items.".into());
    }
    for (idx, item) in entries.iter().enumerate() {
        let Some(item_obj) = item.as_object() else {
            return Err(format!("Model config entry {idx} must be an object."));
        };
        match item_obj.get("kind").and_then(Value::as_str) {
            Some("cloud") => {
                if item_obj.len() != 3
                    || !valid_config_text(&item["provider"])
                    || !valid_config_text(&item["model"])
                {
                    return Err(format!(
                        "Cloud model config entry {idx} must have exact fields kind, provider, model."
                    ));
                }
            }
            Some("local") => {
                let when_short = item_obj.get("whenShort");
                if item_obj.len() != 4 + usize::from(when_short.is_some())
                    || !valid_config_text(&item["deviceId"])
                    || !valid_config_text(&item["engine"])
                    || !valid_config_text(&item["model"])
                    || when_short.is_some_and(|value| !matches!(value.as_str(), Some("skip" | "slow")))
                {
                    return Err(format!(
                        "Local model config entry {idx} must have exact fields kind, deviceId, engine, model, and optional whenShort (skip or slow)."
                    ));
                }
            }
            _ => {
                return Err(format!(
                    "Model config entry {idx} must have kind \"cloud\" or \"local\"."
                ));
            }
        }
    }
    let mut event = json!({
        "kind": "model_config_put",
        "configId": config_id,
        "name": obj["name"],
        "entries": obj["entries"],
    });
    if has_dynamic {
        event["dynamic"] = obj["dynamic"].clone();
    }
    Ok((config_id.to_string(), event))
}

/// Dynamic mode floors: first token (ms), context window (tokens), decode speed (tokens/s).
fn validate_dynamic_floors(value: &Value) -> Result<(), String> {
    let invalid = || "Model config dynamic must have exact fields firstTokenMs (100..=600000), minContextTokens (4096..=16777216), minTokensPerSecond (0..=10000).".to_string();
    let floors = value.as_object().ok_or_else(invalid)?;
    let int_in = |key: &str, low: u64, high: u64| floors.get(key).and_then(Value::as_u64).is_some_and(|n| (low..=high).contains(&n));
    let speed = floors.get("minTokensPerSecond").and_then(Value::as_f64).is_some_and(|n| (0.0..=10_000.0).contains(&n));
    if floors.len() != 3 || !int_in("firstTokenMs", 100, 600_000) || !int_in("minContextTokens", 4096, 16 * 1024 * 1024) || !speed {
        return Err(invalid());
    }
    Ok(())
}

pub(crate) fn validate_profile_template(template: &Value) -> Result<String, String> {
    let obj = template
        .as_object()
        .ok_or_else(|| "Profile template must be a JSON object.".to_string())?;
    let id = obj
        .get("templateId")
        .and_then(Value::as_str)
        .ok_or_else(|| "Profile templateId must be a string.".to_string())?;
    let bytes = id.as_bytes();
    let valid_id = !bytes.is_empty()
        && bytes.len() <= 64
        && (bytes[0].is_ascii_lowercase() || bytes[0].is_ascii_digit())
        && bytes
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'_' || *b == b'-')
        && !matches!(id, "hermes" | "test" | "tmp" | "root" | "sudo");
    if !valid_id {
        return Err(format!("Invalid profile templateId '{id}'."));
    }
    let expected_len = 8
        + usize::from(obj.contains_key("showThinking"))
        + usize::from(obj.contains_key("avatarReplyLength"))
        + usize::from(obj.contains_key("maxVramGb"))
        + usize::from(obj.contains_key("background"));
    let valid_string = |value: &Value, max: usize| {
        value
            .as_str()
            .is_some_and(|s| !s.is_empty() && s.encode_utf16().count() <= max)
    };
    let ok = obj.len() == expected_len
        && obj.contains_key("spawnDeviceIds")
        && obj.contains_key("modelConfigId")
        && obj.contains_key("startingTemplate")
        && obj.get("showThinking").is_none_or(Value::is_boolean)
        && obj.get("background").is_none_or(|policy| {
            assistant_conversation_store::replica_store::valid_background_policy(id, &template["spawnDeviceIds"], policy)
        })
        && obj.get("maxVramGb").is_none_or(|v| {
            v.is_null() || v.as_f64().is_some_and(|gb| gb.is_finite() && (1.0..=512.0).contains(&gb))
        })
        && obj.get("avatarReplyLength").is_none_or(|v| {
            id == "assistant-companion"
                && matches!(
                    v.as_str(),
                    Some("sentences-1-2" | "sentences-3-4" | "paragraph" | "detailed")
                )
        })
        && valid_string(&template["displayName"], 256)
        && template["description"]
            .as_str()
            .is_some_and(|s| s.len() <= 65536)
        && template["instructions"]
            .as_str()
            .is_some_and(|s| s.len() <= 262144)
        && template["protected"].is_boolean()
        && template["spawnDeviceIds"]
            .as_array()
            .is_some_and(|ids| ids.len() <= 32 && ids.iter().all(|v| valid_string(v, 128)))
        && valid_string(&template["modelConfigId"], 64)
        && (template["startingTemplate"].is_null()
            || matches!(
                template["startingTemplate"].as_str(),
                Some("general" | "research" | "coding" | "vision")
            ));
    if !ok {
        return Err(format!(
            "Profile template '{id}' does not match the replicated profile template schema."
        ));
    }
    Ok(id.to_string())
}

fn validate_snapshot_id(id: &str) -> Result<(), String> {
    if id.is_empty()
        || id.len() > 128
        || !id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
    {
        return Err("Snapshot ID must be 1..=128 ASCII alphanumeric, '-' or '_' characters.".into());
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Projection helpers
// ---------------------------------------------------------------------------

fn active_profiles_from_rows(rows: &Value) -> Result<Vec<Value>, String> {
    let array = rows
        .as_array()
        .ok_or_else(|| "Profile templates projection must be an array.".to_string())?;
    let mut profiles = Vec::new();
    for row in array {
        if row["kind"].as_str() == Some("profile_template_put") {
            let template = &row["template"];
            if template.is_object() {
                profiles.push(template.clone());
            }
        }
    }
    Ok(profiles)
}

fn active_model_configs_from_rows(rows: &Value) -> Result<Vec<Value>, String> {
    let array = rows
        .as_array()
        .ok_or_else(|| "Model configs projection must be an array.".to_string())?;
    let mut configs = Vec::new();
    for row in array {
        if row["kind"].as_str() == Some("model_config_put") {
            configs.push(json!({
                "configId": row["configId"],
                "name": row["name"],
                "entries": row["entries"],
            }));
        }
    }
    Ok(configs)
}

fn cloud_provider_summaries_from_rows(rows: &Value) -> Result<Vec<Value>, String> {
    let array = rows
        .as_array()
        .ok_or_else(|| "Cloud providers projection must be an array.".to_string())?;
    let mut summaries = Vec::new();
    for row in array {
        if row["kind"].as_str() == Some("cloud_provider_put") {
            // Never return sealed ciphertexts, IVs, envelopes, or any secret material.
            if let (Some(provider_id), Some(label)) =
                (row["providerId"].as_str(), row["label"].as_str())
            {
                summaries.push(json!({
                    "providerId": provider_id,
                    "label": label,
                }));
            }
        }
    }
    Ok(summaries)
}

// ---------------------------------------------------------------------------
// 1. config read
// ---------------------------------------------------------------------------

struct LocalOllamaHostFacts {
    installed: bool,
    reachable: bool,
    version: Option<String>,
    models: Vec<String>,
    system_memory_gb: Option<u64>,
    available_storage_bytes: Option<u64>,
}

fn normalize_host_platform(raw: Option<&str>) -> Option<String> {
    let trimmed = raw?.trim();
    if trimmed.is_empty() {
        return None;
    }
    let normalized = match trimmed.to_ascii_lowercase().as_str() {
        "darwin" | "macos" => "macos",
        "win32" | "windows" => "windows",
        "linux" => "linux",
        "ios" => "ios",
        "android" => "android",
        other => return Some(other.chars().take(32).collect()),
    };
    Some(normalized.to_string())
}

fn is_mobile_platform(platform: Option<&str>) -> bool {
    matches!(platform, Some("ios" | "android"))
}

fn sanitize_engines(value: Option<&Value>) -> Vec<Value> {
    let Some(items) = value.and_then(Value::as_array) else {
        return Vec::new();
    };
    items
        .iter()
        .take(8)
        .filter_map(|item| {
            let obj = item.as_object()?;
            let kind = obj.get("kind").and_then(Value::as_str)?;
            let name = obj.get("name").and_then(Value::as_str).unwrap_or(kind);
            let endpoint = obj.get("endpoint").and_then(Value::as_str).unwrap_or("");
            let models: Vec<Value> = obj
                .get("models")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .take(64)
                        .filter_map(Value::as_str)
                        .map(|m| json!(m))
                        .collect()
                })
                .unwrap_or_default();
            Some(json!({
                "kind": kind,
                "name": name,
                "endpoint": endpoint,
                "models": models,
            }))
        })
        .collect()
}

fn sanitize_snapshot_ollama(snapshot: &Value) -> Value {
    let Some(ollama) = snapshot.get("ollama").and_then(Value::as_object) else {
        return Value::Null;
    };
    let models: Vec<Value> = ollama
        .get("models")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .take(64)
                .filter_map(Value::as_str)
                .map(|m| json!(m))
                .collect()
        })
        .unwrap_or_default();
    json!({
        "installed": ollama.get("installed").and_then(Value::as_bool).unwrap_or(false),
        "reachable": ollama
            .get("serverReachable")
            .or_else(|| ollama.get("reachable"))
            .and_then(Value::as_bool)
            .unwrap_or(false),
        "version": ollama.get("version").and_then(Value::as_str),
        "models": models,
    })
}

fn sanitize_hardware(
    ram_bytes: Option<u64>,
    vram_bytes: Option<u64>,
    gpu: Option<&str>,
    memory_kind: Option<&str>,
    arch: Option<&str>,
    os_version: Option<&str>,
    gpu_driver: Option<&str>,
) -> Value {
    json!({
        "ramBytes": ram_bytes,
        "vramBytes": vram_bytes,
        "gpu": gpu,
        "memoryKind": memory_kind,
        "arch": arch,
        "osVersion": os_version,
        "gpuDriver": gpu_driver,
    })
}

/// The GPU memory local models may use on one host. Missing caps use the 75% default.
fn host_vram_budget(max_vram_percent: Option<u64>, ram_bytes: Option<u64>, vram_bytes: Option<u64>, memory_kind: Option<&str>) -> Value {
    let percent = max_vram_percent
        .and_then(|percent| u8::try_from(percent).ok())
        .and_then(|percent| crate::vram_budget::valid_percent(percent).ok())
        .unwrap_or(crate::vram_budget::DEFAULT_MAX_VRAM_PERCENT);
    let total = match memory_kind {
        Some("dedicated") => vram_bytes,
        Some("unified") => ram_bytes,
        _ => None,
    };
    json!({
        "maxVramPercent": percent,
        "vramBudgetBytes": total.map(|total| crate::vram_budget::budget_bytes(total, percent)),
    })
}

fn build_hosts_inventory(
    local_device_id: Option<&str>,
    local_display_name: &str,
    local_platform: &str,
    local_hardware: &crate::device_state::LocalHardwareInfo,
    local_ollama: &LocalOllamaHostFacts,
    local_max_vram_percent: u8,
    runtime_state_rows: &Value,
    roster_rows: &Value,
) -> Vec<Value> {
    struct RosterMeta {
        display_name: Option<String>,
        platform: Option<String>,
        revoked: bool,
    }

    let mut roster_by_id: HashMap<String, RosterMeta> = HashMap::new();
    if let Some(entries) = roster_rows.as_array() {
        for entry in entries {
            let Some(id) = entry.get("deviceId").and_then(Value::as_str) else {
                continue;
            };
            let display_name = entry
                .get("displayName")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let platform = normalize_host_platform(entry.get("platform").and_then(Value::as_str));
            let revoked = entry
                .get("revoked")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            roster_by_id.insert(
                id.to_string(),
                RosterMeta {
                    display_name,
                    platform,
                    revoked,
                },
            );
        }
    }

    let mut snapshots_by_id: HashMap<String, Value> = HashMap::new();
    if let Some(entries) = runtime_state_rows.as_array() {
        for entry in entries {
            if entry.get("kind").and_then(Value::as_str) != Some("device_runtime_state") {
                continue;
            }
            let snapshot = &entry["snapshot"];
            if !snapshot.is_object() {
                continue;
            }
            let Some(id) = entry
                .get("deviceId")
                .and_then(Value::as_str)
                .or_else(|| snapshot.get("deviceId").and_then(Value::as_str))
            else {
                continue;
            };
            snapshots_by_id.insert(id.to_string(), snapshot.clone());
        }
    }

    let mut hosts = Vec::new();

    // Local host is always first with fresh local hardware, storage, and Ollama state.
    let local_snap = local_device_id.and_then(|id| snapshots_by_id.get(id));
    let local_snap_hw = local_snap.and_then(|s| s.get("hardware"));
    let local_ram = local_hardware
        .ram_bytes
        .or_else(|| local_ollama.system_memory_gb.and_then(|gb| gb.checked_mul(GIB)))
        .or_else(|| local_snap_hw.and_then(|h| h["ramBytes"].as_u64()));
    let local_vram = local_hardware
        .vram_bytes
        .or_else(|| local_snap_hw.and_then(|h| h["vramBytes"].as_u64()));
    let local_gpu = local_hardware
        .gpu
        .as_deref()
        .or_else(|| local_snap_hw.and_then(|h| h["gpu"].as_str()));
    let local_memory_kind = local_hardware
        .memory_kind
        .as_deref()
        .or_else(|| local_snap_hw.and_then(|h| h["memoryKind"].as_str()));
    let local_arch = if !local_hardware.arch.is_empty() {
        Some(local_hardware.arch.as_str())
    } else {
        local_snap_hw.and_then(|h| h["arch"].as_str())
    };
    let local_os_version = local_hardware
        .os_version
        .as_deref()
        .or_else(|| local_snap_hw.and_then(|h| h["osVersion"].as_str()));
    let local_gpu_driver = local_hardware
        .gpu_driver
        .as_deref()
        .or_else(|| local_snap_hw.and_then(|h| h["gpuDriver"].as_str()));
    let local_system_memory_gb = local_ollama
        .system_memory_gb
        .or_else(|| local_ram.map(|bytes| bytes / GIB));
    let mut local_engines = sanitize_engines(local_snap.and_then(|s| s.get("engines")));
    if local_engines.is_empty() && (local_ollama.installed || local_ollama.reachable) {
        local_engines.push(json!({
            "kind": "ollama",
            "name": "Ollama",
            "endpoint": "",
            "models": local_ollama.models,
        }));
    }
    let resolved_local_name = if !local_display_name.trim().is_empty() {
        local_display_name.trim().to_string()
    } else if let Some(name) = local_device_id
        .and_then(|id| roster_by_id.get(id))
        .and_then(|meta| meta.display_name.clone())
    {
        name
    } else {
        "This computer".to_string()
    };

    hosts.push(json!({
        "deviceId": local_device_id,
        "displayName": resolved_local_name,
        "platform": normalize_host_platform(Some(local_platform)),
        "arch": local_arch,
        "local": true,
        "dataSource": "live",
        "hardware": sanitize_hardware(
            local_ram,
            local_vram,
            local_gpu,
            local_memory_kind,
            local_arch,
            local_os_version,
            local_gpu_driver,
        ),
        "vramBudget": host_vram_budget(Some(local_max_vram_percent.into()), local_ram, local_vram, local_memory_kind),
        "systemMemoryGb": local_system_memory_gb,
        "availableStorageBytes": local_ollama.available_storage_bytes,
        "ollama": {
            "installed": local_ollama.installed,
            "reachable": local_ollama.reachable,
            "version": local_ollama.version,
            "models": local_ollama.models,
        },
        "engines": local_engines,
        "updatedAt": chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
    }));

    // Collect every non-revoked, non-mobile remote desktop host from synced state and roster.
    let mut remote_ids: Vec<String> = snapshots_by_id
        .keys()
        .chain(roster_by_id.keys())
        .filter(|id| Some(id.as_str()) != local_device_id)
        .cloned()
        .collect::<HashSet<_>>()
        .into_iter()
        .collect();
    remote_ids.sort();

    for device_id in remote_ids {
        let roster_meta = roster_by_id.get(&device_id);
        if roster_meta.is_some_and(|meta| meta.revoked) {
            continue;
        }
        let platform = roster_meta.and_then(|meta| meta.platform.clone());
        if is_mobile_platform(platform.as_deref()) {
            continue;
        }

        // A device that never published a runtime snapshot has no facts to report.
        let Some(snap) = snapshots_by_id.get(&device_id) else {
            continue;
        };
        let snap = Some(snap);
        let snap_hw = snap.and_then(|s| s.get("hardware"));
        let ram_bytes = snap_hw.and_then(|h| h["ramBytes"].as_u64());
        let vram_bytes = snap_hw.and_then(|h| h["vramBytes"].as_u64());
        let gpu = snap_hw.and_then(|h| h["gpu"].as_str());
        let memory_kind = snap_hw.and_then(|h| h["memoryKind"].as_str());
        let arch = snap_hw.and_then(|h| h["arch"].as_str());
        let os_version = snap_hw.and_then(|h| h["osVersion"].as_str());
        let gpu_driver = snap_hw.and_then(|h| h["gpuDriver"].as_str());

        let snap_ollama = snap.and_then(|s| s.get("ollama"));
        let system_memory_gb = snap_ollama
            .and_then(|o| o.get("systemMemoryGb"))
            .and_then(|v| v.as_f64().map(|n| n.round() as u64).or_else(|| v.as_u64()))
            .or_else(|| ram_bytes.map(|bytes| bytes / GIB));
        let available_storage_bytes = snap_ollama
            .and_then(|o| o.get("availableStorageBytes"))
            .and_then(Value::as_u64);
        let ollama = snap.map(sanitize_snapshot_ollama).unwrap_or(Value::Null);
        let engines = sanitize_engines(snap.and_then(|s| s.get("engines")));
        let display_name = roster_meta
            .and_then(|meta| meta.display_name.clone())
            .unwrap_or_else(|| device_id.clone());

        hosts.push(json!({
            "deviceId": device_id,
            "displayName": display_name,
            "platform": platform,
            "arch": arch,
            "local": false,
            "dataSource": "synced",
            "hardware": sanitize_hardware(ram_bytes, vram_bytes, gpu, memory_kind, arch, os_version, gpu_driver),
            "vramBudget": host_vram_budget(
                snap.and_then(|s| s.get("maxVramPercent")).and_then(Value::as_u64),
                ram_bytes,
                vram_bytes,
                memory_kind,
            ),
            "systemMemoryGb": system_memory_gb,
            "availableStorageBytes": available_storage_bytes,
            "ollama": ollama,
            "engines": engines,
            "updatedAt": snap.and_then(|s| s.get("updatedAt")).and_then(Value::as_str),
        }));
    }

    hosts
}

/// `hosts_only` returns just the per-computer inventory, so a profile that
/// only needs hardware does not load every profile and model config.
pub(crate) async fn config_read(app: &tauri::AppHandle, hosts_only: bool) -> Result<Value, String> {
    use assistant_conversation_store::replica_store::ReplicaRequest;

    let runtime_state_rows = crate::assistant_desktop_history_replica(
        app.clone(),
        ReplicaRequest::DeviceRuntimeStates {},
    )
    .await
    .unwrap_or_else(|_| Value::Array(Vec::new()));
    let roster_rows = crate::assistant_desktop_history_replica(
        app.clone(),
        ReplicaRequest::Roster {},
    )
    .await
    .unwrap_or_else(|_| Value::Array(Vec::new()));

    let residency = crate::ollama_residency::state(app)?;
    let ollama = crate::llm_backend::status(app, None).await;
    let device_id = crate::device_identity::load_or_create(app).ok();
    let display_name = crate::computer_name::load();
    let mut local_hardware =
        tauri::async_runtime::spawn_blocking(crate::device_state::probe_local_hardware)
            .await
            .unwrap_or_else(|_| crate::device_state::LocalHardwareInfo {
                arch: std::env::consts::ARCH.to_string(),
                ..Default::default()
            });
    if local_hardware.ram_bytes.is_none() {
        local_hardware.ram_bytes = ollama.system_memory_gb.and_then(|gb| gb.checked_mul(GIB));
    }

    let local_ollama_facts = LocalOllamaHostFacts {
        installed: ollama.installed,
        reachable: ollama.server_reachable,
        version: ollama.version.clone(),
        models: ollama.models.clone(),
        system_memory_gb: ollama.system_memory_gb,
        available_storage_bytes: ollama.available_storage_bytes,
    };
    let hosts = build_hosts_inventory(
        device_id.as_deref(),
        display_name.as_deref().unwrap_or(""),
        std::env::consts::OS,
        &local_hardware,
        &local_ollama_facts,
        crate::vram_budget::settings_path(app)
            .map(|path| crate::vram_budget::read_percent(&path))
            .unwrap_or(crate::vram_budget::DEFAULT_MAX_VRAM_PERCENT),
        &runtime_state_rows,
        &roster_rows,
    );
    if hosts_only {
        return Ok(json!({ "hosts": hosts }));
    }

    let profile_rows = crate::assistant_desktop_history_replica(
        app.clone(),
        ReplicaRequest::ProfileTemplates {},
    )
    .await?;
    let model_config_rows = crate::assistant_desktop_history_replica(
        app.clone(),
        ReplicaRequest::ModelConfigs {},
    )
    .await?;
    let cloud_provider_rows = crate::assistant_desktop_history_replica(
        app.clone(),
        ReplicaRequest::CloudProviders {},
    )
    .await?;
    let profiles = active_profiles_from_rows(&profile_rows)?;
    let model_configs = active_model_configs_from_rows(&model_config_rows)?;
    let cloud_providers = cloud_provider_summaries_from_rows(&cloud_provider_rows)?;
    let hermes = crate::hermes_backend::status(app);

    Ok(json!({
        "profiles": profiles,
        "modelConfigs": model_configs,
        "ollamaResidency": residency,
        "ollama": {
            "provider": ollama.provider,
            "installed": ollama.installed,
            "reachable": ollama.server_reachable,
            "status": ollama.status,
            "version": ollama.version,
            "models": ollama.models,
            "recommendedModel": ollama.recommended_model,
            "selectedModel": ollama.selected_model,
            "systemMemoryGb": ollama.system_memory_gb,
            "availableStorageBytes": ollama.available_storage_bytes,
        },
        "hermes": {
            "installed": hermes.installed,
            "version": hermes.version,
            "status": hermes.status,
            "missingSetup": hermes.missing_setup,
            "message": hermes.message,
        },
        "device": {
            "id": device_id,
            "displayName": display_name,
            "platform": std::env::consts::OS,
            "arch": local_hardware.arch,
            "hardware": sanitize_hardware(
                local_hardware.ram_bytes,
                local_hardware.vram_bytes,
                local_hardware.gpu.as_deref(),
                local_hardware.memory_kind.as_deref(),
                Some(local_hardware.arch.as_str()),
                local_hardware.os_version.as_deref(),
                local_hardware.gpu_driver.as_deref(),
            ),
        },
        "hosts": hosts,
        "cloudProviders": cloud_providers,
    }))
}

// ---------------------------------------------------------------------------
// 2. model-configs list | put | remove
// ---------------------------------------------------------------------------

pub(crate) async fn model_configs_list(app: &tauri::AppHandle) -> Result<Value, String> {
    crate::assistant_desktop_history_replica(
        app.clone(),
        assistant_conversation_store::replica_store::ReplicaRequest::ModelConfigs {},
    )
    .await
}

pub(crate) async fn model_configs_put(
    app: &tauri::AppHandle,
    config: Value,
) -> Result<Value, String> {
    let (_, event) = validate_model_config(&config)?;
    let result = crate::assistant_desktop_history_replica(
        app.clone(),
        assistant_conversation_store::replica_store::ReplicaRequest::Author {
            stream_id: PROFILE_STREAM_ID.into(),
            event,
        },
    )
    .await?;
    ensure_author_applied(&result)?;
    let _ = app.emit("assistant://replica-changed", ());
    Ok(result)
}

pub(crate) async fn model_configs_remove(
    app: &tauri::AppHandle,
    config_id: String,
) -> Result<Value, String> {
    if config_id == "default" {
        return Err("The default model config cannot be removed.".into());
    }
    validate_model_config_id(&config_id)?;
    let result = crate::assistant_desktop_history_replica(
        app.clone(),
        assistant_conversation_store::replica_store::ReplicaRequest::Author {
            stream_id: PROFILE_STREAM_ID.into(),
            event: json!({
                "kind": "model_config_removed",
                "configId": config_id,
            }),
        },
    )
    .await?;
    ensure_author_applied(&result)?;
    let _ = app.emit("assistant://replica-changed", ());
    Ok(result)
}

// ---------------------------------------------------------------------------
// 3. ollama residency get | set
// ---------------------------------------------------------------------------

pub(crate) fn ollama_residency_get(app: &tauri::AppHandle) -> Result<Value, String> {
    serde_json::to_value(crate::ollama_residency::state(app)?).map_err(|e| e.to_string())
}

pub(crate) async fn ollama_residency_set(
    app: &tauri::AppHandle,
    enabled: bool,
) -> Result<Value, String> {
    crate::ollama_residency::setting(app, Some(enabled)).await?;
    serde_json::to_value(crate::ollama_residency::state(app)?).map_err(|e| e.to_string())
}

// ---------------------------------------------------------------------------
// 4. config snapshot create | list | show | restore
// ---------------------------------------------------------------------------

fn generate_snapshot_id() -> String {
    let ts = chrono::Utc::now().format("%Y%m%dT%H%M%SZ");
    let suffix = &uuid::Uuid::new_v4().simple().to_string()[..8];
    format!("snap-{ts}-{suffix}")
}

fn ensure_owner_only_dir(dir: &Path) -> Result<(), String> {
    std::fs::create_dir_all(dir).map_err(|e| format!("Failed creating snapshot directory: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))
            .map_err(|e| format!("Failed setting snapshot directory permissions: {e}"))?;
    }
    Ok(())
}

fn write_snapshot_file(dir: &Path, snapshot: &ConfigSnapshot) -> Result<PathBuf, String> {
    ensure_owner_only_dir(dir)?;
    let target = dir.join(format!("{}.json", snapshot.id));
    let bytes = serde_json::to_vec_pretty(snapshot).map_err(|e| e.to_string())?;
    let mut temp = tempfile::Builder::new()
        .prefix(".snap-")
        .suffix(".tmp")
        .tempfile_in(dir)
        .map_err(|e| format!("Failed creating temporary snapshot file: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(temp.path(), std::fs::Permissions::from_mode(0o600))
            .map_err(|e| format!("Failed setting snapshot file permissions: {e}"))?;
    }
    temp.write_all(&bytes)
        .and_then(|_| temp.as_file().sync_all())
        .map_err(|e| format!("Failed writing snapshot file: {e}"))?;
    temp.persist(&target)
        .map_err(|e| format!("Failed committing snapshot file: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o600));
    }
    Ok(target)
}

fn load_snapshot_in(dir: &Path, id: &str) -> Result<ConfigSnapshot, String> {
    validate_snapshot_id(id)?;
    let path = dir.join(format!("{id}.json"));
    let bytes = std::fs::read(&path)
        .map_err(|e| format!("Snapshot '{id}' could not be read: {e}"))?;
    let snapshot: ConfigSnapshot = serde_json::from_slice(&bytes)
        .map_err(|e| format!("Snapshot '{id}' is corrupted or invalid JSON: {e}"))?;
    if snapshot.version != SNAPSHOT_VERSION {
        return Err(format!(
            "Snapshot '{id}' uses unsupported version {}.",
            snapshot.version
        ));
    }
    if snapshot.id != id {
        return Err(format!("Snapshot '{id}' metadata does not match filename."));
    }
    Ok(snapshot)
}

fn list_snapshots_in(dir: &Path) -> Result<Vec<SnapshotSummary>, String> {
    let entries = match std::fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(format!("Failed reading snapshots directory: {e}")),
    };
    let mut summaries = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|e| e.to_string())?;
        let path = entry.path();
        if path.extension().and_then(|s| s.to_str()) != Some("json") {
            continue;
        }
        let Ok(bytes) = std::fs::read(&path) else {
            continue;
        };
        let Ok(snapshot) = serde_json::from_slice::<ConfigSnapshot>(&bytes) else {
            continue;
        };
        summaries.push(SnapshotSummary {
            id: snapshot.id,
            created_at: snapshot.created_at,
            label: snapshot.label,
            profile_count: snapshot.profiles.len(),
            model_config_count: snapshot.model_configs.len(),
            ollama_residency: snapshot.ollama_residency,
        });
    }
    summaries.sort_by(|a, b| {
        b.created_at
            .cmp(&a.created_at)
            .then_with(|| b.id.cmp(&a.id))
    });
    Ok(summaries)
}

async fn create_snapshot_with(
    backend: &dyn SelfConfigBackend,
    dir: &Path,
    label: Option<String>,
) -> Result<ConfigSnapshot, String> {
    let label = label
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    if let Some(ref text) = label {
        if text.len() > 128 {
            return Err("Snapshot label must be at most 128 characters.".into());
        }
    }
    let profile_rows = backend.read_profile_rows().await?;
    let model_config_rows = backend.read_model_config_rows().await?;
    let profiles = active_profiles_from_rows(&profile_rows)?;
    let model_configs = active_model_configs_from_rows(&model_config_rows)?;
    let ollama_residency = backend.read_residency().await?;

    let snapshot = ConfigSnapshot {
        version: SNAPSHOT_VERSION,
        id: generate_snapshot_id(),
        created_at: chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        label,
        profiles,
        model_configs,
        ollama_residency,
    };
    write_snapshot_file(dir, &snapshot)?;
    Ok(snapshot)
}

async fn restore_snapshot_unlocked(
    backend: &dyn SelfConfigBackend,
    dir: &Path,
    id: &str,
) -> Result<Value, String> {
    let snapshot = load_snapshot_in(dir, id)?;

    // Validate all saved entries before authoring anything.
    let mut validated_configs = Vec::with_capacity(snapshot.model_configs.len());
    let mut saved_config_ids = HashSet::new();
    for config in &snapshot.model_configs {
        let (config_id, event) = validate_model_config(config)?;
        saved_config_ids.insert(config_id.clone());
        validated_configs.push((config_id, event));
    }
    let mut saved_profile_ids = HashSet::new();
    for profile in &snapshot.profiles {
        let template_id = validate_profile_template(profile)?;
        saved_profile_ids.insert(template_id);
    }

    let current_config_rows = backend.read_model_config_rows().await?;
    let current_configs = active_model_configs_from_rows(&current_config_rows)?;
    let current_profile_rows = backend.read_profile_rows().await?;
    let current_profiles = active_profiles_from_rows(&current_profile_rows)?;

    // 1. Re-author saved model configs first so profiles referencing them stay valid.
    let mut configs_restored = Vec::new();
    for (config_id, event) in validated_configs {
        backend.author_profile_event(event).await?;
        configs_restored.push(config_id);
    }

    // 2. Remove non-default model configs added since the snapshot.
    let mut configs_removed = Vec::new();
    for existing in &current_configs {
        if let Some(config_id) = existing["configId"].as_str() {
            if config_id != "default" && !saved_config_ids.contains(config_id) {
                backend
                    .author_profile_event(json!({
                        "kind": "model_config_removed",
                        "configId": config_id,
                    }))
                    .await?;
                configs_removed.push(config_id.to_string());
            }
        }
    }

    // 3. Re-author saved profile templates.
    let mut profiles_restored = Vec::new();
    for profile in &snapshot.profiles {
        let template_id = profile["templateId"].as_str().unwrap_or_default().to_string();
        backend
            .author_profile_event(json!({
                "kind": "profile_template_put",
                "template": profile,
            }))
            .await?;
        profiles_restored.push(template_id);
    }

    // 4. Remove non-protected profiles added since the snapshot.
    let mut profiles_removed = Vec::new();
    for existing in &current_profiles {
        let Some(template_id) = existing["templateId"].as_str() else {
            continue;
        };
        let is_protected =
            template_id == "assistant-companion" || existing["protected"].as_bool() == Some(true);
        if !is_protected && !saved_profile_ids.contains(template_id) {
            backend
                .author_profile_event(json!({
                    "kind": "profile_template_removed",
                    "templateId": template_id,
                }))
                .await?;
            profiles_removed.push(template_id.to_string());
        }
    }

    // 5. Restore local Ollama residency preference.
    let residency = backend
        .set_residency(snapshot.ollama_residency.keep_model_ready)
        .await?;

    // 6. Notify UI / materializers.
    backend.emit_replica_changed();

    Ok(json!({
        "restored": true,
        "snapshotId": snapshot.id,
        "profilesRestored": profiles_restored,
        "profilesRemoved": profiles_removed,
        "modelConfigsRestored": configs_restored,
        "modelConfigsRemoved": configs_removed,
        "ollamaResidency": residency,
    }))
}

pub(crate) async fn snapshot_create(
    app: &tauri::AppHandle,
    label: Option<String>,
) -> Result<Value, String> {
    let dir = snapshots_dir(app)?;
    let backend = TauriBackend { app: app.clone() };
    let snapshot = create_snapshot_with(&backend, &dir, label).await?;
    serde_json::to_value(snapshot).map_err(|e| e.to_string())
}

pub(crate) fn snapshot_list(app: &tauri::AppHandle) -> Result<Value, String> {
    let dir = snapshots_dir(app)?;
    let list = list_snapshots_in(&dir)?;
    serde_json::to_value(list).map_err(|e| e.to_string())
}

pub(crate) fn snapshot_show(app: &tauri::AppHandle, id: &str) -> Result<Value, String> {
    let dir = snapshots_dir(app)?;
    let snapshot = load_snapshot_in(&dir, id)?;
    serde_json::to_value(snapshot).map_err(|e| e.to_string())
}

pub(crate) async fn snapshot_restore(app: &tauri::AppHandle, id: &str) -> Result<Value, String> {
    let _tx = CONFIG_TX_LOCK.lock().await;
    let dir = snapshots_dir(app)?;
    let backend = TauriBackend { app: app.clone() };
    restore_snapshot_unlocked(&backend, &dir, id).await
}

// ---------------------------------------------------------------------------
// 5. models pull
// ---------------------------------------------------------------------------

async fn query_ollama_show(
    client: &reqwest::Client,
    endpoint: &str,
    model: &str,
) -> Result<Value, String> {
    let base = endpoint.trim_end_matches('/');
    let response = client
        .post(format!("{base}/api/show"))
        .json(&json!({"model": model}))
        .send()
        .await
        .map_err(|e| format!("Failed contacting Ollama /api/show: {e}"))?;
    let status = response.status();
    if !status.is_success() {
        let body = response.text().await.unwrap_or_default();
        return Err(format!("Ollama /api/show failed ({status}): {body}"));
    }
    response
        .json::<Value>()
        .await
        .map_err(|e| format!("Invalid Ollama /api/show response: {e}"))
}

/// `num_ctx` from the model's parameters, `context_length` from its
/// `model_info`, and the context Ollama really uses: what it reports for the
/// loaded model, else `num_ctx` clamped to the native length.
#[derive(Clone, Copy, Debug, PartialEq)]
struct ContextReport {
    num_ctx: Option<u64>,
    native: Option<u64>,
    effective: Option<u64>,
}

impl ContextReport {
    fn new(show: &Value, served: Option<u64>) -> Self {
        let num_ctx = show["parameters"]
            .as_str()
            .and_then(crate::ollama_residency::context_parameter);
        let native = native_context_length_from_show(show);
        let configured = match (num_ctx, native) {
            (Some(n), Some(c)) => Some(n.min(c)),
            (n, _) => n,
        };
        Self { num_ctx, native, effective: served.or(configured) }
    }

    fn native_too_short(&self) -> bool {
        self.native.is_some_and(|c| c < HERMES_MIN_NUM_CTX)
    }

    fn meets_hermes(&self) -> bool {
        self.effective.is_some_and(|n| n >= HERMES_MIN_NUM_CTX) && !self.native_too_short()
    }

    /// The reason the model falls short, or `None` when it does not.
    fn shortfall(&self) -> Option<String> {
        if self.meets_hermes() {
            return None;
        }
        Some(match (self.native, self.effective) {
            (Some(native), _) if native < HERMES_MIN_NUM_CTX => format!(
                "The model's native context is {native} tokens, below Hermes' {HERMES_MIN_NUM_CTX} minimum. Ollama clamps the context to the native length, so a larger setting cannot help; choose a model with at least {HERMES_MIN_NUM_CTX} tokens of native context."
            ),
            (_, Some(ctx)) => format!(
                "Ollama serves this model with {ctx} tokens, below Hermes' {HERMES_MIN_NUM_CTX} minimum. Raise the context length in Ollama's settings (or set OLLAMA_CONTEXT_LENGTH={HERMES_MIN_NUM_CTX}) and restart Ollama."
            ),
            _ => "Ollama did not report the context it serves this model with.".into(),
        })
    }
}

fn native_context_length_from_show(show: &Value) -> Option<u64> {
    show["model_info"].as_object()?.iter().find_map(|(k, v)| {
        if k.ends_with(".context_length") {
            v.as_u64()
        } else {
            None
        }
    })
}

#[derive(Deserialize)]
struct ModelManifest {
    config: ModelManifestLayer,
    layers: Vec<ModelManifestLayer>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ModelManifestLayer {
    media_type: String,
    size: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ModelArtifact {
    model_ref: String,
    source: &'static str,
    manifest_url: String,
    model_bytes: u64,
    download_bytes: u64,
}

/// Resolve the same public registry reference Ollama downloads, without reading blobs.
pub(crate) async fn models_inspect(model_ref: &str) -> Result<ModelArtifact, String> {
    let source = validate_model_ref(model_ref)?;
    let (name_path, tag) = split_optional_tag(model_ref)?;
    let tag = tag.unwrap_or("latest");
    let manifest_url = match source {
        TrustedModelSource::OllamaLibrary => {
            let namespace = if name_path.contains('/') { "" } else { "library/" };
            format!("https://registry.ollama.ai/v2/{namespace}{name_path}/manifests/{tag}")
        }
        TrustedModelSource::HuggingFaceGguf => {
            let repo = name_path.strip_prefix("hf.co/").ok_or("Invalid Hugging Face reference.")?;
            format!("https://huggingface.co/v2/{repo}/manifests/{tag}")
        }
    };
    let response = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(15))
        .build()
        .map_err(|e| e.to_string())?
        .get(&manifest_url)
        .header(reqwest::header::ACCEPT, "application/vnd.docker.distribution.manifest.v2+json")
        .send()
        .await
        .map_err(|e| format!("Could not verify model '{model_ref}': {e}"))?;
    if !response.status().is_success() {
        return Err(format!(
            "Could not verify model '{model_ref}': {} returned {}. Check the exact public tag or quantization.",
            source.as_str(), response.status(),
        ));
    }
    let manifest: ModelManifest = response.json().await
        .map_err(|e| format!("Could not read manifest for '{model_ref}': {e}"))?;
    let mut model_bytes = 0_u64;
    let mut download_bytes = manifest.config.size;
    for layer in manifest.layers {
        download_bytes = download_bytes.checked_add(layer.size).ok_or("Model size exceeds the supported range.")?;
        if layer.media_type == "application/vnd.ollama.image.model" {
            model_bytes = model_bytes.checked_add(layer.size).ok_or("Model size exceeds the supported range.")?;
        }
    }
    if model_bytes == 0 {
        return Err(format!("No model weights found in the manifest for '{model_ref}'."));
    }
    Ok(ModelArtifact { model_ref: model_ref.into(), source: source.as_str(), manifest_url, model_bytes, download_bytes })
}

pub(crate) async fn models_pull(
    app: &tauri::AppHandle,
    model_ref: &str,
) -> Result<Value, String> {
    let artifact = models_inspect(model_ref).await?;
    let available_storage_bytes = crate::assistant_setup::model_storage_available(app)?;
    let required = artifact.download_bytes.saturating_add(MIN_PULL_STORAGE_BYTES);
    if available_storage_bytes < required {
        return Err(format!(
            "Insufficient free storage for '{model_ref}': {:.2} GiB available, {:.2} GiB required including a 2 GiB reserve.",
            available_storage_bytes as f64 / GIB as f64,
            required as f64 / GIB as f64,
        ));
    }
    let endpoint = crate::llm_backend::ollama_endpoint();
    models_pull_at(model_ref, &endpoint, available_storage_bytes).await
}

pub(crate) async fn models_pull_at(
    model_ref: &str,
    endpoint: &str,
    available_storage_bytes: u64,
) -> Result<Value, String> {
    let source = validate_model_ref(model_ref)?;

    if available_storage_bytes < MIN_PULL_STORAGE_BYTES {
        let avail_gb = available_storage_bytes as f64 / GIB as f64;
        return Err(format!(
            "Insufficient free storage for model pull: {avail_gb:.2} GB available, at least 2.00 GB required."
        ));
    }

    if crate::llm_backend::server_version_at(endpoint).await.is_none() {
        return Err(format!(
            "Ollama server is not reachable at {endpoint}. Start Ollama and retry."
        ));
    }

    // No overall request timeout so multi-gigabyte pulls can stream to completion.
    let pull_client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(15))
        .build()
        .map_err(|e| e.to_string())?;

    let base = endpoint.trim_end_matches('/');
    let mut response = pull_client
        .post(format!("{base}/api/pull"))
        .json(&json!({
            "model": model_ref,
            "stream": true,
        }))
        .send()
        .await
        .map_err(|e| format!("Failed starting Ollama pull for '{model_ref}': {e}"))?;

    if !response.status().is_success() {
        let status = response.status();
        let body = response.text().await.unwrap_or_default();
        return Err(format!("Ollama pull failed ({status}): {body}"));
    }

    let mut buffer = Vec::<u8>::new();
    let mut final_status = String::new();
    let mut final_digest: Option<String> = None;

    let mut process_line = |line: &str| -> Result<(), String> {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            return Ok(());
        }
        let chunk: Value = serde_json::from_str(trimmed)
            .map_err(|e| format!("Invalid Ollama pull stream chunk: {e}"))?;
        if let Some(error) = chunk["error"].as_str() {
            return Err(format!("Ollama pull failed: {error}"));
        }
        if let Some(status) = chunk["status"].as_str() {
            final_status = status.to_string();
        }
        if let Some(digest) = chunk["digest"].as_str().filter(|d| !d.is_empty()) {
            final_digest = Some(digest.to_string());
        }
        Ok(())
    };

    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|e| format!("Ollama pull stream interrupted: {e}"))?
    {
        buffer.extend_from_slice(&chunk);
        while let Some(pos) = buffer.iter().position(|&b| b == b'\n') {
            let line_bytes = buffer.drain(..=pos).collect::<Vec<u8>>();
            let line = String::from_utf8_lossy(&line_bytes);
            process_line(&line)?;
        }
    }
    if !buffer.is_empty() {
        let line = String::from_utf8_lossy(&buffer);
        process_line(&line)?;
    }

    if final_status != "success" {
        return Err(format!("Ollama pull ended before completion. Last status: {}.", if final_status.is_empty() { "none" } else { &final_status }));
    }

    let show_client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(5))
        .timeout(Duration::from_secs(60))
        .build()
        .map_err(|e| e.to_string())?;

    let show = query_ollama_show(&show_client, endpoint, model_ref).await?;
    // Loading repairs broken stop strings and measures the served window. A model
    // that cannot load stays downloaded and says why.
    let (served, load_error) = if ContextReport::new(&show, None).native_too_short() {
        (None, None)
    } else {
        match crate::managed_ollama::load_at(model_ref, endpoint, false, None).await {
            Ok(served) => (served, None),
            Err(error) => (None, Some(error)),
        }
    };
    let ready = ContextReport::new(&show, served);

    Ok(json!({
        "pulledModel": model_ref,
        "readyModel": model_ref,
        "source": source.as_str(),
        "status": final_status,
        "digest": final_digest,
        "numCtx": ready.num_ctx,
        "nativeContextLength": ready.native,
        "effectiveContext": ready.effective,
        "meetsHermes64k": load_error.is_none() && ready.meets_hermes(),
        "contextNote": load_error.or_else(|| ready.shortfall()),
        "availableStorageBytes": available_storage_bytes,
    }))
}

// ---------------------------------------------------------------------------
// 6. models test (isolated pre-switch smoke test)
// ---------------------------------------------------------------------------

pub(crate) async fn models_test(model: &str) -> Result<Value, String> {
    let endpoint = crate::llm_backend::ollama_endpoint();
    let result = models_test_at(model, &endpoint).await?;
    serde_json::to_value(result).map_err(|e| e.to_string())
}

pub(crate) async fn models_test_at(
    model: &str,
    endpoint: &str,
) -> Result<ModelTestResult, String> {
    if model.is_empty()
        || model.len() > 256
        || model.chars().any(char::is_whitespace)
        || model.bytes().any(|b| b < 0x20 || b == 0x7f)
    {
        return Err("Model name must be a non-empty identifier without whitespace or control characters.".into());
    }

    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(5))
        .timeout(Duration::from_secs(180))
        .build()
        .map_err(|e| e.to_string())?;

    let mut warnings = Vec::new();
    let show = match query_ollama_show(&client, endpoint, model).await {
        Ok(value) => value,
        Err(error) => {
            return Ok(ModelTestResult {
                model: model.to_string(),
                passed: false,
                num_ctx: None,
                native_context_length: None,
                effective_context: None,
                meets_hermes_64k: false,
                context_note: None,
                streaming_ok: false,
                sample_output: String::new(),
                ttft_ms: None,
                total_ms: 0,
                tokens_per_sec: None,
                tool_call_supported: false,
                tool_call_ok: false,
                warnings,
                error: Some(error),
            });
        }
    };

    let base = endpoint.trim_end_matches('/');

    // Step 1: Streaming completion smoke test.
    let started = Instant::now();
    let mut streaming_ok = false;
    let mut sample_output = String::new();
    let mut reasoning_output = String::new();
    let mut ttft_ms: Option<u64> = None;
    let mut chunk_count: u64 = 0;
    let mut usage_completion_tokens: Option<u64> = None;
    let mut stream_error: Option<String> = None;

    let stream_resp = client
        .post(format!("{base}/v1/chat/completions"))
        .json(&json!({
            "model": model,
            "messages": [{"role": "user", "content": "Reply with exactly: OK"}],
            "max_tokens": 32,
            "stream": true,
            "stream_options": {"include_usage": true},
        }))
        .send()
        .await;

    match stream_resp {
        Ok(mut response) => {
            if !response.status().is_success() {
                let status = response.status();
                let body = response.text().await.unwrap_or_default();
                stream_error = Some(format!(
                    "Streaming /v1/chat/completions failed ({status}): {body}"
                ));
            } else {
                let mut buf = Vec::<u8>::new();
                let mut done = false;
                let mut parse_sse = |line: &str| -> bool {
                    let trimmed = line.trim();
                    let Some(data) = trimmed.strip_prefix("data:") else {
                        return false;
                    };
                    let data = data.trim();
                    if data == "[DONE]" {
                        return true;
                    }
                    let Ok(chunk) = serde_json::from_str::<Value>(data) else {
                        return false;
                    };
                    if let Some(tokens) = chunk["usage"]["completion_tokens"].as_u64() {
                        usage_completion_tokens = Some(tokens);
                    }
                    let delta = &chunk["choices"][0]["delta"];
                    if let Some(content) = delta["content"].as_str() {
                        if !content.is_empty() {
                            if ttft_ms.is_none() {
                                ttft_ms = Some(started.elapsed().as_millis() as u64);
                            }
                            chunk_count += 1;
                            sample_output.push_str(content);
                        }
                    }
                    if let Some(reasoning) = delta["reasoning"]
                        .as_str()
                        .or_else(|| delta["reasoning_content"].as_str())
                    {
                        if !reasoning.is_empty() {
                            if ttft_ms.is_none() {
                                ttft_ms = Some(started.elapsed().as_millis() as u64);
                            }
                            chunk_count += 1;
                            reasoning_output.push_str(reasoning);
                        }
                    }
                    false
                };

                while !done {
                    match response.chunk().await {
                        Ok(Some(bytes)) => {
                            buf.extend_from_slice(&bytes);
                            while let Some(pos) = buf.iter().position(|&b| b == b'\n') {
                                let line_bytes = buf.drain(..=pos).collect::<Vec<u8>>();
                                let line = String::from_utf8_lossy(&line_bytes);
                                if parse_sse(&line) {
                                    done = true;
                                    break;
                                }
                            }
                        }
                        Ok(None) => {
                            if !buf.is_empty() {
                                let line = String::from_utf8_lossy(&buf);
                                let _ = parse_sse(&line);
                            }
                            break;
                        }
                        Err(e) => {
                            stream_error = Some(format!("Streaming response interrupted: {e}"));
                            break;
                        }
                    }
                }

                if stream_error.is_none() {
                    if !sample_output.trim().is_empty() {
                        streaming_ok = true;
                    } else if !reasoning_output.trim().is_empty() {
                        streaming_ok = true;
                        warnings.push(
                            "Model emitted only reasoning tokens within max_tokens=32; visible content was empty.".into(),
                        );
                    } else {
                        stream_error = Some(
                            "Streaming completion succeeded with empty output.".into(),
                        );
                    }
                }
            }
        }
        Err(e) => {
            stream_error = Some(format!("Streaming /v1/chat/completions request failed: {e}"));
        }
    }

    let total_ms = started.elapsed().as_millis() as u64;
    let effective_tokens = usage_completion_tokens
        .filter(|&t| t > 0)
        .unwrap_or(chunk_count);
    let tokens_per_sec = if streaming_ok && effective_tokens > 0 {
        let secs = (total_ms.max(1) as f64) / 1000.0;
        Some(((effective_tokens as f64 / secs) * 100.0).round() / 100.0)
    } else {
        None
    };

    // Step 2: Minimal OpenAI tool-call probe.
    let mut tool_call_supported = false;
    let mut tool_call_ok = false;

    let tool_resp = client
        .post(format!("{base}/v1/chat/completions"))
        .json(&json!({
            "model": model,
            "messages": [{"role": "user", "content": "Call the ping tool with message \"hello\"."}],
            "tools": [{
                "type": "function",
                "function": {
                    "name": "ping",
                    "description": "Echo a short message.",
                    "parameters": {
                        "type": "object",
                        "properties": {
                            "message": { "type": "string" }
                        },
                        "required": ["message"]
                    }
                }
            }],
            "tool_choice": "auto",
            "max_tokens": TOOL_PROBE_MAX_TOKENS,
            "stream": false,
        }))
        .send()
        .await;

    match tool_resp {
        Ok(resp) if resp.status().is_success() => {
            match resp.json::<Value>().await {
                Ok(body) if body["choices"].as_array().is_some_and(|c| !c.is_empty()) => {
                    tool_call_supported = true;
                    let called = body["choices"][0]["message"]["tool_calls"]
                        .as_array()
                        .is_some_and(|calls| !calls.is_empty());
                    tool_call_ok = called;
                    if !called {
                        warnings.push(
                            "Model accepted tool definitions without error but did not emit a tool call in the probe, so it cannot be trusted with agentic tool use.".into(),
                        );
                    }
                }
                Ok(_) => {
                    warnings.push("Tool-call probe returned an unexpected JSON payload without choices.".into());
                }
                Err(e) => {
                    warnings.push(format!("Tool-call probe returned invalid JSON: {e}"));
                }
            }
        }
        Ok(resp) => {
            let status = resp.status();
            let body = resp.text().await.unwrap_or_default();
            warnings.push(format!(
                "Tool-call probe not supported or failed ({status}): {body}"
            ));
        }
        Err(e) => {
            warnings.push(format!("Tool-call probe request failed: {e}"));
        }
    }

    // The probes above loaded the model, so Ollama now reports the window it serves.
    let served = crate::managed_ollama::served_context_at(&client, endpoint, model).await.ok().flatten();
    let context = ContextReport::new(&show, served);
    let num_ctx = context.num_ctx;
    let meets_hermes_64k = context.meets_hermes();
    let context_note = context.shortfall();
    if let Some(note) = &context_note {
        warnings.push(note.clone());
    }

    let passed = streaming_ok && meets_hermes_64k;
    let error = if passed {
        None
    } else if let Some(err) = stream_error {
        Some(err)
    } else if let Some(note) = context_note.clone() {
        Some(note)
    } else {
        Some("Model smoke test failed.".into())
    };

    Ok(ModelTestResult {
        model: model.to_string(),
        passed,
        num_ctx,
        native_context_length: context.native,
        effective_context: context.effective,
        meets_hermes_64k,
        context_note,
        streaming_ok,
        sample_output: sample_output.trim().to_string(),
        ttft_ms,
        total_ms,
        tokens_per_sec,
        tool_call_supported,
        tool_call_ok,
        warnings,
        error,
    })
}

// ---------------------------------------------------------------------------
// 7. config apply (guarded transaction with automatic rollback)
// ---------------------------------------------------------------------------

pub(crate) async fn config_apply(
    app: &tauri::AppHandle,
    payload: Value,
) -> Result<Value, String> {
    let _tx = CONFIG_TX_LOCK.lock().await;
    let dir = snapshots_dir(app)?;
    let backend = TauriBackend { app: app.clone() };
    let endpoint = crate::llm_backend::ollama_endpoint();
    config_apply_with(&backend, &dir, &endpoint, payload).await
}

async fn config_apply_with(
    backend: &dyn SelfConfigBackend,
    snapshot_dir: &Path,
    ollama_endpoint: &str,
    payload: Value,
) -> Result<Value, String> {
    let request: ConfigApplyRequest = serde_json::from_value(payload)
        .map_err(|e| format!("Invalid config apply payload: {e}"))?;

    let has_profiles = request.profiles.as_ref().is_some_and(|v| !v.is_empty());
    let has_configs = request
        .model_configs
        .as_ref()
        .is_some_and(|v| !v.is_empty());
    let has_residency = request.ollama_residency.is_some();

    if !has_profiles && !has_configs && !has_residency {
        return Err(
            "Config apply requires at least one edit in profiles, modelConfigs, or ollamaResidency."
                .into(),
        );
    }

    // Pre-validate all edits before creating snapshot or mutating anything.
    let mut validated_configs = Vec::new();
    if let Some(configs) = &request.model_configs {
        for config in configs {
            let (id, event) = validate_model_config(config)?;
            validated_configs.push((id, config.clone(), event));
        }
    }
    let mut validated_profiles = Vec::new();
    if let Some(profiles) = &request.profiles {
        for profile in profiles {
            let id = validate_profile_template(profile)?;
            validated_profiles.push((id, profile.clone()));
        }
    }

    // Step 1: Create pre-apply logical snapshot.
    let snap_label = request
        .label
        .clone()
        .unwrap_or_else(|| "pre-apply".to_string());
    let snapshot = create_snapshot_with(backend, snapshot_dir, Some(snap_label)).await?;
    let snapshot_id = snapshot.id.clone();

    // Step 2: Optional pre-switch model smoke test BEFORE mutating anything.
    let test_result = if let Some(test_model) = request.test_model.as_deref() {
        let result = models_test_at(test_model, ollama_endpoint).await?;
        if !result.passed {
            let error = result
                .error
                .clone()
                .unwrap_or_else(|| "Model smoke test failed.".into());
            return Ok(json!({
                "applied": false,
                "rolledBack": false,
                "snapshotId": snapshot_id,
                "testResult": result,
                "error": error,
            }));
        }
        Some(result)
    } else {
        None
    };

    // Step 3: Apply mutations. Any mid-apply failure triggers automatic rollback.
    let apply_outcome: Result<(Vec<String>, Vec<String>), String> = async {
        let mut updated_configs = Vec::new();
        for (id, _, event) in &validated_configs {
            backend.author_profile_event(event.clone()).await?;
            updated_configs.push(id.clone());
        }
        let mut updated_profiles = Vec::new();
        for (id, profile) in &validated_profiles {
            backend
                .author_profile_event(json!({
                    "kind": "profile_template_put",
                    "template": profile,
                }))
                .await?;
            updated_profiles.push(id.clone());
        }
        if let Some(residency) = &request.ollama_residency {
            backend.set_residency(residency.keep_model_ready).await?;
        }
        backend.emit_replica_changed();
        Ok((updated_configs, updated_profiles))
    }
    .await;

    let (updated_configs, updated_profiles) = match apply_outcome {
        Ok(ids) => ids,
        Err(apply_error) => {
            return rollback_and_report(
                backend,
                snapshot_dir,
                &snapshot_id,
                test_result,
                apply_error,
            )
            .await;
        }
    };

    // Step 4: Post-apply verification.
    let verify_outcome = verify_post_apply(
        backend,
        &validated_configs,
        &validated_profiles,
        request.ollama_residency.as_ref(),
        request.test_model.is_some(),
    )
    .await;

    match verify_outcome {
        Ok(verification) => Ok(json!({
            "applied": true,
            "rolledBack": false,
            "snapshotId": snapshot_id,
            "testResult": test_result,
            "summary": {
                "profilesUpdated": updated_profiles,
                "modelConfigsUpdated": updated_configs,
                "ollamaResidencyUpdated": request.ollama_residency.is_some(),
                "verification": verification,
            },
        })),
        Err(verify_error) => {
            rollback_and_report(
                backend,
                snapshot_dir,
                &snapshot_id,
                test_result,
                verify_error,
            )
            .await
        }
    }
}

async fn rollback_and_report(
    backend: &dyn SelfConfigBackend,
    snapshot_dir: &Path,
    snapshot_id: &str,
    test_result: Option<ModelTestResult>,
    cause: String,
) -> Result<Value, String> {
    match restore_snapshot_unlocked(backend, snapshot_dir, snapshot_id).await {
        Ok(_) => Ok(json!({
            "applied": false,
            "rolledBack": true,
            "snapshotId": snapshot_id,
            "testResult": test_result,
            "error": cause,
        })),
        Err(rollback_err) => Ok(json!({
            "applied": false,
            "rolledBack": false,
            "snapshotId": snapshot_id,
            "testResult": test_result,
            "error": format!("{cause}; automatic rollback to '{snapshot_id}' also failed: {rollback_err}"),
        })),
    }
}

async fn verify_post_apply(
    backend: &dyn SelfConfigBackend,
    expected_configs: &[(String, Value, Value)],
    expected_profiles: &[(String, Value)],
    expected_residency: Option<&OllamaResidencyApply>,
    tested_local_model: bool,
) -> Result<Value, String> {
    let health = backend.runtime_health().await?;
    if health.desktop_health != "ok" {
        return Err(format!(
            "Post-apply verification failed: desktop health is '{}'.",
            health.desktop_health
        ));
    }
    if !health.hermes_installed || health.hermes_status != "ready" {
        return Err(format!(
            "Post-apply verification failed: Hermes runtime is not ready (status: '{}').",
            health.hermes_status
        ));
    }

    let requires_local_ollama = tested_local_model
        || expected_residency.is_some_and(|r| r.keep_model_ready)
        || expected_configs.iter().any(|(_, cfg, _)| {
            cfg["entries"].as_array().is_some_and(|entries| {
                entries.iter().any(|entry| {
                    entry["kind"].as_str() == Some("local")
                        && entry["engine"].as_str() == Some("ollama")
                        && health
                            .device_id
                            .as_deref()
                            .is_none_or(|local_id| entry["deviceId"].as_str() == Some(local_id))
                })
            })
        });

    if requires_local_ollama && !health.ollama_reachable {
        return Err(format!(
            "Post-apply verification failed: Ollama is not reachable (status: '{}').",
            health.ollama_status
        ));
    }

    // Verify model configs read back cleanly.
    if !expected_configs.is_empty() {
        let rows = backend.read_model_config_rows().await?;
        let active = active_model_configs_from_rows(&rows)?;
        let by_id: HashMap<&str, &Value> = active
            .iter()
            .filter_map(|c| c["configId"].as_str().map(|id| (id, c)))
            .collect();
        for (id, expected, _) in expected_configs {
            let Some(actual) = by_id.get(id.as_str()) else {
                return Err(format!(
                    "Post-apply verification failed: model config '{id}' not found on read-back."
                ));
            };
            if *actual != expected {
                return Err(format!(
                    "Post-apply verification failed: model config '{id}' read-back did not match applied value."
                ));
            }
        }
    }

    // Verify profile templates read back cleanly.
    if !expected_profiles.is_empty() {
        let rows = backend.read_profile_rows().await?;
        let active = active_profiles_from_rows(&rows)?;
        let by_id: HashMap<&str, &Value> = active
            .iter()
            .filter_map(|p| p["templateId"].as_str().map(|id| (id, p)))
            .collect();
        for (id, expected) in expected_profiles {
            let Some(actual) = by_id.get(id.as_str()) else {
                return Err(format!(
                    "Post-apply verification failed: profile '{id}' not found on read-back."
                ));
            };
            if *actual != expected {
                return Err(format!(
                    "Post-apply verification failed: profile '{id}' read-back did not match applied value."
                ));
            }
        }
    }

    // Verify ollama residency read back cleanly.
    if let Some(expected) = expected_residency {
        let actual = backend.read_residency().await?;
        if actual.keep_model_ready != expected.keep_model_ready {
            return Err(
                "Post-apply verification failed: ollamaResidency read-back did not match.".into(),
            );
        }
    }

    Ok(json!({
        "desktopHealth": health.desktop_health,
        "hermesStatus": health.hermes_status,
        "ollamaReachable": health.ollama_reachable,
        "ollamaModelCount": health.ollama_models.len(),
        "readbackVerified": true,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::DateTime;
    use std::{
        io::{Read, Write},
        sync::{
            atomic::{AtomicBool, Ordering},
            Arc, Mutex,
        },
    };

    fn sample_profile(id: &str, name: &str, protected: bool, model_config_id: &str) -> Value {
        json!({
            "templateId": id,
            "displayName": name,
            "description": "Test profile",
            "instructions": "Be helpful.",
            "protected": protected,
            "spawnDeviceIds": [],
            "modelConfigId": model_config_id,
            "startingTemplate": "general"
        })
    }

    #[test]
    fn profile_max_vram_gb_is_optional_and_bounded() {
        let mut profile = sample_profile("research", "Research", false, "default");
        assert!(validate_profile_template(&profile).is_ok());
        for valid in [json!(null), json!(1), json!(12), json!(7.5), json!(512)] {
            profile["maxVramGb"] = valid.clone();
            assert!(validate_profile_template(&profile).is_ok(), "expected {valid} to pass");
        }
        for invalid in [json!(0.5), json!(513), json!("8"), json!(true)] {
            profile["maxVramGb"] = invalid.clone();
            assert!(validate_profile_template(&profile).is_err(), "expected {invalid} to fail");
        }
    }

    fn sample_model_config(id: &str, name: &str, model: &str) -> Value {
        json!({
            "configId": id,
            "name": name,
            "entries": [
                {
                    "kind": "local",
                    "deviceId": "dev-1",
                    "engine": "ollama",
                    "model": model
                }
            ]
        })
    }

    struct MockState {
        profiles: HashMap<String, Value>,
        model_configs: HashMap<String, Value>,
        residency: crate::ollama_residency::ResidencyState,
        emits: usize,
        health: RuntimeHealthSnapshot,
        model_config_reads: usize,
        corrupt_readback_on_read: Option<usize>,
    }

    struct MockBackend {
        state: Arc<Mutex<MockState>>,
    }

    impl MockBackend {
        fn new() -> Self {
            let mut profiles = HashMap::new();
            profiles.insert(
                "assistant-companion".into(),
                json!({
                    "kind": "profile_template_put",
                    "template": sample_profile("assistant-companion", "Avatar", true, "default"),
                }),
            );
            let mut model_configs = HashMap::new();
            model_configs.insert(
                "default".into(),
                json!({
                    "kind": "model_config_put",
                    "configId": "default",
                    "name": "Default",
                    "entries": [
                        {"kind": "local", "deviceId": "dev-1", "engine": "ollama", "model": "avatar-qwen3-5-4b:1234567890ab-64k"}
                    ]
                }),
            );
            Self {
                state: Arc::new(Mutex::new(MockState {
                    profiles,
                    model_configs,
                    residency: crate::ollama_residency::ResidencyState {
                        keep_model_ready: false,
                        pinned_model: None,
                    },
                    emits: 0,
                    health: RuntimeHealthSnapshot {
                        desktop_health: "ok".into(),
                        hermes_status: "ready".into(),
                        hermes_installed: true,
                        ollama_reachable: true,
                        ollama_status: "ready".into(),
                        ollama_models: vec!["avatar-qwen3-5-4b:1234567890ab-64k".into()],
                        device_id: Some("dev-1".into()),
                    },
                    model_config_reads: 0,
                    corrupt_readback_on_read: None,
                })),
            }
        }
    }

    impl SelfConfigBackend for MockBackend {
        fn read_profile_rows(&self) -> BoxFuture<'_, Result<Value, String>> {
            let state = self.state.clone();
            Box::pin(async move {
                let s = state.lock().unwrap();
                let mut rows: Vec<Value> = s.profiles.values().cloned().collect();
                rows.sort_by(|a, b| {
                    let ak = a["template"]["templateId"]
                        .as_str()
                        .or_else(|| a["templateId"].as_str())
                        .unwrap_or("");
                    let bk = b["template"]["templateId"]
                        .as_str()
                        .or_else(|| b["templateId"].as_str())
                        .unwrap_or("");
                    ak.cmp(bk)
                });
                Ok(Value::Array(rows))
            })
        }

        fn read_model_config_rows(&self) -> BoxFuture<'_, Result<Value, String>> {
            let state = self.state.clone();
            Box::pin(async move {
                let mut s = state.lock().unwrap();
                s.model_config_reads += 1;
                let mut rows: Vec<Value> = s.model_configs.values().cloned().collect();
                if s.corrupt_readback_on_read == Some(s.model_config_reads) {
                    rows.clear();
                }
                rows.sort_by(|a, b| {
                    a["configId"]
                        .as_str()
                        .unwrap_or("")
                        .cmp(b["configId"].as_str().unwrap_or(""))
                });
                Ok(Value::Array(rows))
            })
        }

        fn author_profile_event(&self, event: Value) -> BoxFuture<'_, Result<Value, String>> {
            let state = self.state.clone();
            Box::pin(async move {
                let mut s = state.lock().unwrap();
                match event["kind"].as_str() {
                    Some("model_config_put") => {
                        let id = event["configId"].as_str().unwrap().to_string();
                        s.model_configs.insert(id, event.clone());
                    }
                    Some("model_config_removed") => {
                        let id = event["configId"].as_str().unwrap().to_string();
                        s.model_configs.insert(id, event.clone());
                    }
                    Some("profile_template_put") => {
                        let id = event["template"]["templateId"].as_str().unwrap().to_string();
                        s.profiles.insert(id, event.clone());
                    }
                    Some("profile_template_removed") => {
                        let id = event["templateId"].as_str().unwrap().to_string();
                        s.profiles.insert(id, event.clone());
                    }
                    other => return Err(format!("Unsupported event kind: {other:?}")),
                }
                Ok(json!({"outcome": {"outcome": "applied", "head": null}, "entry": event}))
            })
        }

        fn read_residency(
            &self,
        ) -> BoxFuture<'_, Result<crate::ollama_residency::ResidencyState, String>> {
            let state = self.state.clone();
            Box::pin(async move { Ok(state.lock().unwrap().residency.clone()) })
        }

        fn set_residency(
            &self,
            enabled: bool,
        ) -> BoxFuture<'_, Result<crate::ollama_residency::ResidencyState, String>> {
            let state = self.state.clone();
            Box::pin(async move {
                let mut s = state.lock().unwrap();
                s.residency.keep_model_ready = enabled;
                Ok(s.residency.clone())
            })
        }

        fn emit_replica_changed(&self) {
            self.state.lock().unwrap().emits += 1;
        }

        fn runtime_health(&self) -> BoxFuture<'_, Result<RuntimeHealthSnapshot, String>> {
            let state = self.state.clone();
            Box::pin(async move { Ok(state.lock().unwrap().health.clone()) })
        }
    }

    struct MockHttpServer {
        endpoint: String,
        stop: Arc<AtomicBool>,
        handle: Option<std::thread::JoinHandle<()>>,
    }

    impl MockHttpServer {
        fn start<F>(handler: F) -> Self
        where
            F: Fn(&str, &str) -> (u16, &'static str, String) + Send + 'static,
        {
            let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            let endpoint = format!("http://{}", listener.local_addr().unwrap());
            listener.set_nonblocking(true).unwrap();
            let stop = Arc::new(AtomicBool::new(false));
            let stopping = stop.clone();
            let handle = std::thread::spawn(move || {
                while !stopping.load(Ordering::SeqCst) {
                    if let Ok((mut socket, _)) = listener.accept() {
                        socket.set_nonblocking(false).unwrap();
                        socket
                            .set_read_timeout(Some(Duration::from_secs(2)))
                            .unwrap();
                        let mut buf = vec![0u8; 16384];
                        let mut total = 0;
                        loop {
                            match socket.read(&mut buf[total..]) {
                                Ok(0) => break,
                                Ok(n) => {
                                    total += n;
                                    let text = String::from_utf8_lossy(&buf[..total]);
                                    if let Some((headers, body)) = text.split_once("\r\n\r\n") {
                                        let content_len = headers
                                            .lines()
                                            .find_map(|l| {
                                                let (k, v) = l.split_once(':')?;
                                                if k.eq_ignore_ascii_case("content-length") {
                                                    v.trim().parse::<usize>().ok()
                                                } else {
                                                    None
                                                }
                                            })
                                            .unwrap_or(0);
                                        if body.len() >= content_len {
                                            break;
                                        }
                                    }
                                    if total == buf.len() {
                                        break;
                                    }
                                }
                                Err(_) => break,
                            }
                        }
                        let req = String::from_utf8_lossy(&buf[..total]).to_string();
                        let first_line = req.lines().next().unwrap_or("");
                        let body_str = req.split_once("\r\n\r\n").map(|(_, b)| b).unwrap_or("");
                        let (status, content_type, reply) = handler(first_line, body_str);
                        let reason = match status {
                            200 => "OK",
                            400 => "Bad Request",
                            404 => "Not Found",
                            _ => "Error",
                        };
                        let _ = write!(
                            socket,
                            "HTTP/1.1 {status} {reason}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{reply}",
                            reply.len()
                        );
                    } else {
                        std::thread::sleep(Duration::from_millis(5));
                    }
                }
            });
            Self {
                endpoint,
                stop,
                handle: Some(handle),
            }
        }
    }

    impl Drop for MockHttpServer {
        fn drop(&mut self) {
            self.stop.store(true, Ordering::SeqCst);
            if let Some(handle) = self.handle.take() {
                let _ = handle.join();
            }
        }
    }

    #[test]
    fn validates_trusted_model_references_and_rejects_untrusted_sources() {
        assert_eq!(
            validate_model_ref("qwen3.5:4b").unwrap(),
            TrustedModelSource::OllamaLibrary
        );
        assert_eq!(
            validate_model_ref("llama3.2").unwrap(),
            TrustedModelSource::OllamaLibrary
        );
        assert_eq!(
            validate_model_ref("library/qwen3:8b-instruct-q4_K_M").unwrap(),
            TrustedModelSource::OllamaLibrary
        );
        assert_eq!(
            validate_model_ref("hf.co/bartowski/Qwen2.5-7B-Instruct-GGUF:Q4_K_M").unwrap(),
            TrustedModelSource::HuggingFaceGguf
        );
        assert_eq!(
            validate_model_ref("hf.co/PrismML/Bonsai-2-GGUF").unwrap(),
            TrustedModelSource::HuggingFaceGguf
        );

        for rejected in [
            "",
            " ",
            "qwen3:4b ",
            "https://evil.com/model.gguf",
            "http://127.0.0.1:8000/model",
            "evil.com/model:latest",
            "evil.com/org/model:latest",
            "localhost:5000/model",
            "hf.co/org/repo/extra",
            "hf.co/../etc/passwd",
            "qwen3:4b;rm -rf /",
            "qwen3:4b$(whoami)",
            "qwen3:4b|cat",
            "qwen3:4b`id`",
            "a/b/c:tag",
            "hf.co/org",
            "qwen3:4b:extra",
        ] {
            assert!(
                validate_model_ref(rejected).is_err(),
                "expected '{rejected}' to be rejected"
            );
        }
    }

    #[test]
    fn cloud_provider_summaries_strip_all_sealed_secret_fields() {
        let rows = json!([
            {
                "kind": "cloud_provider_put",
                "providerId": "openai",
                "label": "OpenAI",
                "sealed": {
                    "algorithm": "p256-aes-256-gcm",
                    "iv": "abc",
                    "ciphertext": "secret-blob",
                    "envelopes": []
                }
            },
            {
                "kind": "cloud_provider_removed",
                "providerId": "anthropic"
            }
        ]);
        let summaries = cloud_provider_summaries_from_rows(&rows).unwrap();
        assert_eq!(summaries.len(), 1);
        assert_eq!(
            summaries[0],
            json!({"providerId": "openai", "label": "OpenAI"})
        );
        assert!(!summaries[0].to_string().contains("secret-blob"));
        assert!(!summaries[0].to_string().contains("sealed"));
    }

    #[tokio::test]
    async fn models_pull_checks_storage_pulls_and_measures_the_served_context() {
        let calls = Arc::new(Mutex::new(Vec::<String>::new()));
        let log = calls.clone();
        let served = Arc::new(Mutex::new(65_536_u64));
        let window = served.clone();
        let server = MockHttpServer::start(move |first_line, _body| {
            log.lock().unwrap().push(first_line.to_string());
            if first_line.starts_with("GET /api/version ") {
                (200, "application/json", r#"{"version":"0.40.21"}"#.into())
            } else if first_line.starts_with("POST /api/pull ") {
                let stream = format!(
                    "{{\"status\":\"downloading\",\"digest\":\"sha256:{}\",\"total\":100,\"completed\":100}}\n{{\"status\":\"success\"}}\n",
                    "a".repeat(64)
                );
                (200, "application/x-ndjson", stream)
            } else if first_line.starts_with("POST /api/show ") {
                (200, "application/json", show_with(None, Some(262_144)).to_string())
            } else if first_line.starts_with("POST /api/generate ") {
                (200, "application/json", r#"{"done":true}"#.into())
            } else if first_line.starts_with("GET /api/ps ") {
                let context = *window.lock().unwrap();
                (200, "application/json", json!({"models": [{"name": "qwen3.5:4b", "context_length": context}]}).to_string())
            } else {
                (404, "application/json", r#"{"error":"unknown"}"#.into())
            }
        });

        // Pre-flight storage check fails cleanly under 2 GB.
        let low_disk = models_pull_at("qwen3.5:4b", &server.endpoint, GIB).await;
        assert!(low_disk.unwrap_err().contains("Insufficient free storage"));

        let result = models_pull_at("qwen3.5:4b", &server.endpoint, 10 * GIB).await.unwrap();
        assert_eq!(result["readyModel"], "qwen3.5:4b");
        assert_eq!(result["effectiveContext"], 65_536);
        assert_eq!(result["meetsHermes64k"], true);
        assert_eq!(result["availableStorageBytes"], 10 * GIB);

        *served.lock().unwrap() = 4096;
        let small = models_pull_at("qwen3.5:4b", &server.endpoint, 10 * GIB).await.unwrap();
        assert_eq!(small["meetsHermes64k"], false);
        assert!(small["contextNote"].as_str().unwrap().contains("OLLAMA_CONTEXT_LENGTH=65536"));
        assert!(calls.lock().unwrap().iter().all(|line| !line.starts_with("POST /api/create ")), "no copies");
    }

    fn show_with(num_ctx: Option<u64>, native: Option<u64>) -> Value {
        let mut info = serde_json::Map::new();
        info.insert("general.parameter_count".into(), json!(600_000_000_u64));
        if let Some(native) = native {
            info.insert("qwen3.context_length".into(), json!(native));
        }
        json!({
            "model_info": info,
            "parameters": num_ctx.map(|n| format!("num_ctx {n}
")).unwrap_or_default(),
        })
    }

    #[test]
    fn the_64k_check_uses_the_context_ollama_will_really_run() {
        let report = |num_ctx, native| ContextReport::new(&show_with(num_ctx, native), None);
        // qwen3 0.6B and 1.7B: a 64K setting is still clamped to the native 40960.
        let clamped = report(Some(65536), Some(40960));
        assert_eq!(clamped.effective, Some(40960));
        assert!(!clamped.meets_hermes());
        let note = clamped.shortfall().unwrap();
        assert!(note.contains("native context is 40960") && note.contains("clamps"), "{note}");
        // SmolLM2: native 8192.
        assert!(!report(Some(65536), Some(8192)).meets_hermes());
        // A long-context model set to 64K, and one with a larger native window.
        assert!(report(Some(65536), Some(262_144)).meets_hermes());
        assert!(report(Some(131_072), Some(131_072)).meets_hermes());
        // Without num_ctx the server's served window decides.
        assert!(!report(None, Some(262_144)).meets_hermes());
        assert!(ContextReport::new(&show_with(None, Some(262_144)), Some(65536)).meets_hermes());
        let small = ContextReport::new(&show_with(None, Some(262_144)), Some(4096));
        assert!(!small.meets_hermes());
        assert!(small.shortfall().unwrap().contains("with 4096 tokens"));
        // Without model_info the configured num_ctx is all there is to go on.
        assert!(report(Some(65536), None).meets_hermes());
    }

    #[tokio::test]
    async fn models_test_reports_false_and_explains_when_native_context_is_short() {
        let server = MockHttpServer::start(move |first_line, body_str| {
            if first_line.starts_with("POST /api/show ") {
                let parsed: Value = serde_json::from_str(body_str).unwrap_or_default();
                let native = if parsed["model"] == "qwen3-0.6b-64k" { 40960 } else { 262_144 };
                (200, "application/json", show_with(Some(65536), Some(native)).to_string())
            } else {
                (404, "application/json", r#"{"error":"unavailable"}"#.into())
            }
        });
        let short = models_test_at("qwen3-0.6b-64k", &server.endpoint).await.unwrap();
        assert_eq!(short.num_ctx, Some(65536));
        assert_eq!(short.native_context_length, Some(40960));
        assert_eq!(short.effective_context, Some(40960));
        assert!(!short.meets_hermes_64k);
        assert!(!short.passed);
        assert!(short.context_note.as_deref().unwrap().contains("native context is 40960"));
        assert!(short.error.as_deref().unwrap_or_default().len() > 0);
        let long = models_test_at("long-64k", &server.endpoint).await.unwrap();
        assert!(long.meets_hermes_64k);
        assert_eq!(long.effective_context, Some(65536));
        assert!(long.context_note.is_none());
    }

    #[tokio::test]
    async fn models_pull_does_not_load_a_model_with_a_short_native_context() {
        let server = MockHttpServer::start(move |first_line, _body| {
            if first_line.starts_with("GET /api/version ") {
                (200, "application/json", r#"{"version":"0.40.21"}"#.into())
            } else if first_line.starts_with("POST /api/pull ") {
                (200, "application/x-ndjson", "{\"status\":\"success\"}\n".into())
            } else if first_line.starts_with("POST /api/show ") {
                (200, "application/json", show_with(None, Some(40960)).to_string())
            } else {
                (404, "application/json", r#"{"error":"unknown"}"#.into())
            }
        });
        let result = models_pull_at("qwen3:0.6b", &server.endpoint, 10 * GIB).await.unwrap();
        assert_eq!(result["readyModel"], "qwen3:0.6b");
        assert_eq!(result["meetsHermes64k"], false);
        assert_eq!(result["nativeContextLength"], 40960);
        assert_eq!(result["effectiveContext"], Value::Null);
        assert!(result["contextNote"].as_str().unwrap().contains("native context is 40960"));
    }

    #[test]
    fn ensure_author_applied_reads_the_real_replica_author_response() {
        use assistant_conversation_store::replica_store::IngestOutcome;
        // `ReplicaRequest::Author` nests the serialized `IngestOutcome` under "outcome".
        let outcome = |name: &'static str| {
            let outcome = IngestOutcome { outcome: name, rejection: None, head: None, authoring_blocked: false };
            json!({"entry": {}, "outcome": serde_json::to_value(outcome).unwrap()})
        };
        assert!(ensure_author_applied(&outcome("applied")).is_ok());
        assert!(ensure_author_applied(&outcome("rejected")).unwrap_err().contains("rejected"));
        assert!(ensure_author_applied(&json!({"outcome": "applied"})).is_err());
        assert!(ensure_author_applied(&json!({})).is_err());
    }

    #[tokio::test]
    async fn models_test_verifies_64k_gate_streaming_and_tool_call_probe() {
        let server = MockHttpServer::start(|first_line, body_str| {
            if first_line.starts_with("POST /api/show ") {
                let parsed: Value = serde_json::from_str(body_str).unwrap_or_default();
                let model = parsed["model"].as_str().unwrap_or("");
                if model == "good-64k" || model == "no-call-64k" {
                    (
                        200,
                        "application/json",
                        json!({"parameters": "num_ctx 65536\n"}).to_string(),
                    )
                } else {
                    (
                        200,
                        "application/json",
                        json!({"parameters": "num_ctx 4096\n"}).to_string(),
                    )
                }
            } else if first_line.starts_with("POST /v1/chat/completions ") {
                let parsed: Value = serde_json::from_str(body_str).unwrap_or_default();
                if parsed["stream"] == true {
                    let sse = concat!(
                        "data: {\"choices\":[{\"delta\":{\"content\":\"O\"}}]}\n\n",
                        "data: {\"choices\":[{\"delta\":{\"content\":\"K\"}}],\"usage\":{\"completion_tokens\":2}}\n\n",
                        "data: [DONE]\n\n"
                    );
                    (200, "text/event-stream", sse.into())
                } else if parsed["model"] == "good-64k" {
                    (
                        200,
                        "application/json",
                        json!({
                            "choices": [{
                                "message": {
                                    "role": "assistant",
                                    "tool_calls": [{
                                        "id": "call_1",
                                        "type": "function",
                                        "function": {"name": "ping", "arguments": "{\"message\":\"hello\"}"}
                                    }]
                                }
                            }]
                        })
                        .to_string(),
                    )
                } else if parsed["model"] == "no-call-64k" {
                    (
                        200,
                        "application/json",
                        json!({"choices": [{"message": {"role": "assistant", "content": "hello"}}]}).to_string(),
                    )
                } else {
                    (
                        400,
                        "application/json",
                        r#"{"error":{"message":"model does not support tools"}}"#.into(),
                    )
                }
            } else {
                (404, "application/json", "{}".into())
            }
        });

        let good = models_test_at("good-64k", &server.endpoint).await.unwrap();
        assert!(good.passed);
        assert!(good.meets_hermes_64k);
        assert_eq!(good.num_ctx, Some(65536));
        assert!(good.streaming_ok);
        assert_eq!(good.sample_output, "OK");
        assert!(good.ttft_ms.is_some());
        assert!(good.tokens_per_sec.is_some());
        assert!(good.tool_call_supported);
        assert!(good.tool_call_ok);
        assert!(good.error.is_none());

        // A model that accepts tool definitions but never calls one is not tool-capable.
        let no_call = models_test_at("no-call-64k", &server.endpoint).await.unwrap();
        assert!(no_call.passed);
        assert!(no_call.tool_call_supported);
        assert!(!no_call.tool_call_ok);
        assert!(no_call.warnings.iter().any(|w| w.contains("did not emit a tool call")));

        let small_ctx = models_test_at("small-4k", &server.endpoint).await.unwrap();
        assert!(!small_ctx.passed);
        assert!(!small_ctx.meets_hermes_64k);
        assert_eq!(small_ctx.num_ctx, Some(4096));
        assert!(small_ctx.streaming_ok);
        assert!(!small_ctx.tool_call_ok);
        assert!(small_ctx.error.is_some());
    }

    #[tokio::test]
    async fn snapshot_create_list_show_and_restore_preserves_protected_and_default() {
        let dir = tempfile::tempdir().unwrap();
        let backend = MockBackend::new();

        // Create initial snapshot.
        let snap = create_snapshot_with(&backend, dir.path(), Some("baseline".into()))
            .await
            .unwrap();
        assert_eq!(snap.profiles.len(), 1);
        assert_eq!(snap.model_configs.len(), 1);
        assert!(!snap.ollama_residency.keep_model_ready);

        // Mutate state: add a custom profile, add a custom model config, modify default config, enable residency.
        backend
            .author_profile_event(json!({
                "kind": "model_config_put",
                "configId": "custom-cfg",
                "name": "Custom",
                "entries": []
            }))
            .await
            .unwrap();
        backend
            .author_profile_event(json!({
                "kind": "model_config_put",
                "configId": "default",
                "name": "Modified Default",
                "entries": []
            }))
            .await
            .unwrap();
        backend
            .author_profile_event(json!({
                "kind": "profile_template_put",
                "template": sample_profile("researcher", "Research", false, "custom-cfg")
            }))
            .await
            .unwrap();
        backend.set_residency(true).await.unwrap();

        let listed = list_snapshots_in(dir.path()).unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].id, snap.id);
        let loaded = load_snapshot_in(dir.path(), &snap.id).unwrap();
        assert_eq!(loaded, snap);

        // Restore snapshot.
        let restored = restore_snapshot_unlocked(&backend, dir.path(), &snap.id)
            .await
            .unwrap();
        assert_eq!(restored["restored"], true);
        assert_eq!(restored["profilesRemoved"], json!(["researcher"]));
        assert_eq!(restored["modelConfigsRemoved"], json!(["custom-cfg"]));

        // Verify logical state reverted without touching any SQLite file.
        let active_profiles =
            active_profiles_from_rows(&backend.read_profile_rows().await.unwrap()).unwrap();
        assert_eq!(active_profiles.len(), 1);
        assert_eq!(active_profiles[0]["templateId"], "assistant-companion");

        let active_configs =
            active_model_configs_from_rows(&backend.read_model_config_rows().await.unwrap())
                .unwrap();
        assert_eq!(active_configs.len(), 1);
        assert_eq!(active_configs[0]["name"], "Default");
        assert!(!backend.read_residency().await.unwrap().keep_model_ready);
    }

    #[tokio::test]
    async fn config_apply_aborts_before_mutation_when_test_model_fails() {
        let dir = tempfile::tempdir().unwrap();
        let backend = MockBackend::new();
        let server = MockHttpServer::start(|first_line, _| {
            if first_line.starts_with("POST /api/show ") {
                (200, "application/json", json!({"parameters": "num_ctx 4096\n"}).to_string())
            } else {
                (
                    200,
                    "text/event-stream",
                    "data: {\"choices\":[{\"delta\":{\"content\":\"OK\"}}]}\n\ndata: [DONE]\n\n"
                        .into(),
                )
            }
        });

        let payload = json!({
            "label": "try-bad-model",
            "testModel": "bad-4k",
            "modelConfigs": [sample_model_config("default", "Should Not Apply", "bad-4k")],
            "ollamaResidency": {"keepModelReady": true}
        });
        let outcome = config_apply_with(&backend, dir.path(), &server.endpoint, payload)
            .await
            .unwrap();
        assert_eq!(outcome["applied"], false);
        assert_eq!(outcome["rolledBack"], false);
        assert!(outcome["snapshotId"].as_str().is_some());
        assert_eq!(outcome["testResult"]["passed"], false);

        // Verify nothing was mutated.
        let active_configs =
            active_model_configs_from_rows(&backend.read_model_config_rows().await.unwrap())
                .unwrap();
        assert_eq!(active_configs[0]["name"], "Default");
        assert!(!backend.read_residency().await.unwrap().keep_model_ready);
    }

    #[tokio::test]
    async fn config_apply_automatically_rolls_back_on_post_apply_verification_failure() {
        let dir = tempfile::tempdir().unwrap();
        let backend = MockBackend::new();
        // Force Hermes unhealthy so post-apply verification fails.
        backend.state.lock().unwrap().health.hermes_status = "missing".into();
        backend.state.lock().unwrap().health.hermes_installed = false;

        let payload = json!({
            "label": "will-fail-verify",
            "modelConfigs": [sample_model_config("default", "New Default", "avatar-qwen3-5-4b:1234567890ab-64k")],
            "profiles": [sample_profile("researcher", "Research", false, "default")],
            "ollamaResidency": {"keepModelReady": true}
        });
        let outcome = config_apply_with(&backend, dir.path(), "http://127.0.0.1:9", payload)
            .await
            .unwrap();
        assert_eq!(outcome["applied"], false);
        assert_eq!(outcome["rolledBack"], true);
        assert!(outcome["error"].as_str().unwrap().contains("Hermes runtime is not ready"));

        // Verify automatic rollback restored original config, removed added profile, and reset residency.
        let active_configs =
            active_model_configs_from_rows(&backend.read_model_config_rows().await.unwrap())
                .unwrap();
        assert_eq!(active_configs.len(), 1);
        assert_eq!(active_configs[0]["name"], "Default");

        let active_profiles =
            active_profiles_from_rows(&backend.read_profile_rows().await.unwrap()).unwrap();
        assert_eq!(active_profiles.len(), 1);
        assert_eq!(active_profiles[0]["templateId"], "assistant-companion");

        assert!(!backend.read_residency().await.unwrap().keep_model_ready);
    }

    #[tokio::test]
    async fn config_apply_succeeds_with_passing_test_and_verification() {
        let dir = tempfile::tempdir().unwrap();
        let backend = MockBackend::new();
        let server = MockHttpServer::start(|first_line, body_str| {
            if first_line.starts_with("POST /api/show ") {
                (
                    200,
                    "application/json",
                    json!({"parameters": "num_ctx 65536\n"}).to_string(),
                )
            } else if first_line.starts_with("POST /v1/chat/completions ") {
                let parsed: Value = serde_json::from_str(body_str).unwrap_or_default();
                if parsed["stream"] == true {
                    (
                        200,
                        "text/event-stream",
                        "data: {\"choices\":[{\"delta\":{\"content\":\"OK\"}}],\"usage\":{\"completion_tokens\":1}}\n\ndata: [DONE]\n\n"
                            .into(),
                    )
                } else {
                    (
                        200,
                        "application/json",
                        json!({"choices":[{"message":{"role":"assistant","tool_calls":[{"id":"1","type":"function","function":{"name":"ping","arguments":"{\"message\":\"hello\"}"}}]}}]}).to_string(),
                    )
                }
            } else {
                (404, "application/json", "{}".into())
            }
        });

        let payload = json!({
            "label": "upgrade-model",
            "testModel": "avatar-new-64k",
            "modelConfigs": [sample_model_config("default", "Upgraded Default", "avatar-new-64k")],
            "ollamaResidency": {"keepModelReady": true}
        });
        let outcome = config_apply_with(&backend, dir.path(), &server.endpoint, payload)
            .await
            .unwrap();
        assert_eq!(outcome["applied"], true);
        assert_eq!(outcome["rolledBack"], false);
        assert_eq!(outcome["testResult"]["passed"], true);
        assert_eq!(outcome["summary"]["modelConfigsUpdated"], json!(["default"]));
        assert_eq!(outcome["summary"]["ollamaResidencyUpdated"], true);
        assert_eq!(outcome["summary"]["verification"]["readbackVerified"], true);

        let active_configs =
            active_model_configs_from_rows(&backend.read_model_config_rows().await.unwrap())
                .unwrap();
        assert_eq!(active_configs[0]["name"], "Upgraded Default");
        assert!(backend.read_residency().await.unwrap().keep_model_ready);
    }

    #[test]
    fn validates_model_configs_and_rejects_malformed_shapes() {
        let valid = json!({
            "configId": "performance",
            "name": "Performance",
            "entries": [
                {"kind": "cloud", "provider": "openai", "model": "gpt-4.1"},
                {"kind": "local", "deviceId": "dev-1", "engine": "ollama", "model": "qwen3.5:4b"}
            ]
        });
        let (id, event) = validate_model_config(&valid).unwrap();
        assert_eq!(id, "performance");
        assert_eq!(event["kind"], "model_config_put");

        assert!(validate_model_config(&json!({
            "configId": "../bad",
            "name": "Bad",
            "entries": []
        }))
        .is_err());
        assert!(validate_model_config(&json!({
            "configId": "ok",
            "name": "Extra",
            "entries": [],
            "extra": true
        }))
        .is_err());
        assert!(validate_model_config(&json!({
            "configId": "ok",
            "name": "BadEntry",
            "entries": [{"kind": "cloud", "provider": "openai"}]
        }))
        .is_err());

        let dynamic = json!({
            "configId": "dynamic",
            "name": "Dynamic",
            "entries": [{"kind": "local", "deviceId": "dev-1", "engine": "llamacpp", "model": "Qwen4", "whenShort": "slow"}],
            "dynamic": {"firstTokenMs": 2000, "minContextTokens": 131072, "minTokensPerSecond": 30}
        });
        let (_, event) = validate_model_config(&dynamic).unwrap();
        assert_eq!(event["dynamic"]["minContextTokens"], 131072);
        assert_eq!(event["entries"][0]["whenShort"], "slow");
        assert!(validate_model_config(&json!({
            "configId": "ok", "name": "BadWhenShort",
            "entries": [{"kind": "local", "deviceId": "d", "engine": "ollama", "model": "m", "whenShort": "never"}]
        }))
        .is_err());
        assert!(validate_model_config(&json!({
            "configId": "ok", "name": "BadFloors", "entries": [],
            "dynamic": {"firstTokenMs": 2000, "minContextTokens": 10}
        }))
        .is_err());
    }

    #[tokio::test]
    async fn config_apply_rolls_back_when_readback_verification_fails() {
        let dir = tempfile::tempdir().unwrap();
        let backend = MockBackend::new();
        // Read #1 happens during pre-apply snapshot creation; read #2 is post-apply verification.
        backend.state.lock().unwrap().corrupt_readback_on_read = Some(2);

        let payload = json!({
            "label": "readback-mismatch",
            "modelConfigs": [sample_model_config("default", "Corrupted Write", "avatar-qwen3-5-4b:1234567890ab-64k")],
            "ollamaResidency": {"keepModelReady": true}
        });
        let outcome = config_apply_with(&backend, dir.path(), "http://127.0.0.1:9", payload)
            .await
            .unwrap();
        assert_eq!(outcome["applied"], false);
        assert_eq!(outcome["rolledBack"], true);
        assert!(outcome["error"].as_str().unwrap().contains("not found on read-back"));

        let active_configs =
            active_model_configs_from_rows(&backend.read_model_config_rows().await.unwrap())
                .unwrap();
        assert_eq!(active_configs[0]["name"], "Default");
        assert!(!backend.read_residency().await.unwrap().keep_model_ready);
    }

    #[test]
    fn hosts_inventory_merges_local_and_remote_desktops_filters_revoked_and_mobile_and_strips_secrets() {
        let local_hw = crate::device_state::LocalHardwareInfo {
            ram_bytes: Some(64 * GIB),
            vram_bytes: Some(24 * GIB),
            gpu: Some("NVIDIA GeForce RTX 4090".into()),
            memory_kind: Some("dedicated".into()),
            arch: "x86_64".into(),
            ..Default::default()
        };
        let local_ollama = LocalOllamaHostFacts {
            installed: true,
            reachable: true,
            version: Some("0.40.21".into()),
            models: vec!["qwen3.5:9b".into()],
            system_memory_gb: Some(64),
            available_storage_bytes: Some(500 * GIB),
        };
        let runtime_states = json!([
            {
                "kind": "device_runtime_state",
                "deviceId": "win-desktop",
                "snapshot": {
                    "deviceId": "win-desktop",
                    "updatedAt": "2026-12-07T18:00:00Z",
                    "hardware": {
                        "ramBytes": 64 * GIB,
                        "vramBytes": 24 * GIB,
                        "gpu": "NVIDIA GeForce RTX 4090",
                        "memoryKind": "dedicated",
                        "arch": "x86_64"
                    },
                    "engines": [
                        {"kind": "ollama", "name": "Ollama", "endpoint": "http://127.0.0.1:11434", "models": ["qwen3.5:9b"]}
                    ],
                    "ollama": {
                        "installed": true,
                        "serverReachable": true,
                        "version": "0.40.21",
                        "models": ["qwen3.5:9b"],
                        "systemMemoryGb": 64,
                        "availableStorageBytes": 450 * GIB
                    }
                }
            },
            {
                "kind": "device_runtime_state",
                "deviceId": "mac-studio",
                "snapshot": {
                    "deviceId": "mac-studio",
                    "updatedAt": "2026-12-07T18:05:00Z",
                    "maxVramPercent": 50,
                    "hardware": {
                        "ramBytes": 128 * GIB,
                        "vramBytes": null,
                        "gpu": "Apple M3 Max",
                        "memoryKind": "unified",
                        "arch": "aarch64",
                        "osVersion": "macOS 26.1"
                    },
                    "engines": [
                        {"kind": "ollama", "name": "Ollama", "endpoint": "http://127.0.0.1:11434", "models": ["qwen4:35b-a3b"]}
                    ],
                    "ollama": {
                        "installed": true,
                        "serverReachable": true,
                        "version": "0.40.21",
                        "models": ["qwen4:35b-a3b"],
                        "systemMemoryGb": 128,
                        "availableStorageBytes": 1000 * GIB
                    }
                }
            },
            {
                "kind": "device_runtime_state",
                "deviceId": "revoked-linux",
                "snapshot": {
                    "deviceId": "revoked-linux",
                    "updatedAt": "2026-12-07T17:00:00Z",
                    "hardware": {"ramBytes": 32 * GIB, "vramBytes": null, "gpu": null, "arch": "x86_64"},
                    "engines": [],
                    "ollama": null
                }
            }
        ]);
        let roster = json!([
            {
                "deviceId": "win-desktop",
                "displayName": "WINDOWS-HOST",
                "revoked": false,
                "platform": "windows",
                "signingPublicKey": {"kty": "EC", "x": "secret-key-material"}
            },
            {
                "deviceId": "mac-studio",
                "displayName": "Mac Studio",
                "revoked": false,
                "platform": "darwin",
                "signingPublicKey": {"kty": "EC", "x": "mac-key-material"}
            },
            {
                "deviceId": "revoked-linux",
                "displayName": "Old Linux Box",
                "revoked": true,
                "platform": "linux",
                "signingPublicKey": {"kty": "EC", "x": "revoked-key"}
            },
            {
                "deviceId": "never-synced",
                "displayName": "Mac Studio",
                "revoked": false,
                "platform": "darwin",
                "signingPublicKey": {"kty": "EC", "x": "stale-key"}
            },
            {
                "deviceId": "iphone-16",
                "displayName": "iPhone",
                "revoked": false,
                "platform": "ios",
                "signingPublicKey": {"kty": "EC", "x": "ios-key"}
            },
            {
                "deviceId": "pixel-9",
                "displayName": "Pixel",
                "revoked": false,
                "platform": "android",
                "signingPublicKey": {"kty": "EC", "x": "android-key"}
            }
        ]);

        let hosts = build_hosts_inventory(
            Some("win-desktop"),
            "WINDOWS-HOST",
            "windows",
            &local_hw,
            &local_ollama,
            60,
            &runtime_states,
            &roster,
        );
        assert_eq!(hosts.len(), 2);

        // Local host is first and uses fresh local storage (500 GiB, not stale 450 GiB).
        assert_eq!(hosts[0]["deviceId"], "win-desktop");
        assert_eq!(hosts[0]["displayName"], "WINDOWS-HOST");
        assert_eq!(hosts[0]["platform"], "windows");
        assert_eq!(hosts[0]["arch"], "x86_64");
        assert_eq!(hosts[0]["local"], true);
        assert_eq!(hosts[0]["hardware"]["gpu"], "NVIDIA GeForce RTX 4090");
        assert_eq!(hosts[0]["hardware"]["vramBytes"], 24 * GIB);
        assert_eq!(hosts[0]["hardware"]["ramBytes"], 64 * GIB);
        assert_eq!(hosts[0]["hardware"]["memoryKind"], "dedicated");
        assert_eq!(hosts[0]["hardware"]["arch"], "x86_64");
        assert_eq!(hosts[0]["availableStorageBytes"], 500 * GIB);
        assert_eq!(hosts[0]["vramBudget"], json!({"maxVramPercent": 60, "vramBudgetBytes": 24 * GIB * 60 / 100}));

        // Remote desktop host preserves normalized platform, arch, GPU, unified RAM, and free disk.
        assert_eq!(hosts[1]["deviceId"], "mac-studio");
        assert_eq!(hosts[1]["displayName"], "Mac Studio");
        assert_eq!(hosts[1]["platform"], "macos");
        assert_eq!(hosts[1]["arch"], "aarch64");
        assert_eq!(hosts[1]["local"], false);
        assert_eq!(hosts[1]["hardware"]["gpu"], "Apple M3 Max");
        assert_eq!(hosts[1]["hardware"]["osVersion"], "macOS 26.1");
        assert_eq!(hosts[1]["dataSource"], "synced");
        assert_eq!(hosts[0]["dataSource"], "live");
        assert!(DateTime::parse_from_rfc3339(hosts[0]["updatedAt"].as_str().unwrap()).is_ok());
        // A device with no runtime snapshot has nothing to report and is omitted.
        assert!(hosts.iter().all(|host| host["deviceId"] != "never-synced"));
        assert_eq!(hosts[1]["hardware"]["ramBytes"], 128 * GIB);
        assert_eq!(hosts[1]["hardware"]["memoryKind"], "unified");
        assert_eq!(hosts[1]["availableStorageBytes"], 1000 * GIB);
        // A unified-memory host's cap applies to system memory.
        assert_eq!(hosts[1]["vramBudget"], json!({"maxVramPercent": 50, "vramBudgetBytes": 64 * GIB}));
        assert_eq!(hosts[1]["ollama"]["models"], json!(["qwen4:35b-a3b"]));

        // Zero roster signing keys or secret fields leaked.
        let serialized = serde_json::to_string(&hosts).unwrap();
        assert!(!serialized.contains("signingPublicKey"));
        assert!(!serialized.contains("secret-key-material"));
        assert!(!serialized.contains("revoked-linux"));
        assert!(!serialized.contains("iphone-16"));
        assert!(!serialized.contains("pixel-9"));

        // Empty synced state still returns the local host with fresh hardware and storage.
        let local_only = build_hosts_inventory(
            Some("win-desktop"),
            "WINDOWS-HOST",
            "windows",
            &local_hw,
            &local_ollama,
            75,
            &json!([]),
            &json!([]),
        );
        assert_eq!(local_only.len(), 1);
        assert_eq!(local_only[0]["local"], true);
        assert_eq!(local_only[0]["availableStorageBytes"], 500 * GIB);
        assert_eq!(local_only[0]["hardware"]["arch"], "x86_64");
        assert_eq!(local_only[0]["vramBudget"]["vramBudgetBytes"], 18 * GIB);
    }
}
