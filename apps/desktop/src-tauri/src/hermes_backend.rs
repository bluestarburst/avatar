use crate::native_product_identity::current as product_identity;
use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::env;
use std::fs;
use std::io::{BufRead, BufReader, Read, Seek, Write};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use crate::hidden_process::Command;
use std::process::{Child, ChildStdin, Stdio};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{mpsc, Arc, Mutex, OnceLock};
use std::thread;
use std::time::{Duration as StdDuration, Instant, SystemTime, UNIX_EPOCH};
use tauri::path::BaseDirectory;
use tauri::{Emitter, Manager};
use wait_timeout::ChildExt;

// Every install uses the native release.
const HERMES_AGENT_SPEC: &str = "Hermes runtime";
const HERMES_NATIVE_QUALIFIED_VERSION: &str = "1.0.0";
const HERMES_NATIVE_QUALIFIED_TAG: &str = "v1.0.0";
const HERMES_NATIVE_QUALIFIED_COMMIT: &str = "2e0157dd930767521e3f9ed1a7f61a7b59a0576d";
const HERMES_RELEASE_API: &str =
    "https://api.github.com/repos/NousResearch/hermes-agent/releases/latest";
const HERMES_RELEASE_SOURCE: &str =
    "https://codeload.github.com/NousResearch/hermes-agent/tar.gz/refs/tags";
const HERMES_RELEASE_RECORD: &str = "managed-release.json";
const HERMES_PENDING_RELEASE_RECORD: &str = "pending-release.json";
const HERMES_RELEASE_HEALTH_RECORD: &str = "release-health.json";
const HERMES_PYTHON_VERSION: &str = "3.13";
const HERMES_NATIVE_PYTHON_VERSION: &str = "3.14";
const HERMES_UV_VERSION: &str = "0.14.0";
// Hermes agent refuses to run well below 64K tokens; local models in the
// catalog support >=64K, but Ollama defaults num_ctx to ~4K unless told.
const HERMES_MIN_CONTEXT_LENGTH: u64 = 65_536;
const HERMES_CAPABILITY_PROBE: &str = r#"
from acp_adapter.entry import main as acp_main
from tools.toolsets import resolve_toolset
from tools.skills_sync import sync_skills
from hermes_constants import get_bundled_skills_dir
from plugins.memory import load_memory_provider
from hermes_cli.plugin_catalog import get_catalog_entry
from hermes_cli.backup import run_backup, verify_sqlite_integrity

toolsets = ('hermes-acp', 'computer_use', 'cronjob', 'image_gen', 'tts')
available = set().union(*(set(resolve_toolset(name)) for name in toolsets))
required = {
    'terminal', 'read_file', 'write_file', 'patch', 'search_files',
    'skills_list', 'skill_view', 'browser_exec',
    'computer_use', 'cronjob_manage', 'image_generate', 'text_to_speech',
}
assert callable(acp_main) and callable(sync_skills) and callable(get_bundled_skills_dir) and required <= available
assert callable(load_memory_provider) and get_catalog_entry('holographic') is not None
assert callable(run_backup) and callable(verify_sqlite_integrity)
# Registration alone missed releases/homes with no bundled skill assets.
# This runs only in the disposable preflight home, never the user's profile.
assert sync_skills(quiet=True)['total_bundled'] > 0
"#;
const ASSISTANT_ACP_TOOLSETS: [&str; 5] =
    ["hermes-acp", "computer_use", "cronjob", "image_gen", "tts"];
// Hermes defers computer_use through tool_search by default. Keep that one
// tool directly visible to the small local model while retaining Hermes'
// other curated deferred tools. An explicit user tool_search config wins.
const ASSISTANT_HERMES_DEFERRED_TOOLS: [&str; 16] = [
    "session_search",
    "image_generate",
    "todo_list",
    "process_manage",
    "cronjob_manage",
    "drive_preview",
    "gui_tour",
    "desktop_preview",
    "annotate_preview",
    "show_tip",
    "desktop_project",
    "close_terminal",
    "apply_layout",
    "read_terminal",
    "read_window_below",
    "focus_pane",
];
/// Every private Hermes name Assistant uses, and the source-first check that a
/// release defines them. The capability preflight runs it before activation.
const HERMES_PRIVATE_CONTRACT: &str = include_str!("hermes_private_contract.json");
const HERMES_CONTRACT_CHECK_SOURCE: &str = include_str!("hermes_contract_check.py");
/// The preflight writes the names a release lacks here, in its private home.
const HERMES_CONTRACT_PROBLEMS_FILE: &str = "assistant-contract-problems.txt";
const HERMES_MEMORY_BRIDGE_SOURCE: &str = include_str!("hermes_memory_bridge.py");
const HERMES_RUNTIME_REPAIR_SOURCE: &str = include_str!("hermes_runtime_repair.py");
const HERMES_UPDATE_SNAPSHOT_SOURCE: &str = include_str!("hermes_update_snapshot.py");
const HERMES_SETUP_DOCTOR_SOURCE: &str = include_str!("hermes_setup_doctor.py");
const HERMES_REPORT_RECEIPTS_SOURCE: &str = include_str!("report_receipts.py");
const HERMES_ACP_LIFECYCLE_SOURCE: &str = include_str!("hermes_acp_lifecycle.py");
const HERMES_TEAM_SOURCE: &str = include_str!("hermes_team.py");
const HERMES_MODELS_SOURCE: &str = include_str!("hermes_models.py");
const HERMES_LOCAL_RUNTIME_SOURCE: &str = include_str!("hermes_local_runtime.py");
const HERMES_COMPANION_SOURCE: &str = include_str!("hermes_companion.py");
const HERMES_DELEGATION_SOURCE: &str = include_str!("hermes_delegation.py");
const HERMES_VOICE_METER_MANIFEST: &str = include_str!("../resources/hermes-plugins/assistant-voice-meter/plugin.yaml");
const HERMES_VOICE_METER_SOURCE: &str = include_str!("../resources/hermes-plugins/assistant-voice-meter/__init__.py");
const HERMES_VOICE_SOURCE: &str = include_str!("hermes_voice.py");
const HERMES_VOICE_STT_SOURCE: &str = include_str!("hermes_voice_stt.py");
const HERMES_VOICE_DUPLEX_SOURCE: &str = include_str!("hermes_voice_duplex.py");
const HERMES_NATIVE_CONVERSATION_SOURCE: &str = include_str!("hermes_native_conversation.py");
const HERMES_OLLAMA_RESIDENCY_SOURCE: &str = include_str!("hermes_ollama_residency.py");

fn qualified_install_release() -> ManagedRelease {
    ManagedRelease {
        version: HERMES_NATIVE_QUALIFIED_VERSION.into(),
        tag: HERMES_NATIVE_QUALIFIED_TAG.into(),
        install_id: None,
    }
}
const HERMES_PERSONA_CONTROL_SOURCE: &str = include_str!("hermes_persona_control.py");

fn hermes_acp_entry_source() -> String {
    // Stock ACP owns sessions, approvals and tools. Keep the protocol stdout
    // and the formatter's machine-readable worker receipt identity available.
    let lifecycle = serde_json::to_string(HERMES_ACP_LIFECYCLE_SOURCE).expect("static source");
    let residency = hermes_ollama_residency_install_source();
    format!("from acp_adapter import entry as _native_acp_entry\nimport os, types, sys\n_acp_stdout = sys.stdout\n_assistant_lifecycle = types.ModuleType('hermes_acp_lifecycle')\nsys.modules['hermes_acp_lifecycle'] = _assistant_lifecycle\nexec({lifecycle}, _assistant_lifecycle.__dict__)\nif sys.platform == 'win32':\n    _assistant_lifecycle.bind_windows_acp_stdout(_acp_stdout)\n{residency}\nif os.environ.get('ASSISTANT_HERMES_ROLE') == 'companion':\n    _assistant_lifecycle.install_bot_delivery_metadata()\n_native_acp_entry.main()")
}

fn hermes_ollama_residency_install_source() -> String {
    let source = serde_json::to_string(HERMES_OLLAMA_RESIDENCY_SOURCE).expect("static source");
    format!("if os.environ.get('ASSISTANT_OLLAMA_RESIDENCY'):\n    _residency_source = {source}\n    _residency_plugin = {{}}\n    try:\n        exec(_residency_source, _residency_plugin)\n        _residency_plugin['install'](_residency_source)\n    except Exception as error:\n        print('Ollama residency middleware could not be installed: ' + type(error).__name__, file=sys.stderr)")
}
const HERMES_SKILLS_BOOTSTRAP_SOURCE: &str = include_str!("hermes_skills_bootstrap.py");
const HERMES_AGENT_RESOURCES: &str = include_str!("hermes_agent_resources.json");
const ASSISTANT_PRESENTATION_SKILL: &str = include_str!("assistant_rich_presentation_skill.md");
const ASSISTANT_SCHEDULED_WORK_SKILL: &str =
    include_str!("assistant_hermes_scheduled_work_skill.md");
const ASSISTANT_DISCORD_SETUP_SKILL: &str = include_str!("assistant_discord_setup_skill.md");
const ASSISTANT_SELF_CONFIG_SKILL: &str = include_str!("assistant_self_config_skill.md");
const ASSISTANT_OPENCODE_SKILL: &str = include_str!("assistant_opencode_skill.md");
const ASSISTANT_AVATAR_MOTION_SKILL: &str = include_str!("assistant_avatar_motion_skill.md");
const ASSISTANT_CURIOSITY_SKILL: &str = include_str!("assistant_curiosity_skill.md");
const ASSISTANT_PERSONALITY_SKILL: &str = include_str!("assistant_personality_skill.md");
/// How long a conversation command waits for setup or an update check to
/// release the installation owner before it reports a visible, retryable error.
const NATIVE_CONVERSATION_SETUP_WAIT: StdDuration = StdDuration::from_secs(120);
const HERMES_MEMORY_BRIDGE_MAX_REQUEST_BYTES: usize = 16 * 1024;
const HERMES_MEMORY_BRIDGE_MAX_RESPONSE_BYTES: usize = 2 * 1024 * 1024;
const HERMES_MEMORY_BRIDGE_MAX_ERROR_BYTES: usize = 16 * 1024;
const HERMES_MEMORY_BRIDGE_TIMEOUT: StdDuration = StdDuration::from_secs(30);

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HermesStatus {
    pub installed: bool,
    pub version: Option<String>,
    pub python: String,
    pub status: String,
    pub missing_setup: Vec<String>,
    pub home: String,
    pub message: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HermesUpdateOutcome {
    pub checked: bool,
    pub updated: bool,
    pub deferred: bool,
    pub current_version: Option<String>,
    pub latest_version: Option<String>,
    pub message: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
struct ManagedRelease {
    version: String,
    tag: String,
    #[serde(default)]
    install_id: Option<String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HermesProgressEvent {
    pub step: String,
    pub status: String,
    pub message: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HermesHarnessEvent {
    pub request_id: String,
    pub session_id: String,
    pub kind: String,
    pub text: Option<String>,
    pub payload: Value,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HermesComputerUseCapture {
    pub capture_id: String,
    pub mime_type: &'static str,
    pub base64: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result_image: Option<crate::tool_result_images::ResultImage>,
}

pub fn read_computer_use_capture(
    app: &tauri::AppHandle,
    capture_id: &str,
) -> Result<HermesComputerUseCapture, String> {
    let mut capture = read_computer_use_capture_from_home(&hermes_paths(app).hermes_home, capture_id)?;
    let bytes = base64::engine::general_purpose::STANDARD.decode(&capture.base64)
        .map_err(|_| "Hermes capture is unavailable.")?;
    let directory = app.path().app_local_data_dir()
        .map_err(|_| "Tool result storage is unavailable.")?
        .join("tool-result-images");
    capture.result_image = Some(crate::tool_result_images::save(&directory, &bytes)?);
    Ok(capture)
}

fn read_computer_use_capture_from_home(
    hermes_home: &Path,
    capture_id: &str,
) -> Result<HermesComputerUseCapture, String> {
    let (stem, extension) = capture_id
        .strip_prefix("computer_use_")
        .and_then(|rest| rest.rsplit_once('.'))
        .ok_or("Invalid Hermes capture ID.")?;
    if stem.len() != 32 || !stem.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err("Invalid Hermes capture ID.".into());
    }
    let (mime_type, magic): (&str, &[u8]) = match extension {
        "png" => ("image/png", b"\x89PNG\r\n\x1a\n"),
        "jpg" | "jpeg" => ("image/jpeg", b"\xff\xd8\xff"),
        _ => return Err("Invalid Hermes capture ID.".into()),
    };
    let cache = hermes_home.join("cache").join("images");
    let allowed = fs::canonicalize(&cache).map_err(|_| "Hermes capture is unavailable.")?;
    let file =
        fs::canonicalize(cache.join(capture_id)).map_err(|_| "Hermes capture is unavailable.")?;
    if file.parent() != Some(allowed.as_path()) {
        return Err("Hermes capture is unavailable.".into());
    }
    let metadata = fs::metadata(&file).map_err(|_| "Hermes capture is unavailable.")?;
    if !metadata.is_file() || metadata.len() > 8 * 1024 * 1024 {
        return Err("Hermes capture is unavailable.".into());
    }
    let bytes = fs::read(&file).map_err(|_| "Hermes capture is unavailable.")?;
    if !bytes.starts_with(magic) || bytes.len() > 8 * 1024 * 1024 {
        return Err("Hermes capture is unavailable.".into());
    }
    Ok(HermesComputerUseCapture {
        capture_id: capture_id.to_string(),
        mime_type,
        base64: base64::engine::general_purpose::STANDARD.encode(bytes),
        result_image: None,
    })
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HermesPermissionDecision {
    pub option_id: Option<String>,
    pub outcome: String,
}

#[derive(Default)]
struct PermissionMailbox {
    pending: HashMap<(String, i64), PendingPermission>,
}

struct PendingPermission {
    options: HashMap<String, String>,
    decision: Option<HermesPermissionDecision>,
}

impl PermissionMailbox {
    fn register(&mut self, prompt_id: &str, rpc_id: i64, message: &Value) -> Result<(), String> {
        let key = (prompt_id.to_string(), rpc_id);
        if self.pending.contains_key(&key) {
            return Err("Hermes permission RPC id is already pending for this prompt.".into());
        }
        let options = message.pointer("/params/options").and_then(Value::as_array)
            .into_iter().flatten().filter_map(|option| {
                Some((option.get("optionId")?.as_str()?.to_string(),
                    option.get("kind").and_then(Value::as_str).unwrap_or("").to_string()))
            }).collect();
        self.pending.insert(key, PendingPermission { options, decision: None });
        Ok(())
    }

    fn decide(&mut self, prompt_id: &str, rpc_id: i64, mut decision: HermesPermissionDecision) -> Result<(), String> {
        let pending = self.pending.get_mut(&(prompt_id.to_string(), rpc_id))
            .ok_or_else(|| "Hermes permission is not pending for this prompt.".to_string())?;
        if pending.decision.is_some() {
            return Err("Hermes permission already has a decision.".into());
        }
        // Translate the product's one-use choice to the ID actually offered by
        // ACP. Never infer a grant from an option name or ambiguous kinds.
        if decision.outcome == "selected" {
            if let Some(choice) = decision.option_id.as_deref().filter(|id| !pending.options.contains_key(*id)) {
                let kind = match choice { "allow_once" => "allow_once", "deny_once" => "reject_once", _ => "" };
                if !kind.is_empty() {
                    let mut offered = pending.options.iter().filter(|(_, value)| value.as_str() == kind);
                    if let Some((id, _)) = offered.next() {
                        if offered.next().is_none() { decision.option_id = Some(id.clone()); }
                    }
                }
            }
        }
        match decision.outcome.as_str() {
            "cancelled" if decision.option_id.is_none() => {},
            "selected" if decision.option_id.as_ref().is_some_and(|id| pending.options.contains_key(id)) => {},
            _ => return Err("Hermes permission decision does not match an offered option.".into()),
        }
        pending.decision = Some(decision);
        Ok(())
    }

    fn take(&mut self, prompt_id: &str, rpc_id: i64) -> Option<HermesPermissionDecision> {
        let key = (prompt_id.to_string(), rpc_id);
        let decision = self.pending.get_mut(&key)?.decision.take()?;
        self.pending.remove(&key);
        Some(decision)
    }

    fn finish(&mut self, prompt_id: &str) {
        self.pending.retain(|(id, _), _| id != prompt_id);
    }
}

#[derive(Clone, Debug)]
struct HermesPaths {
    uv_path: PathBuf,
    rg_path: PathBuf,
    fabric_path: PathBuf,
    fabric_secret_dir: PathBuf,
    fabric_database: PathBuf,
    app_bin_dir: PathBuf,
    python_install_dir: PathBuf,
    tool_dir: PathBuf,
    tool_bin_dir: PathBuf,
    cache_dir: PathBuf,
    hermes_home: PathBuf,
    hermes_path: PathBuf,
    hermes_acp_path: PathBuf,
    bundled_rg_candidates: Vec<PathBuf>,
}

/// Resolve the currently selected release for client-local Hermes TTS calls.
pub(crate) fn speech_runtime(app: &tauri::AppHandle) -> Result<(PathBuf, PathBuf, PathBuf), String> {
    let paths = select_managed_runtime_paths(hermes_paths(app))?;
    let source = hermes_source_root(&paths)?;
    Ok((hermes_python_path(&paths), source, paths.hermes_home))
}

pub(crate) fn speech_installer_tools(app: &tauri::AppHandle) -> Result<(PathBuf, PathBuf), String> {
    let paths = select_managed_runtime_paths(hermes_paths(app))?;
    let python = hermes_python_path(&paths);
    if !python.is_file() || !paths.uv_path.is_file() {
        return Err("Prepare Assistant before installing a voice.".into());
    }
    Ok((python, paths.uv_path))
}

pub fn status(app: &tauri::AppHandle) -> HermesStatus {
    if e2e_enabled() {
        return e2e_status(app);
    }
    status_from_paths(&hermes_paths(app))
}

pub async fn install(
    app: tauri::AppHandle,
    selected_model: Option<String>,
) -> Result<HermesStatus, String> {
    if !product_identity().permits_runtime_installation() {
        return Err("Hermes installation is disabled by this product's existing-runtime-only policy".into());
    }
    if e2e_enabled() {
        emit_progress(
            &app,
            "uv-resolve",
            "success",
            &format!("Using deterministic e2e uv {HERMES_UV_VERSION}."),
        );
        emit_progress(
            &app,
            "python-install",
            "success",
            &format!("Managed CPython {HERMES_PYTHON_VERSION} ready."),
        );
        emit_progress(
            &app,
            "hermes-install",
            "success",
            &format!("{HERMES_AGENT_SPEC} ready."),
        );
        if let Ok(mut state) = e2e_hermes_state().lock() {
            state.installed = true;
        }
        emit_progress(&app, "ready", "success", "Hermes ACP runtime is ready.");
        return Ok(e2e_status(&app));
    }

    let selection = crate::runtime_installations::read(&app, crate::runtime_installations::Runtime::Hermes)?;
    let paths = hermes_paths(&app);
    create_scoped_dirs(&paths)?;
    if installation_is_external(&paths)? {
        let existing = paths.clone();
        tauri::async_runtime::spawn_blocking(move || {
            let _startup = runtime_startup_slot().lock().map_err(|e| e.to_string())?;
            prepare_external_runtime(&existing)
        }).await
            .map_err(|_| "Existing Hermes preparation stopped; its installation was preserved.")??;
    }
    let installed_status = status_from_paths(&paths);
    // Setup must migrate an older app-managed runtime to this adapter's
    // qualified release even when upstream has a newer, unqualified release.
    // Explicit external installations keep their independent update ownership.
    let needs_native_upgrade = std::env::var("ASSISTANT_HERMES_NATIVE_CONVERSATION_VERSION").as_deref() == Ok("1")
        && !installation_is_external(&paths)?
        && read_managed_release(&paths).is_some_and(|release|
            compare_semver(&release.version, HERMES_NATIVE_QUALIFIED_VERSION).is_some_and(|order| order.is_lt()));
    if installed_status.status == "ready" && !needs_native_upgrade {
        // Status/setup must not replace an existing user's provider or model binding.
        if paths.tool_bin_dir.starts_with(&paths.tool_dir) || read_managed_release(&paths).is_some() { write_provider_config(&paths, None)?; }
        remember_installation(&app, &paths)?;
        return Ok(installed_status);
    }
    if matches!(selection, Some(crate::runtime_installations::Selection::Existing { .. })) {
        eprintln!("[hermes] selected installation rejected: version {:?}, missing {:?}",
            installed_status.version, installed_status.missing_setup);
        return Err("Your selected Hermes installation is unavailable or incompatible. Restore it or choose another installation in Settings. Its settings and histories have been kept.".into());
    }
    if !paths.uv_path.exists() {
        return Err("This build is missing its bundled setup component. Reinstall Avatar from the official download.".into());
    }
    write_provider_config(&paths, if paths.hermes_home.join("config.yaml").exists() { None } else { selected_model.as_deref() })?;
    let release = qualified_install_release();
    let archive = download_release_archive(&app, &release).await?;
    let install_app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let outcome = apply_managed_release(&install_app, &release, &archive);
        if outcome.is_ok() { let _ = fs::remove_file(&archive); }
        outcome
    }).await.map_err(|_| "Hermes setup stopped unexpectedly. Retry to resume.".to_string())??;
    let ready = status(&app);
    if ready.status != "ready" { return Err(ready.message); }
    remember_installation(&app, &hermes_paths(&app))?;
    Ok(ready)
}

fn status_from_paths(paths: &HermesPaths) -> HermesStatus {
    let mut missing_setup = Vec::new();
    let missing_installer = !paths.uv_path.is_file() && !installation_is_external(paths).unwrap_or(false);
    if !paths.hermes_path.exists() {
        missing_setup.push("hermes".to_string());
    }
    if !paths.hermes_acp_path.exists() {
        missing_setup.push("hermes-acp".to_string());
    }

    if !paths.hermes_path.exists() {
        if missing_installer { missing_setup.push(format!("uv {HERMES_UV_VERSION}")); }
        return HermesStatus {
            installed: false,
            version: None,
            python: HERMES_PYTHON_VERSION.to_string(),
            status: "missing".to_string(),
            missing_setup,
            home: paths.hermes_home.display().to_string(),
            message: "Assistant-managed Hermes is not installed.".to_string(),
        };
    }

    let version = cached_hermes_version(&paths.hermes_path, || probe_hermes_version(paths));
    if !version.as_deref().is_some_and(|value| {
        compare_semver(value, HERMES_NATIVE_QUALIFIED_VERSION).is_some_and(|order| !order.is_lt())
    }) {
        missing_setup.push(format!("hermes-agent {HERMES_NATIVE_QUALIFIED_VERSION} or newer"));
    }
    let activation_verified = release_activation_is_verified(paths).unwrap_or(false);
    let ready = missing_setup.is_empty() && activation_verified;
    // uv installs releases. An already verified Hermes runtime runs without it.
    if missing_installer { missing_setup.push(format!("uv {HERMES_UV_VERSION}")); }
    HermesStatus {
        installed: true,
        version,
        python: HERMES_PYTHON_VERSION.to_string(),
        status: if ready { "ready" } else { "available" }.to_string(),
        missing_setup,
        home: paths.hermes_home.display().to_string(),
        message: if ready && missing_installer {
            "Hermes is ready. Reinstall Assistant to restore the Hermes installer for future updates.".to_string()
        } else if ready {
            "Assistant-managed Hermes is ready.".to_string()
        } else if !activation_verified {
            "Hermes update health verification is incomplete. Retry setup; recovery state was preserved.".to_string()
        } else {
            "Assistant-managed Hermes install is incomplete.".to_string()
        },
    }
}

/// Every Hermes start waits up to 10 s for its data folder's dependency lock
/// while another of its processes holds it, then carries on. A deadline that
/// does not clear that wait reads a busy installation as an incompatible one.
const HERMES_STARTUP_PROBE_TIMEOUT: StdDuration = StdDuration::from_secs(30);
/// `hermes sessions discard` starts a Hermes process and asks its gateway.
const HERMES_DISCARD_TIMEOUT: StdDuration = StdDuration::from_secs(60);

/// A failed probe reads as an unusable installation, so keep why it failed:
/// the elapsed time separates a timeout from an exit, and Hermes' stderr is saved.
fn probe_hermes_version(paths: &HermesPaths) -> Option<String> {
    let started = Instant::now();
    let diagnostics = paths.hermes_home.join("runtime/version-probe.log");
    let outcome = probe_output_with_diagnostics(&paths.hermes_path, &["--version"], HERMES_STARTUP_PROBE_TIMEOUT,
        &scoped_env(paths), Some(&diagnostics));
    let version = outcome.as_ref().filter(|(successful, _)| *successful).and_then(|(_, output)| parse_version(output));
    if version.is_none() {
        eprintln!("[hermes] version probe failed after {} ms ({}); see {}", started.elapsed().as_millis(),
            if outcome.is_none() { "no answer" } else { "unsuccessful" }, diagnostics.display());
    }
    version
}

/// Identity of an executable file. A replaced, rewritten or reinstalled file
/// changes at least one field, so a cached probe is never reused for it.
#[derive(Clone, Debug, PartialEq, Eq)]
struct ExecutableIdentity {
    len: u64,
    modified: Option<SystemTime>,
    created: Option<SystemTime>,
    #[cfg(unix)]
    inode: (u64, u64),
}

fn executable_identity(path: &Path) -> Option<ExecutableIdentity> {
    let metadata = fs::metadata(path).ok().filter(|metadata| metadata.is_file())?;
    Some(ExecutableIdentity {
        len: metadata.len(),
        modified: metadata.modified().ok(),
        created: metadata.created().ok(),
        #[cfg(unix)]
        inode: { use std::os::unix::fs::MetadataExt; (metadata.dev(), metadata.ino()) },
    })
}

fn hermes_version_cache() -> &'static Mutex<HashMap<PathBuf, (ExecutableIdentity, String)>> {
    static CACHE: OnceLock<Mutex<HashMap<PathBuf, (ExecutableIdentity, String)>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// `hermes --version` starts a Python interpreter (about 0.6 s on Windows) and
/// every harness start checks it. Reuse a successful probe only while the
/// executable keeps the identity it had when probed; any change probes again.
/// Failed probes are never cached.
fn cached_hermes_version(executable: &Path, probe: impl FnOnce() -> Option<String>) -> Option<String> {
    let before = executable_identity(executable)?;
    let cached = hermes_version_cache().lock().ok()
        .and_then(|cache| cache.get(executable).filter(|(identity, _)| *identity == before).map(|(_, version)| version.clone()));
    if cached.is_some() {
        return cached;
    }
    let version = probe()?;
    // A file replaced while it was probed may not be the one that answered.
    if executable_identity(executable).as_ref() == Some(&before) {
        if let Ok(mut cache) = hermes_version_cache().lock() {
            cache.insert(executable.to_path_buf(), (before, version.clone()));
        }
    }
    Some(version)
}

pub(crate) fn parse_semver(version: &str) -> Option<[u32; 3]> {
    let components = version.split('.').collect::<Vec<_>>();
    if components.len() != 3 {
        return None;
    }
    let mut parsed = [0; 3];
    for (index, component) in components.into_iter().enumerate() {
        if component.is_empty() || !component.bytes().all(|byte| byte.is_ascii_digit()) {
            return None;
        }
        parsed[index] = component.parse().ok()?;
    }
    Some(parsed)
}

fn compare_semver(left: &str, right: &str) -> Option<std::cmp::Ordering> {
    Some(parse_semver(left)?.cmp(&parse_semver(right)?))
}

fn parse_stable_release(value: &Value) -> Result<ManagedRelease, String> {
    if value.get("draft").and_then(Value::as_bool) != Some(false)
        || value.get("prerelease").and_then(Value::as_bool) != Some(false)
    {
        return Err("The Hermes release response is not a stable release.".into());
    }
    let tag = value
        .get("tag_name")
        .and_then(Value::as_str)
        .ok_or("The Hermes release has no tag.")?;
    if !tag.starts_with('v') || tag.len() > 32 || parse_semver(&tag[1..]).is_none() {
        return Err("The Hermes release tag is invalid.".into());
    }
    let name = value
        .get("name")
        .and_then(Value::as_str)
        .ok_or("The Hermes release has no version name.")?;
    let version = name
        .split(|character: char| !(character.is_ascii_alphanumeric() || character == '.'))
        .filter_map(|part| part.strip_prefix('v'))
        .find(|part| parse_semver(part).is_some())
        .ok_or("The Hermes release version is invalid.")?;
    Ok(ManagedRelease {
        version: version.to_string(),
        tag: tag.to_string(),
        install_id: None,
    })
}

async fn latest_stable_release() -> Result<ManagedRelease, String> {
    let response = reqwest::Client::builder()
        .timeout(StdDuration::from_secs(10))
        .build()
        .map_err(|_| "Hermes update check could not start.".to_string())?
        .get(HERMES_RELEASE_API)
        .header(
            reqwest::header::USER_AGENT,
            "OpenRTC-Avatar-Hermes-Updater",
        )
        .send()
        .await
        .map_err(|_| "Hermes update check could not reach GitHub.".to_string())?;
    if !response.status().is_success() {
        return Err(format!(
            "Hermes update check returned HTTP {}.",
            response.status()
        ));
    }
    let value: Value = response
        .json()
        .await
        .map_err(|_| "Hermes update check returned invalid JSON.".to_string())?;
    parse_stable_release(&value)
}

fn disabled_automatic_update(identity: &crate::NativeProductIdentity) -> Option<HermesUpdateOutcome> {
    if identity.permits_runtime_installation() { return None; }
    Some(HermesUpdateOutcome {
        checked: false,
        updated: false,
        deferred: false,
        current_version: None,
        latest_version: None,
        message: "Hermes downloads and automatic updates are disabled by this product's existing-runtime-only policy.".into(),
    })
}

pub async fn auto_update(app: tauri::AppHandle) -> Result<HermesUpdateOutcome, String> {
    // Before pending activation, release discovery, gateway refresh, or E2E shortcuts.
    if let Some(outcome) = disabled_automatic_update(product_identity()) { return Ok(outcome); }
    if e2e_enabled() {
        return Ok(HermesUpdateOutcome {
            checked: true,
            updated: false,
            deferred: false,
            current_version: Some(HERMES_NATIVE_QUALIFIED_VERSION.into()),
            latest_version: Some(HERMES_NATIVE_QUALIFIED_VERSION.into()),
            message: "Deterministic Hermes runtime is ready.".into(),
        });
    }
    let outcome = auto_update_release(app.clone()).await;
    // Never install or refresh a macOS launchd gateway service for an Avatar-managed
    // Hermes home; remove any Avatar-owned gateway launchd service instead so the
    // gateway stays tied to the app's lifetime.
    let gateway_app = app.clone();
    let gateway_cleanup = tauri::async_runtime::spawn_blocking(move || {
        remove_installed_gateway_service(&hermes_paths(&gateway_app))
    })
    .await
    .map_err(|_| "Hermes gateway service check stopped unexpectedly.".to_string())?;
    match (outcome, gateway_cleanup) {
        (Ok(outcome), Ok(())) => Ok(outcome),
        (Err(error), _) => Err(error),
        (Ok(_), Err(error)) => Err(error),
    }
}

async fn auto_update_release(app: tauri::AppHandle) -> Result<HermesUpdateOutcome, String> {
    // A release prepared while Hermes was running can be activated at the
    // next startup even if GitHub is temporarily unreachable.
    let activation_app = app.clone();
    let activated = tauri::async_runtime::spawn_blocking(move || {
        activate_pending_release(&hermes_paths(&activation_app))
    })
    .await
    .map_err(|_| "Hermes pending update stopped unexpectedly.".to_string())??;
    let existing = hermes_paths(&app);
    if installation_is_external(&existing)? {
        return Ok(HermesUpdateOutcome { checked: false, updated: false, deferred: false,
            current_version: status_from_paths(&existing).version, latest_version: None,
            message: "Your existing Hermes installation is externally managed. Avatar will not update or replace it.".into() });
    }
    let release = match latest_stable_release().await {
        Ok(release) => release,
        Err(_) if activated.is_some() => {
            let version = activated.as_ref().map(|release| release.version.clone());
            return Ok(HermesUpdateOutcome {
                checked: false,
                updated: true,
                deferred: false,
                current_version: version.clone(),
                latest_version: version.clone(),
                message: format!(
                    "Hermes {} is ready; the next update check will verify the latest release.",
                    version.unwrap_or_default()
                ),
            });
        }
        Err(error) => return Err(error),
    };
    let paths = hermes_paths(&app);
    let before = status_from_paths(&paths);
    let qualified = qualified_install_release();
    if release.version != qualified.version || release.tag != qualified.tag {
        return Ok(HermesUpdateOutcome { checked: true, updated: false, deferred: true,
            current_version: before.version, latest_version: Some(release.version),
            message: "The latest stable Hermes release still needs Assistant compatibility verification. Your current runtime stays active.".into() });
    }
    let current_release = read_managed_release(&paths);
    if release_is_current(&before, current_release.as_ref(), &release) {
        return Ok(HermesUpdateOutcome {
            checked: true,
            updated: activated.is_some(),
            deferred: false,
            current_version: before.version,
            latest_version: Some(release.version),
            message: "Assistant-managed Hermes is up to date.".into(),
        });
    }
    let pending_app = app.clone();
    let pending_release = release.clone();
    let already_prepared = tauri::async_runtime::spawn_blocking(move || {
        read_pending_release(&hermes_paths(&pending_app)).is_some_and(|pending| {
            pending.tag == pending_release.tag && pending.version == pending_release.version
        })
    })
    .await
    .map_err(|_| "Hermes pending update check stopped unexpectedly.".to_string())?;
    if already_prepared {
        let activation_app = app.clone();
        let now_active = tauri::async_runtime::spawn_blocking(move || {
            activate_pending_release(&hermes_paths(&activation_app))
        })
        .await
        .map_err(|_| "Hermes pending update stopped unexpectedly.".to_string())??;
        if now_active.is_some() {
            return Ok(updated_release_outcome(&release));
        }
        return Ok(deferred_release_outcome(&before, &release));
    }
    let archive = download_release_archive(&app, &release).await?;
    tauri::async_runtime::spawn_blocking(move || {
        let result = apply_managed_release(&app, &release, &archive);
        let _ = fs::remove_file(&archive);
        result
    })
    .await
    .map_err(|_| "Hermes updater stopped unexpectedly.".to_string())?
}

#[cfg(target_os = "macos")]
fn remove_installed_gateway_service(paths: &HermesPaths) -> Result<(), String> {
    if !paths.hermes_path.exists() {
        return Ok(());
    }
    // An external installation retains ownership of its own gateway service.
    if installation_is_external(paths)? {
        return Ok(());
    }
    let status = hermes_gateway_status(paths)?;
    if !crate::hermes_host_process::gateway_status_plist_belongs_to_home(&status, &paths.hermes_home) {
        return Ok(());
    }
    let log_path = paths.cache_dir.join("gateway-service-uninstall.log");
    let log = fs::File::create(&log_path)
        .map_err(|error| format!("Prepare Hermes gateway service uninstall: {error}"))?;
    let stdout = log.try_clone().map_err(|error| error.to_string())?;
    let mut child = crate::hidden_process::command(&paths.hermes_path)
        .args(["gateway", "uninstall"])
        .envs(scoped_env(paths))
        .stdin(Stdio::null())
        .stdout(Stdio::from(stdout))
        .stderr(Stdio::from(log))
        .spawn()
        .map_err(|error| format!("Start Hermes gateway service uninstall: {error}"))?;
    let result = child
        .wait_timeout(StdDuration::from_secs(60))
        .map_err(|error| format!("Wait for Hermes gateway service uninstall: {error}"))?;
    let exit = match result {
        Some(exit) => exit,
        None => {
            terminate_child(&mut child);
            return Err("Hermes gateway service uninstall timed out.".into());
        }
    };
    let detail = fs::read_to_string(&log_path).unwrap_or_default();
    let _ = fs::remove_file(&log_path);
    if !exit.success() {
        return Err(format!(
            "Hermes gateway service uninstall failed: {}",
            detail.chars().take(1_024).collect::<String>()
        ));
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn hermes_gateway_status(paths: &HermesPaths) -> Result<String, String> {
    probe_stdout_with_env(&paths.hermes_path, &["gateway", "status"],
        StdDuration::from_secs(10), &scoped_env(paths))
        .ok_or_else(|| "Hermes gateway service status failed or timed out.".into())
}

#[cfg(not(target_os = "macos"))]
fn remove_installed_gateway_service(_paths: &HermesPaths) -> Result<(), String> {
    Ok(())
}

fn release_is_current(
    status: &HermesStatus,
    managed: Option<&ManagedRelease>,
    release: &ManagedRelease,
) -> bool {
    if status.status != "ready" {
        return false;
    }
    match status
        .version
        .as_deref()
        .and_then(|version| compare_semver(version, &release.version))
    {
        Some(std::cmp::Ordering::Greater) => true,
        Some(std::cmp::Ordering::Equal) => managed
            .filter(|current| current.install_id.is_some())
            .map_or(true, |current| {
                compare_semver(&current.tag[1..], &release.tag[1..])
                    .is_some_and(|order| !order.is_lt())
            }),
        _ => false,
    }
}

async fn download_release_archive(
    app: &tauri::AppHandle,
    release: &ManagedRelease,
) -> Result<PathBuf, String> {
    download_release_archive_at(&hermes_paths(app).cache_dir, release, &|step, status, message| {
        emit_progress(app, step, status, message);
    }, &|completed, total| {
        let _ = app.emit("assistant://component-download", json!({"component":"Hermes","total":total,"completed":completed}));
    }).await
}

async fn download_release_archive_at(
    cache_dir: &Path,
    release: &ManagedRelease,
    progress: &(dyn Fn(&str, &str, &str) + Sync),
    bytes_progress: &(dyn Fn(u64, Option<u64>) + Sync),
) -> Result<PathBuf, String> {
    fs::create_dir_all(cache_dir).map_err(|error| error.to_string())?;
    progress(
        "hermes-download",
        "info",
        "Downloading the Hermes release.",
    );
    let url = format!("{HERMES_RELEASE_SOURCE}/{}", release.tag);
    let client = reqwest::Client::builder()
        .connect_timeout(StdDuration::from_secs(15))
        .timeout(StdDuration::from_secs(1800))
        .user_agent("OpenRTC-Avatar-Hermes-Updater")
        .build()
        .map_err(|error| error.to_string())?;
    // Stable per-release identity permits retry after download/install failure.
    // Keep the source URL out of the filename and preserve other release caches.
    let archive = cache_dir
        .join(format!("hermes-release-{:x}.tar.gz.part", Sha256::digest(url.as_bytes())));
    crate::runtime_download::fetch(&client, &archive, &url, None, 160_000_000, bytes_progress).await?;
    progress(
        "hermes-download",
        "success",
        "Hermes release downloaded.",
    );
    Ok(archive)
}

fn apply_managed_release(
    app: &tauri::AppHandle,
    release: &ManagedRelease,
    archive: &Path,
) -> Result<HermesUpdateOutcome, String> {
    apply_managed_release_at(&hermes_paths(app), release, archive, &|step, status, message| {
        emit_progress(app, step, status, message);
    })
}

fn apply_managed_release_at(
    paths: &HermesPaths,
    release: &ManagedRelease,
    archive: &Path,
    progress: &(dyn Fn(&str, &str, &str) + Sync),
) -> Result<HermesUpdateOutcome, String> {
    let _update = update_slot().lock().map_err(|error| error.to_string())?;
    let before = {
        let _startup = runtime_startup_slot().lock().map_err(|error| error.to_string())?;
        let before = status_from_paths(paths);
        let current_release = read_managed_release(&paths);
        if release_is_current(&before, current_release.as_ref(), release) {
            return Ok(HermesUpdateOutcome {
                checked: true,
                updated: false,
                deferred: false,
                current_version: before.version.clone(),
                latest_version: Some(release.version.clone()),
                message: "Assistant-managed Hermes is up to date.".into(),
            });
        }
        if let Some(pending) = read_pending_release(&paths) {
            if pending.tag == release.tag && pending.version == release.version {
                if !activate_verified_release(paths, &pending)? {
                    return Ok(deferred_release_outcome(&before, release));
                }
                let _ = fs::remove_file(paths.hermes_home.join(HERMES_PENDING_RELEASE_RECORD));
                return Ok(updated_release_outcome(release));
            }
        }
        before
    };
    // Install into a separate release directory while the current Hermes
    // process continues. Only the short manifest switch requires it to be idle.
    create_scoped_dirs(&paths)?;
    if !paths.uv_path.exists() {
        return Err("The bundled uv executable is unavailable for Hermes update.".into());
    }
    let mut installed = release.clone();
    installed.install_id = Some(uuid::Uuid::new_v4().to_string());
    let source = managed_release_source(&paths.hermes_home, &installed)
        .ok_or_else(|| "Hermes release location is invalid.".to_string())?;
    let release_root = source
        .parent()
        .ok_or("Hermes release location is invalid.")?;
    fs::create_dir_all(release_root).map_err(|error| error.to_string())?;
    let input = fs::File::open(archive).map_err(|error| error.to_string())?;
    let mut tarball = tar::Archive::new(flate2::read::GzDecoder::new(input));
    if let Err(error) = tarball.unpack(release_root) {
        drop(tarball);
        let _ = fs::remove_dir_all(release_root);
        return Err(format!("Hermes release could not be extracted: {error}"));
    }
    drop(tarball);
    if !source.join("pyproject.toml").exists() || !source.join("uv.lock").exists() {
        let _ = fs::remove_dir_all(release_root);
        return Err("Hermes release archive is incomplete.".into());
    }
    let venv = source.join("venv");
    // uv supplies the isolated bootstrap environment. For the native release,
    // Hermes PM then owns the runtime generation, tools and enabled extras.
    // Keep the previous release's installation contract for rollback.
    let native = release.version == HERMES_NATIVE_QUALIFIED_VERSION
        && release.tag == HERMES_NATIVE_QUALIFIED_TAG;
    let bootstrap_args = if native {
        vec!["sync", "--locked", "--python", HERMES_NATIVE_PYTHON_VERSION,
            "--extra", "acp", "--extra", "web"]
    } else {
        vec!["sync", "--locked", "--python", HERMES_PYTHON_VERSION,
            "--extra", "all", "--extra", "computer-use"]
    };
    let result = run_uv_step_with_progress(
        progress,
        paths,
        "hermes-update",
        &bootstrap_args,
        Some(&source),
        &[("UV_PROJECT_ENVIRONMENT", venv.display().to_string())],
    );
    if let Err(error) = result {
        let _ = fs::remove_dir_all(release_root);
        return Err(error);
    }
    if let Err(error) = ensure_safe_hermes_sqlite(progress, paths, &source, &venv, native) {
        let _ = fs::remove_dir_all(release_root);
        return Err(error);
    }
    let executable = venv.join(bin_directory()).join(executable_name("hermes"));
    let acp = venv
        .join(bin_directory())
        .join(executable_name("hermes-acp"));
    let actual_version =
        command_stdout(&executable, &["--version"]).and_then(|output| parse_version(&output));
    if actual_version.as_deref() != Some(release.version.as_str()) || !acp.exists() {
        let _ = fs::remove_dir_all(release_root);
        return Err("The updated Hermes runtime did not pass version and ACP checks.".into());
    }
    if let Err(error) = verify_managed_release_capabilities(&venv) {
        let _ = fs::remove_dir_all(release_root);
        return Err(error);
    }
    let _startup = runtime_startup_slot().lock().map_err(|error| error.to_string())?;
    // Another caller may have activated a newer prepared runtime during the
    // install. Recheck under the switch/startup gate before writing a candidate.
    let current = status_from_paths(paths);
    if release_is_current(&current, read_managed_release(paths).as_ref(), release) {
        return Ok(HermesUpdateOutcome {
            checked: true, updated: false, deferred: false,
            current_version: current.version, latest_version: Some(release.version.clone()),
            message: "Assistant-managed Hermes is up to date.".into(),
        });
    }
    // Persist preparation before touching the current process. A cleanup or
    // manifest-write error must leave the verified candidate available later.
    write_release_record(&paths, HERMES_PENDING_RELEASE_RECORD, &installed)?;
    if !activate_verified_release(paths, &installed)? {
        return Ok(deferred_release_outcome(&before, release));
    }
    let _ = fs::remove_file(paths.hermes_home.join(HERMES_PENDING_RELEASE_RECORD));
    Ok(updated_release_outcome(release))
}

fn hermes_contract_source() -> Result<String, String> {
    let check = serde_json::to_string(HERMES_CONTRACT_CHECK_SOURCE)
        .map_err(|_| "Prepare the Hermes contract check.")?;
    let contract = serde_json::to_string(HERMES_PRIVATE_CONTRACT)
        .map_err(|_| "Prepare the Hermes contract check.")?;
    Ok(format!(
        "import json as _json\n_contract_check = {{'__name__': 'hermes_contract_check'}}\nexec({check}, _contract_check)\ntry:\n    _contract_check['report'](_json.loads({contract}), _contract_check['hermes_root'](), {version:?})\nexcept SystemExit as _error:\n    open({problems:?}, 'w', encoding='utf-8').write(str(_error))\n    raise\n",
        version = HERMES_NATIVE_QUALIFIED_VERSION,
        problems = HERMES_CONTRACT_PROBLEMS_FILE,
    ))
}

fn hermes_capability_source() -> Result<String, String> {
    let mut probe = format!("import hermes_bootstrap\n{}{HERMES_CAPABILITY_PROBE}", hermes_contract_source()?);
    if std::env::var("ASSISTANT_HERMES_NATIVE_CONVERSATION_VERSION").as_deref() == Ok("1") {
        let adapter = serde_json::to_string(HERMES_NATIVE_CONVERSATION_SOURCE)
            .map_err(|_| "Prepare Hermes native compatibility probe.")?;
        probe.push_str(&format!("\nexec({adapter})\nassert qualified_conversation()\n"));
        if std::env::var("ASSISTANT_HERMES_NATIVE_GOALS_VERSION").as_deref() == Ok("1") {
            probe.push_str("assert qualified_goals()\n");
        }
    }
    Ok(probe)
}

fn verify_managed_release_capabilities(venv: &Path) -> Result<(), String> {
    let home = tempfile::tempdir()
        .map_err(|error| format!("Create isolated Hermes preflight home: {error}"))?;
    let python = venv.join(bin_directory()).join(executable_name("python"));
    // The probe embeds the native conversation adapter (well over Windows'
    // 32K CreateProcess limit), so it is loaded from a file in the private home.
    let probe = python_inline_source(home.path(), &hermes_capability_source()?)?;
    // Keep what Hermes printed: without it a failed import has no cause to show.
    let stderr_path = home.path().join("capability-preflight.stderr");
    let stderr_file = fs::File::create(&stderr_path)
        .map_err(|error| format!("Create Hermes capability preflight log: {error}"))?;
    let mut child = crate::hidden_process::command(&python)
        .args(["-I", "-c", &probe])
        .env("HERMES_HOME", home.path())
        .env_remove("HERMES_BUNDLED_SKILLS")
        .env_remove("HERMES_OPTIONAL_SKILLS")
        .current_dir(home.path())
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::from(stderr_file))
        .spawn()
        .map_err(|error| format!("Start Hermes capability preflight: {error}"))?;
    // A cold import of the native conversation adapter on Windows often takes longer than 30 s.
    match child.wait_timeout(StdDuration::from_secs(180)) {
        Ok(Some(status)) if status.success() => Ok(()),
        Ok(Some(_)) => Err(match fs::read_to_string(home.path().join(HERMES_CONTRACT_PROBLEMS_FILE)) {
            // A moved private name: say which, so the upgrade fixes that name.
            Ok(problems) if !problems.trim().is_empty() => format!(
                "{}\nThe previous release remains active.",
                problems.trim().chars().take(4000).collect::<String>()),
            _ => {
                let detail = fs::read_to_string(&stderr_path).unwrap_or_default();
                let detail = detail.trim();
                let tail: String = detail.chars().rev().take(2000).collect::<Vec<_>>().into_iter().rev().collect();
                if tail.is_empty() {
                    "The updated Hermes release is missing required ACP, memory, backup, or bundled-skill capabilities; the previous release remains active.".into()
                } else {
                    format!("The updated Hermes release failed its capability preflight; the previous release remains active.\n{tail}")
                }
            }
        }),
        outcome => {
            terminate_child(&mut child);
            match outcome {
                Err(error) => Err(format!("Wait for Hermes capability preflight: {error}")),
                _ => Err("The updated Hermes capability preflight timed out; the previous release remains active.".into()),
            }
        }
    }
}

fn updated_release_outcome(release: &ManagedRelease) -> HermesUpdateOutcome {
    HermesUpdateOutcome {
        checked: true,
        updated: true,
        deferred: false,
        current_version: Some(release.version.clone()),
        latest_version: Some(release.version.clone()),
        message: format!("Hermes {} is ready.", release.version),
    }
}

fn deferred_release_outcome(
    before: &HermesStatus,
    release: &ManagedRelease,
) -> HermesUpdateOutcome {
    HermesUpdateOutcome {
        checked: true,
        updated: false,
        deferred: true,
        current_version: before.version.clone(),
        latest_version: Some(release.version.clone()),
        message: "Hermes update is prepared and will activate when its work is idle. An attached Gateway runtime remains preserved until app restart.".into(),
    }
}

fn read_managed_release(paths: &HermesPaths) -> Option<ManagedRelease> {
    read_managed_release_home(&paths.hermes_home)
}

fn read_managed_release_home(home: &Path) -> Option<ManagedRelease> {
    let raw = fs::read_to_string(home.join(HERMES_RELEASE_RECORD)).ok()?;
    let release = serde_json::from_str::<ManagedRelease>(&raw).ok()?;
    if parse_semver(&release.version).is_none()
        || !release.tag.starts_with('v')
        || parse_semver(&release.tag[1..]).is_none()
    {
        return None;
    }
    Some(release)
}

fn write_managed_release(paths: &HermesPaths, release: &ManagedRelease) -> Result<(), String> {
    write_release_record(paths, HERMES_RELEASE_RECORD, release)
}

fn write_release_record(
    paths: &HermesPaths,
    name: &str,
    release: &ManagedRelease,
) -> Result<(), String> {
    write_runtime_record(paths, name, &json!(release))
}

fn write_runtime_record(paths: &HermesPaths, name: &str, value: &Value) -> Result<(), String> {
    let mut temporary =
        tempfile::NamedTempFile::new_in(&paths.hermes_home).map_err(|e| e.to_string())?;
    temporary
        .write_all(&serde_json::to_vec(value).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;
    temporary.as_file().sync_all().map_err(|e| e.to_string())?;
    temporary
        .persist(paths.hermes_home.join(name))
        .map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        fs::File::open(&paths.hermes_home)
            .and_then(|home| home.sync_all())
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn same_release(left: &ManagedRelease, right: &ManagedRelease) -> bool {
    left.version == right.version && left.tag == right.tag && left.install_id == right.install_id
}

fn write_release_health(
    paths: &HermesPaths,
    release: &ManagedRelease,
    state: &str,
    management_required: bool,
) -> Result<(), String> {
    write_runtime_record(
        paths,
        HERMES_RELEASE_HEALTH_RECORD,
        &json!({"version":1,"release":release,"state":state,"managementRequired":management_required}),
    )
}

fn read_release_health(paths: &HermesPaths) -> Result<Option<Value>, String> {
    let path = paths.hermes_home.join(HERMES_RELEASE_HEALTH_RECORD);
    let metadata = match fs::metadata(&path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("Inspect Hermes activation health receipt.".into()),
    };
    if !metadata.is_file() || metadata.len() > 4096 {
        return Err("Hermes activation health receipt is invalid.".into());
    }
    let value: Value = serde_json::from_slice(
        &fs::read(path).map_err(|_| "Read Hermes activation health receipt.")?,
    )
    .map_err(|_| "Hermes activation health receipt is invalid.")?;
    let _: ManagedRelease = serde_json::from_value(value["release"].clone())
        .map_err(|_| "Hermes activation health release is invalid.")?;
    if value["version"] != 1
        || (value.get("managementRequired").is_some()
            && !value["managementRequired"].is_boolean())
        || !matches!(
            value["state"].as_str(),
            Some("checking" | "ready" | "failed")
        )
    {
        return Err("Hermes activation health receipt is invalid.".into());
    }
    Ok(Some(value))
}

fn release_activation_is_verified(paths: &HermesPaths) -> Result<bool, String> {
    if installation_is_external(paths)? {
        return Ok(true);
    }
    let Some(value) = read_release_health(paths)? else { return Ok(true); };
    let release: ManagedRelease = serde_json::from_value(value["release"].clone())
        .map_err(|_| "Hermes activation health release is invalid.")?;
    // A pre-switch receipt cannot demote the still-selected old release.
    Ok(
        !read_managed_release(paths).is_some_and(|current| same_release(&current, &release))
            || value["state"] == "ready",
    )
}

fn read_pending_release(paths: &HermesPaths) -> Option<ManagedRelease> {
    let raw = fs::read_to_string(paths.hermes_home.join(HERMES_PENDING_RELEASE_RECORD)).ok()?;
    let release = serde_json::from_str::<ManagedRelease>(&raw).ok()?;
    if parse_semver(&release.version).is_none()
        || !release.tag.starts_with('v')
        || parse_semver(&release.tag[1..]).is_none()
    {
        return None;
    }
    let source = managed_release_source(&paths.hermes_home, &release)?;
    let venv = source.join("venv").join(bin_directory());
    if !venv.join(executable_name("hermes-acp")).is_file()
        || command_stdout(&venv.join(executable_name("hermes")), &["--version"])
            .and_then(|output| parse_version(&output))
            .as_deref()
            != Some(release.version.as_str())
    {
        return None;
    }
    Some(release)
}

fn activate_pending_release(paths: &HermesPaths) -> Result<Option<ManagedRelease>, String> {
    let _startup = runtime_startup_slot().lock().map_err(|error| error.to_string())?;
    activate_pending_release_locked(paths)
}

// Caller holds the startup lock across executable selection and consumer startup.
fn activate_pending_release_locked(paths: &HermesPaths) -> Result<Option<ManagedRelease>, String> {
    #[cfg(desktop)]
    if crate::app_maintenance::is_armed() { return Err("The app is restarting.".into()); }
    activate_pending_release_for_identity(paths, product_identity())
}

fn activate_pending_release_for_identity(
    paths: &HermesPaths,
    identity: &crate::NativeProductIdentity,
) -> Result<Option<ManagedRelease>, String> {
    // Every startup, management, Gateway and post-prompt path reaches this owner.
    // Preserve pending records unchanged; an existing-only profile never swaps releases.
    if !identity.permits_runtime_installation() {
        return Ok(None);
    }
    if installation_is_external(paths)? {
        return Ok(None);
    }
    let Some(release) = read_pending_release(paths) else {
        return Ok(None);
    };
    // The manifest may have survived a crash after activation, or another
    // update may have installed a newer release. Never roll the runtime back.
    let current = status_from_paths(paths);
    let managed = read_managed_release(paths);
    if managed
        .as_ref()
        .is_some_and(|current| same_release(current, &release))
        && !release_activation_is_verified(paths).unwrap_or(false)
    {
        // Crash/failure after manifest publication: observe this same selected
        // generation. Do not snapshot again or repeat task side effects.
        // Preserve the original consumer scope through a failed check or crash.
        // Legacy or interrupted receipts conservatively recheck management.
        let management_required = read_release_health(paths)
            .ok().flatten()
            .and_then(|value| value["managementRequired"].as_bool())
            .unwrap_or(true);
        verify_activated_release(
            &select_managed_runtime_paths(paths.clone())?, &release, management_required,
        )?;
        fs::remove_file(paths.hermes_home.join(HERMES_PENDING_RELEASE_RECORD))
            .map_err(|e| e.to_string())?;
        return Ok(Some(release));
    }
    if release_is_current(&current, managed.as_ref(), &release) {
        let _ = fs::remove_file(paths.hermes_home.join(HERMES_PENDING_RELEASE_RECORD));
        return Ok(None);
    }
    if !activate_verified_release(paths, &release)? {
        return Ok(None);
    }
    let _ = fs::remove_file(paths.hermes_home.join(HERMES_PENDING_RELEASE_RECORD));
    Ok(Some(release))
}

// Caller holds the startup gate: HTTP requests reserve their generation under
// that same gate. Hermes' prepare freezes autonomous cron/delegation/session
// admission; its commit, never an idle snapshot, authorizes stopping our child.
#[cfg(desktop)]
pub(crate) fn arm_app_maintenance(app: &tauri::AppHandle, authorize: impl Fn() -> Result<(), String>) -> Result<bool, String> {
    let _startup = runtime_startup_slot().lock().map_err(|e| e.to_string())?;
    authorize()?;
    let paths = select_managed_runtime_paths(hermes_paths(app))?;
    let Some(_) = retire_runtime_consumers(&paths)? else { return Ok(false); };
    if let Err(error) = authorize() {
        ensure_management_server(&paths)?;
        return Err(error);
    }
    crate::app_maintenance::set_armed(true);
    Ok(true)
}

#[cfg(desktop)]
pub(crate) fn resume_after_app_maintenance(app: &tauri::AppHandle) -> Result<(), String> {
    let _startup = runtime_startup_slot().lock().map_err(|e| e.to_string())?;
    let paths = select_managed_runtime_paths(hermes_paths(app))?;
    // Restore only an already configured runtime; failed setup is not a reason
    // to prevent an app update or to begin a fresh Hermes installation.
    if paths.hermes_home.join("runtime/assistant-companion.json").exists() {
        ensure_management_server(&paths)?;
    }
    Ok(())
}

#[derive(Debug, PartialEq, Eq)]
enum BotGatewayState {
    Absent,
    Idle,
    Busy,
}

fn bot_gateway_retirement_state(hermes_home: &Path) -> BotGatewayState {
    let Ok(bytes) = fs::read(hermes_home.join("gateway_state.json")) else {
        return BotGatewayState::Absent;
    };
    let Ok(state) = serde_json::from_slice::<Value>(&bytes) else {
        return BotGatewayState::Absent;
    };
    if state["kind"].as_str() != Some("hermes-gateway") {
        return BotGatewayState::Absent;
    }
    let has_work = !state["active_work"].is_null()
        || state["active_agents"].as_u64().unwrap_or(0) > 0;
    match state["gateway_state"].as_str() {
        Some("starting" | "draining") => BotGatewayState::Busy,
        Some("running" | "degraded") if has_work => BotGatewayState::Busy,
        Some("running" | "degraded") => BotGatewayState::Idle,
        _ => BotGatewayState::Absent,
    }
}

// A detached gateway can leave its last status behind after a crash. Ask
// Hermes to check both its process identity and its runtime lock before
// treating an old busy or refused stop as an idle update window.
fn bot_gateway_confirmed_absent(paths: &HermesPaths) -> bool {
    let script = "from gateway.status import get_running_pid, is_gateway_runtime_lock_active\nif get_running_pid(cleanup_stale=False) is None and not is_gateway_runtime_lock_active(): print('gateway-absent')";
    probe_hermes_script(paths, script, &[], StdDuration::from_secs(10), &scoped_env(paths), None)
        .is_some_and(|(ok, output)| ok && output.trim() == "gateway-absent")
}

/// Ask Hermes to stop an idle Bot Mode gateway (`gateway run`) during
/// runtime/plugin retirement so updated plugins (`api.py`) are loaded fresh on
/// the next turn instead of staying pinned to a pre-update process in memory.
fn retire_idle_bot_gateway(paths: &HermesPaths) -> bool {
    match bot_gateway_retirement_state(&paths.hermes_home) {
        BotGatewayState::Absent => {
            reap_exited_owned_gateway(&paths.hermes_home);
            return true;
        }
        BotGatewayState::Busy => return bot_gateway_confirmed_absent(paths),
        BotGatewayState::Idle => {}
    }
    let mut command = crate::hidden_process::command(&paths.hermes_path);
    // Without --interrupt, Hermes also checks for work that arrived after the
    // status snapshot. Honor a refusal, failure, or timeout.
    command.args(["--profile", "default", "gateway", "stop"]);
    let stopped = probe_command_output(command, StdDuration::from_secs(20), &scoped_env(paths), None)
        .is_some_and(|(ok, _)| ok)
        || bot_gateway_confirmed_absent(paths);
    if stopped {
        reap_exited_owned_gateway(&paths.hermes_home);
        crate::hermes_host_process::cleanup_hermes_runtime_launchd_jobs(&paths.hermes_home);
    }
    stopped
}

fn retire_runtime_consumers(paths: &HermesPaths) -> Result<Option<bool>, String> {
    crate::hermes_host_process::cleanup_stale_host_launch_agent(&paths.hermes_home, &host_service_label());
    if !task_slot().lock().map_err(|e| e.to_string())?.is_empty() { return Ok(None); }
    if bot_gateway_retirement_state(&paths.hermes_home) == BotGatewayState::Busy
        && !bot_gateway_confirmed_absent(paths)
    { return Ok(None); }
    let mut companion = companion_slot().lock().map_err(|error| error.to_string())?;
    let mut harness = harness_slot().lock().map_err(|error| error.to_string())?;
    if companion.as_ref().is_some_and(|h| h.active_calls.load(Ordering::Acquire) != 0) { return Ok(None); }
    if !retire_idle_harness(&mut companion)? || !retire_idle_profiles()? { return Ok(None); }
    let mut management = management_server_slot().lock().map_err(|error| error.to_string())?;
    let restart_management = management_server_is_running(&mut management)?;
    if harness.as_ref().is_some_and(|h| h.active_calls.load(Ordering::Acquire) != 0)
        || management.as_ref().is_some_and(|s| s.active_calls.load(Ordering::Acquire) != 0)
    { return Ok(None); }
    if let Some(server) = management.as_mut() {
        // Upstream retirement does not fence the long-lived microphone owner.
        // Preserve connections used for voice controls, including disconnected
        // owners. Conversation-only observers retire under the native fence.
        if gateway_client_slot().lock().map_err(|error| error.to_string())?
            .as_ref().is_some_and(|gateway| gateway.server_pid == server.process.id() && gateway.voice_controls)
        { return Ok(None); }
        if !server.retirement_committed {
            let Some(permit) = crate::hermes_retirement::prepare(&server.base_url, &server.token, server.process.id())? else { return Ok(None); };
            let retired = retire_idle_harness(&mut harness);
            if !matches!(retired, Ok(true)) {
                let _ = crate::hermes_retirement::finish(&server.base_url, &server.token, &permit, false);
                return retired.map(|retired| retired.then_some(restart_management));
            }
            if !retire_idle_bot_gateway(paths) {
                let _ = crate::hermes_retirement::finish(&server.base_url, &server.token, &permit, false);
                return Ok(None);
            }
            let committed = crate::hermes_retirement::finish(&server.base_url, &server.token, &permit, true);
            match committed {
                Ok(true) => server.retirement_committed = true,
                outcome => {
                    let _ = crate::hermes_retirement::finish(&server.base_url, &server.token, &permit, false);
                    return outcome.map(|committed| committed.then_some(restart_management));
                }
            }
        } else if !retire_idle_bot_gateway(paths) { return Ok(None); }
        stop_committed_management(server)?;
        if management_server_is_running(&mut management)? { return Ok(None); }
    } else if !retire_idle_harness(&mut harness)? || !retire_idle_bot_gateway(paths) { return Ok(None); }
    drop(management);
    drop(harness);
    drop(companion);
    Ok(Some(restart_management))
}

fn activate_verified_release(
    paths: &HermesPaths,
    release: &ManagedRelease,
) -> Result<bool, String> {
    let Some(restart_management) = retire_runtime_consumers(paths)? else {
        return Ok(false);
    };
    if let Err(error) = snapshot_before_release_activation(paths, release) {
        // Snapshot failure cannot authorize a migration. Restore the old
        // management owner using the unchanged manifest, as on write failure.
        if restart_management {
            ensure_management_server(&select_managed_runtime_paths(paths.clone())?)?;
        }
        return Err(error);
    }
    let selection = (|| {
        write_release_health(paths, release, "checking", restart_management)?;
        write_managed_release(paths, release)
    })();
    if let Err(error) = selection {
        // The verified old manifest remains authoritative. Restore its ticker
        // before returning, rather than leave scheduled work without an owner.
        if restart_management {
            ensure_management_server(&select_managed_runtime_paths(paths.clone())?)?;
        }
        return Err(error);
    }
    verify_activated_release(
        &select_managed_runtime_paths(paths.clone())?, release, restart_management,
    )?;
    Ok(true)
}

fn verify_activated_release(
    paths: &HermesPaths,
    release: &ManagedRelease,
    management_required: bool,
) -> Result<(), String> {
    if management_required {
        return verify_activated_management(paths, release);
    }
    // ACP will start under its existing owner when the next session command
    // arrives. Diagnose the selected runtime without starting an unused server.
    let result = (|| {
        if !paths.hermes_acp_path.is_file()
            || command_stdout(&paths.hermes_path, &["--version"])
                .and_then(|output| parse_version(&output)).as_deref()
                != Some(release.version.as_str())
        {
            return Err("Hermes selected runtime could not confirm its activated version.".into());
        }
        let _findings = refresh_setup_doctor_reports(paths)?;
        Ok(())
    })();
    write_release_health(
        paths, release, if result.is_ok() { "ready" } else { "failed" }, false,
    )?;
    result
}

fn verify_activated_management(
    paths: &HermesPaths,
    release: &ManagedRelease,
) -> Result<(), String> {
    let result = (|| {
        ensure_management_server(paths)?;
        let (base, bearer, pid, _lease) = {
            let mut slot = management_server_slot().lock().map_err(|e| e.to_string())?;
            if !management_server_is_running(&mut slot)? {
                return Err("Hermes replacement health failed: its process exited.".into());
            }
            let server = slot
                .as_ref()
                .ok_or("Hermes replacement health owner is unavailable.")?;
            (
                server.base_url.clone(),
                server.token.clone(),
                server.process.id(),
                ManagementLease::new(&server.active_calls),
            )
        };
        crate::hermes_retirement::verify_ready(&base, &bearer, pid, &release.version)?;
        let mut slot = management_server_slot().lock().map_err(|e| e.to_string())?;
        if !management_server_is_running(&mut slot)?
            || !slot.as_ref().is_some_and(|s| s.process.id() == pid)
        {
            return Err("Hermes replacement health generation changed during verification.".into());
        }
        drop(slot);
        // Native findings are advisory. Store them from the selected release;
        // unavailable optional integrations must not disable ordinary chat.
        let _findings = refresh_setup_doctor_reports(paths)?;
        // Doctor can take time. Recheck the same child before committing the
        // ready receipt; an exit during diagnostics cannot count as readiness.
        let mut slot = management_server_slot().lock().map_err(|e| e.to_string())?;
        if !management_server_is_running(&mut slot)?
            || !slot.as_ref().is_some_and(|s| s.process.id() == pid)
        {
            return Err("Hermes replacement health process exited during diagnostics.".into());
        }
        drop(slot);
        crate::hermes_retirement::verify_ready(&base, &bearer, pid, &release.version)?;
        Ok(())
    })();
    write_release_health(
        paths,
        release,
        if result.is_ok() { "ready" } else { "failed" },
        true,
    )?;
    result
}

fn snapshot_before_release_activation(paths: &HermesPaths, release: &ManagedRelease) -> Result<(), String> {
    // No database/configuration exists on an empty first install. Release
    // manifests alone are not Hermes state and cannot need schema recovery.
    let entries = fs::read_dir(&paths.hermes_home).map_err(|_| "Inspect Hermes state before update.")?;
    let has_state = entries.collect::<Result<Vec<_>, _>>().map_err(|_| "Inspect Hermes state before update.")?
        .iter().any(|entry| {
            let name = entry.file_name();
            name != HERMES_RELEASE_RECORD && name != HERMES_PENDING_RELEASE_RECORD
        });
    if !has_state { return Ok(()); }
    let active = select_managed_runtime_paths(paths.clone())?;
    let previous_release = read_managed_release(&active);
    let mut python = hermes_python_path(&active);
    let backup_interpreter_source = if python.is_file() {
        "previous-runtime"
    } else if previous_release.is_none() && !active.hermes_path.is_file() {
        // install() seeds config before a first runtime exists. The candidate
        // has already passed version/capability checks; its native backup reads
        // the old files/SQLite pages without initializing or migrating sessions.
        // Never use this fallback to hide a missing existing managed runtime.
        python = managed_release_source(&paths.hermes_home, release)
            .ok_or("Hermes staged recovery runtime is invalid.")?
            .join("venv")
            .join(bin_directory())
            .join(executable_name("python"));
        if !python.is_file() {
            return Err("Hermes staged recovery runtime is unavailable; setup state was preserved.".into());
        }
        "staged-first-install"
    } else {
        return Err("Hermes recovery runtime is unavailable; the previous release remains selected.".into());
    };
    let id = uuid::Uuid::new_v4().to_string();
    let archive = paths.hermes_home.join("backups").join(format!("avatar-update-{id}.zip"));
    let mut command = if backup_interpreter_source == "previous-runtime" {
        hermes_script_command(&active, HERMES_UPDATE_SNAPSHOT_SOURCE)?
    } else {
        let mut command = crate::hidden_process::command(python);
        command.args(["-I", "-c", HERMES_UPDATE_SNAPSHOT_SOURCE]);
        command
    };
    let mut child = command.arg(&archive).envs(scoped_env(&active))
        .env_remove("HERMES_PROFILE")
        .current_dir(&paths.hermes_home)
        .stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null())
        .spawn().map_err(|_| "Hermes recovery backup could not start; the previous release remains active.")?;
    let stdout = child.stdout.take().ok_or("Hermes recovery response is unavailable.")?;
    let reader = thread::spawn(move || {
        let mut bytes = Vec::new();
        stdout.take(64 * 1024 + 1).read_to_end(&mut bytes).map(|_| bytes)
    });
    let completed = child.wait_timeout(StdDuration::from_secs(180));
    if !matches!(completed, Ok(Some(status)) if status.success()) {
        terminate_child(&mut child);
        let _ = reader.join();
        return Err("Hermes recovery backup was not verified; the previous release remains active.".into());
    }
    let bytes = reader.join().map_err(|_| "Hermes recovery response failed.")?
        .map_err(|_| "Hermes recovery response failed.")?;
    if bytes.len() > 64 * 1024 { return Err("Hermes recovery response exceeds its limit.".into()); }
    let mut receipt: Value = serde_json::from_slice(&bytes).map_err(|_| "Hermes recovery response is invalid.")?;
    if receipt["status"] != "ok" || receipt["archive"].as_str() != Some(archive.to_string_lossy().as_ref())
        || !receipt["sha256"].as_str().is_some_and(|hash| hash.len() == 64 && hash.bytes().all(|byte| byte.is_ascii_hexdigit()))
        || receipt["size"].as_u64().unwrap_or(0) == 0 || !archive.is_file()
    { return Err("Hermes recovery backup did not provide a complete receipt.".into()); }
    receipt["version"] = json!(1);
    receipt["previousRelease"] = json!(previous_release);
    receipt["nextRelease"] = json!(release);
    receipt["backupInterpreterSource"] = json!(backup_interpreter_source);
    receipt["automaticRestore"] = json!(false);
    let directory = paths.hermes_home.parent().ok_or("Hermes recovery directory is unavailable.")?.join("runtime-recovery");
    fs::create_dir_all(&directory).map_err(|_| "Create Hermes recovery receipt directory.")?;
    #[cfg(unix)] { use std::os::unix::fs::PermissionsExt; fs::set_permissions(&directory, fs::Permissions::from_mode(0o700)).map_err(|_| "Protect Hermes recovery receipts.")?; }
    let mut temporary = tempfile::NamedTempFile::new_in(&directory).map_err(|_| "Prepare Hermes recovery receipt.")?;
    temporary.write_all(&serde_json::to_vec(&receipt).map_err(|_| "Encode Hermes recovery receipt.")?).map_err(|_| "Write Hermes recovery receipt.")?;
    temporary.as_file().sync_all().map_err(|_| "Persist Hermes recovery receipt.")?;
    temporary.persist(directory.join(format!("{id}.json"))).map_err(|_| "Publish Hermes recovery receipt.")?;
    #[cfg(unix)] { fs::File::open(&directory).and_then(|directory| directory.sync_all()).map_err(|_| "Persist Hermes recovery receipt directory.")?; }
    Ok(())
}

fn stop_committed_management(server: &mut HermesManagementServer) -> Result<(), String> {
    if !server.retirement_committed { return Err("Hermes retirement was not committed.".into()); }
    server.process.retire()?;
    Ok(())
}

// Activation changes the executable directory. Resolve it before any consumer
// starts a process; a pre-activation HermesPaths still points at the old release.
fn prepare_runtime_paths(paths: HermesPaths) -> Result<HermesPaths, String> {
    let _startup = runtime_startup_slot().lock().map_err(|error| error.to_string())?;
    prepare_runtime_paths_locked(paths)
}

fn prepare_runtime_paths_locked(paths: HermesPaths) -> Result<HermesPaths, String> {
    if paths.hermes_home.join(HERMES_PENDING_RELEASE_RECORD).exists() {
        let _ = activate_pending_release_locked(&paths)?;
    }
    // Product renames leave Bot Chat policies stamped with the previous data-directory
    // path; Hermes refuses those turns until the frozen home matches this install.
    let _ = crate::hermes_session_home_rebind::rebind_predecessor_homes(
        &paths.hermes_home,
        product_identity().bundle_identifier.as_str(),
    )?;
    select_managed_runtime_paths(paths)
}

fn select_managed_runtime_paths(mut paths: HermesPaths) -> Result<HermesPaths, String> {
    if let Some(directory) = paths.app_bin_dir.parent() {
        match crate::runtime_installations::read_at(&directory.join("runtime-installations"), crate::runtime_installations::Runtime::Hermes)? {
            Some(crate::runtime_installations::Selection::Existing { executable }) => {
                paths.tool_bin_dir = executable.parent().ok_or("The selected Hermes installation path is invalid.")?.to_path_buf();
                paths.hermes_path = executable;
                paths.hermes_acp_path = paths.tool_bin_dir.join(executable_name("hermes-acp"));
                return Ok(paths);
            },
            Some(crate::runtime_installations::Selection::Managed) => {
                paths.tool_bin_dir = directory.join("hermes/bin");
                paths.hermes_path = paths.tool_bin_dir.join(executable_name("hermes"));
                paths.hermes_acp_path = paths.tool_bin_dir.join(executable_name("hermes-acp"));
            },
            None => {},
        }
    }
    // Another caller may already have activated and removed the pending record.
    if let Some(release) = read_managed_release(&paths).filter(|release| release.install_id.is_some()) {
        let source = managed_release_source(&paths.hermes_home, &release)
            .ok_or("Activated Hermes release location is invalid.")?;
        paths.tool_bin_dir = source.join("venv").join(bin_directory());
        paths.hermes_path = paths.tool_bin_dir.join(executable_name("hermes"));
        paths.hermes_acp_path = paths.tool_bin_dir.join(executable_name("hermes-acp"));
    }
    Ok(paths)
}

fn installation_is_external(paths: &HermesPaths) -> Result<bool, String> {
    if let Some(directory) = paths.app_bin_dir.parent() {
        match crate::runtime_installations::read_at(&directory.join("runtime-installations"), crate::runtime_installations::Runtime::Hermes)? {
            Some(crate::runtime_installations::Selection::Existing { .. }) => return Ok(true),
            Some(crate::runtime_installations::Selection::Managed) => return Ok(false),
            None => {},
        }
    }
    Ok(read_managed_release(paths).is_none() && paths.hermes_path.is_file()
        && !paths.hermes_path.starts_with(paths.hermes_home.parent().unwrap_or(&paths.hermes_home)))
}

fn managed_release_source(home: &Path, release: &ManagedRelease) -> Option<PathBuf> {
    let install_id = release.install_id.as_deref()?;
    uuid::Uuid::parse_str(install_id).ok()?;
    Some(
        home.parent()?
            .join("releases")
            .join(install_id)
            .join(format!("hermes-agent-{}", release.tag.strip_prefix('v')?)),
    )
}

fn bin_directory() -> &'static str {
    if cfg!(target_os = "windows") {
        "Scripts"
    } else {
        "bin"
    }
}

fn run_uv_step(
    app: &tauri::AppHandle,
    paths: &HermesPaths,
    step: &str,
    args: &[&str],
    working_dir: Option<&Path>,
    extra_env: &[(&str, String)],
) -> Result<(), String> {
    run_uv_step_with_progress(&|step, status, message| { emit_progress(app, step, status, message); },
        paths, step, args, working_dir, extra_env)
}

fn run_uv_step_with_progress(
    progress: &(dyn Fn(&str, &str, &str) + Sync),
    paths: &HermesPaths,
    step: &str,
    args: &[&str],
    working_dir: Option<&Path>,
    extra_env: &[(&str, String)],
) -> Result<(), String> {
    progress(
        step,
        "info",
        &format!("Running uv {}.", args.join(" ")),
    );
    let log_path = paths
        .cache_dir
        .join(format!("{step}-{}.log", std::process::id()));
    let log = fs::File::create(&log_path).map_err(|error| error.to_string())?;
    let stdout = log.try_clone().map_err(|error| error.to_string())?;
    let mut command = crate::hidden_process::command(&paths.uv_path);
    command
        .args(args)
        .envs(scoped_env(paths))
        .envs(extra_env.iter().cloned());
    if let Some(directory) = working_dir {
        command.current_dir(directory);
    }
    let mut child = command
        .stdout(Stdio::from(stdout))
        .stderr(Stdio::from(log))
        .spawn()
        .map_err(|error| error.to_string())?;
    let status = match child.wait_timeout(StdDuration::from_secs(600)) {
        Ok(Some(status)) => status,
        Ok(None) => {
            terminate_child(&mut child);
            return Err(format!("Hermes {step} timed out after ten minutes."));
        }
        Err(error) => {
            terminate_child(&mut child);
            return Err(format!("Wait for Hermes {step}: {error}"));
        }
    };
    let log_text = fs::read_to_string(&log_path).unwrap_or_default();
    let _ = fs::remove_file(&log_path);
    if status.success() {
        progress(
            step,
            "success",
            &format!("uv {} completed.", args.join(" ")),
        );
        Ok(())
    } else {
        let tail = log_text.chars().rev().take(8_192).collect::<String>();
        let message = if tail.is_empty() {
            format!("uv {} exited with {status}", args.join(" "))
        } else {
            tail.chars().rev().collect::<String>()
        };
        progress(step, "error", &message);
        Err(message)
    }
}

fn ensure_safe_hermes_sqlite(
    progress: &(dyn Fn(&str, &str, &str) + Sync),
    paths: &HermesPaths,
    source: &Path,
    venv: &Path,
    native: bool,
) -> Result<(), String> {
    let python = venv.join(bin_directory()).join(executable_name("python"));
    let log_path = paths
        .cache_dir
        .join(format!("hermes-runtime-repair-{}.log", std::process::id()));
    let log = fs::File::create(&log_path).map_err(|error| error.to_string())?;
    let stdout = log.try_clone().map_err(|error| error.to_string())?;
    progress(
        "hermes-runtime-repair",
        "info",
        "Checking Hermes SQLite runtime.",
    );
    let mut command = crate::hidden_process::command(python);
    command.arg("-I")
        .arg("-c")
        .arg(HERMES_RUNTIME_REPAIR_SOURCE)
        .arg(source)
        .arg(&paths.uv_path);
    if native {
        command.args([HERMES_NATIVE_QUALIFIED_VERSION, HERMES_NATIVE_QUALIFIED_COMMIT]);
        // Preparation may overlap work on the previous release. Hermes owns
        // this candidate's store; it must not publish tools into a live store.
        command.env("HERMES_INSTALL_ROOT", source)
            .env("HERMES_RUNTIME_DIR", source.join(".hermes-runtime"));
    }
    let mut child = command.current_dir(source)
        .envs(scoped_env(paths))
        .stdout(Stdio::from(stdout))
        .stderr(Stdio::from(log))
        .spawn()
        .map_err(|error| format!("Hermes SQLite runtime check could not start: {error}"))?;
    let status = match child.wait_timeout(StdDuration::from_secs(1200)) {
        Ok(Some(status)) => status,
        Ok(None) => {
            terminate_child(&mut child);
            return Err("Hermes SQLite runtime repair timed out.".into());
        }
        Err(error) => {
            terminate_child(&mut child);
            return Err(format!("Wait for Hermes SQLite runtime repair: {error}"));
        }
    };
    let log_text = fs::read_to_string(&log_path).unwrap_or_default();
    let _ = fs::remove_file(&log_path);
    if !status.success() {
        let message = format_hermes_runtime_repair_error(&log_text, &status.to_string());
        if format_transient_windows_pm_staging_rename_error(&log_text).is_some() {
            let tail = log_text.chars().rev().take(8_192).collect::<String>().chars().rev().collect::<String>();
            eprintln!("[hermes] transient Windows pm staging rename failure: {tail}");
        }
        progress("hermes-runtime-repair", "error", &message);
        return Err(message);
    }
    progress(
        "hermes-runtime-repair",
        "success",
        "Hermes SQLite runtime is ready.",
    );
    Ok(())
}

/// Hermes owns `pm` extraction and rename retries; Assistant surfaces a clear,
/// actionable message instead of a raw Python traceback when Windows AV or the
/// search indexer briefly holds a freshly extracted `.staging-*` directory.
fn format_transient_windows_pm_staging_rename_error(log_text: &str) -> Option<String> {
    let lower = log_text.to_ascii_lowercase();
    let access_denied = lower.contains("[winerror 5]")
        || (lower.contains("access is denied")
            && (lower.contains("winerror") || lower.contains("permissionerror")));
    if !access_denied {
        return None;
    }
    let pm_staging_rename = lower.contains(".staging-")
        || lower.contains("flatten_single_dir")
        || lower.contains("retry_held")
        || lower.contains("pm/store.py")
        || lower.contains("pm\\store.py")
        || (lower.contains(".hermes-runtime")
            && (lower.contains(" -> ") || lower.contains("rename") || lower.contains("install failed")));
    if !pm_staging_rename {
        return None;
    }
    Some(
        "Windows temporarily locked freshly extracted Hermes runtime files while renaming a staging directory ([WinError 5] Access is denied). This is usually caused by Windows Defender or the Windows search indexer scanning new files. Retrying the install is safe; if it repeats, wait a few seconds or exclude the app data folder from real-time scanning.".to_string(),
    )
}

fn format_hermes_runtime_repair_error(log_text: &str, status_display: &str) -> String {
    if let Some(message) = format_transient_windows_pm_staging_rename_error(log_text) {
        return message;
    }
    let tail = log_text.chars().rev().take(8_192).collect::<String>();
    let detail = tail.chars().rev().collect::<String>();
    if detail.is_empty() {
        format!("Hermes SQLite runtime check exited with {status_display}")
    } else {
        detail
    }
}

enum HarnessCommand {
    Extension { method: String, params: Value, response: mpsc::SyncSender<Result<Value, String>> },
    RetireRuntime { response: mpsc::SyncSender<Result<(), String>> },
    CreateSession {
        session_id: Option<String>,
        cwd: Option<PathBuf>,
        response: mpsc::SyncSender<Result<String, String>>,
    },
    Prompt {
        session_id: String,
        cwd: Option<PathBuf>,
        request_id: String,
        input: String,
        conversation_persona: Option<String>,
        conversation_context: Option<Value>,
        model_override: Option<Value>,
        cancellation: Arc<AtomicBool>,
        response: mpsc::SyncSender<Result<String, String>>,
    },
    Stop,
}

#[derive(Clone)]
struct HarnessHandle {
    commands: mpsc::Sender<HarnessCommand>,
    cancellations: Arc<Mutex<HashMap<String, Arc<AtomicBool>>>>,
    permission_decisions: Arc<Mutex<PermissionMailbox>>,
    stopped: Arc<Mutex<mpsc::Receiver<()>>>,
    selected_model: Option<String>,
    active_calls: Arc<AtomicUsize>,
}

// Reserve while holding the harness slot lock, before enqueueing a command.
// Queued prompts, session creation and approval/cancel calls all prevent an
// updater from retiring the actor. Every return path releases its reservation.
struct HarnessLease(HarnessHandle, Option<String>);

impl HarnessLease {
    fn new(handle: HarnessHandle) -> Self {
        handle.active_calls.fetch_add(1, Ordering::AcqRel);
        Self(handle, None)
    }
}

impl std::ops::Deref for HarnessLease {
    type Target = HarnessHandle;
    fn deref(&self) -> &Self::Target { &self.0 }
}

impl Drop for HarnessLease {
    fn drop(&mut self) {
        if let Some(id) = self.1.as_ref() {
            // Keep the reservation until its approvals are gone. A new prompt
            // with this ID cannot enter between the two cleanup operations.
            if let Ok(mut requests) = self.0.cancellations.lock() {
                if let Ok(mut permissions) = self.0.permission_decisions.lock() { permissions.finish(id); }
                requests.remove(id);
            }
        }
        self.0.active_calls.fetch_sub(1, Ordering::AcqRel);
    }
}

enum AcpPromptError {
    Cancelled,
    Failed(String),
}

impl From<String> for AcpPromptError {
    fn from(message: String) -> Self { Self::Failed(message) }
}
impl From<&str> for AcpPromptError {
    fn from(message: &str) -> Self { Self::Failed(message.to_string()) }
}
impl AcpPromptError {
    fn message(self) -> String {
        match self {
            Self::Cancelled => "Hermes prompt was cancelled.".into(),
            Self::Failed(message) => message,
        }
    }
}

struct AcpProcess {
    child: Child,
    stdin: Arc<Mutex<ChildStdin>>,
    active_prompt: Arc<Mutex<Option<ActivePromptOwner>>>,
    messages: mpsc::Receiver<Result<Value, String>>,
    next_id: i64,
    loaded_sessions: Arc<Mutex<HashSet<String>>>,
    loading_session: Arc<Mutex<Option<String>>>,
    qualified_callbacks: bool,
    is_companion: bool,
    /// This profile's Hermes home, where a companion session epoch lists what it retired.
    profile_home: PathBuf,
    bot_chat_titled: HashSet<String>,
    bot_wakeback: Arc<Mutex<BotModeWakebackTracker>>,
    selected_model: Option<String>,
    session_models: HashMap<String, String>,
    session_cwds: HashMap<String, PathBuf>,
    fabric_command: String,
    fabric_mcp_args: Vec<String>,
    fabric_secret_dir: PathBuf,
    session_cwd: PathBuf,
    /// Hermes' own command and this owner's environment, for operations ACP lacks.
    hermes_cli: (PathBuf, Vec<(String, String)>),
    /// Model switches a lost turn refused while loading; applied with the next message.
    pending_models: HashMap<String, String>,
    // Keep staged adapter sources alive until the child exits. Windows CreateProcess
    // rejects the embedded ACP entry and companion source when they are passed on
    // the command line or in the environment block.
}

/// Hermes pauses a session whose turn was lost when its gateway stopped, and
/// refuses new work in it until that turn is discarded. True only when the
/// refusal says nothing was submitted, so asking again repeats nothing.
fn refused_for_lost_turn(error: &str) -> bool {
    serde_json::from_str::<Value>(error).ok()
        .and_then(|error| error.pointer("/data/details").and_then(Value::as_str).map(str::to_owned))
        .is_some_and(|details| details == "unknown_execution" // a refused control, such as a model switch
            || (details.starts_with("unknown_execution:") && details.contains("(nothing was submitted)")))
}

const HERMES_BOT_CHAT_TITLE: &str = "Bot Chat";
/// Written by `rotate_companion_session` in hermes_companion.py under the setup fence.
const COMPANION_SESSION_EPOCH_FILE: &str = "assistant-session-epoch.json";

/// The Hermes session ids a companion session epoch retired. A missing or
/// unreadable marker retires nothing.
fn retired_companion_sessions(profile_home: &Path) -> Vec<String> {
    fs::read(profile_home.join(COMPANION_SESSION_EPOCH_FILE)).ok()
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
        .and_then(|marker| marker.get("retiredSessionIds").and_then(Value::as_array).cloned())
        .map(|ids| ids.iter().filter_map(Value::as_str).map(str::to_string).collect())
        .unwrap_or_default()
}
#[derive(Clone, Debug, PartialEq, Eq)]
struct BotModeDispatch {
    profile_id: String,
    delivery_id: String,
    session_id: String,
    source_session_id: String,
    source_run_id: String,
    brief: String,
}

/// Hermes could leave an admission `started` after a crash; never hold a reply forever.
const BOT_CHAT_WAKE_MAX_HOLD: StdDuration = StdDuration::from_secs(600);

/// True while Hermes has a turn started in the companion's own sessions. Read only:
/// Hermes owns admissions, and an unreadable store falls back to the quiet period.
fn companion_turn_running(hermes_home: &Path) -> bool {
    use rusqlite::{Connection, OpenFlags};
    let Ok(store) = Connection::open_with_flags(hermes_home.join("profiles").join(COMPANION_PROFILE).join("state.db"),
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX) else { return false; };
    let _ = store.busy_timeout(StdDuration::from_millis(50));
    store.query_row("SELECT EXISTS(SELECT 1 FROM session_admissions WHERE status = 'started')", [], |row| row.get::<_, bool>(0))
        .unwrap_or(false)
}

#[derive(Default)]
struct BotModeWakebackTracker {
    pending_dispatches: HashMap<String, BotModeDispatch>,
    idle_session_id: Option<String>,
    idle_message_id: Option<String>,
    idle_text: String,
    last_chunk_at: Option<Instant>,
    next_row_id: u64,
}

impl BotModeWakebackTracker {
    fn record_dispatch(&mut self, dispatch: BotModeDispatch) {
        self.pending_dispatches.entry(dispatch.delivery_id.clone()).or_insert(dispatch);
    }

    fn observe_worker_receipts(&mut self, hermes_home: &Path) -> Vec<HermesHarnessEvent> {
        let mut events = Vec::new();
        self.pending_dispatches.retain(|_, dispatch| {
            let Some(event) = bot_mode_terminal_receipt(hermes_home, dispatch) else { return true; };
            events.push(event);
            false
        });
        events
    }

    fn push_idle_chunk(
        &mut self,
        raw_session_id: &str,
        message_id: Option<&str>,
        text: &str,
        now: Instant,
    ) -> Vec<HermesHarnessEvent> {
        let mut flushed = Vec::new();
        let next_mid = message_id.map(str::to_string);
        let switched = self.idle_session_id.as_deref().is_some_and(|sid| sid != raw_session_id)
            || (self.idle_message_id.is_some() && next_mid.is_some() && self.idle_message_id != next_mid);
        if switched {
            flushed.extend(self.flush_now());
        }
        self.idle_session_id = Some(raw_session_id.to_string());
        if next_mid.is_some() {
            self.idle_message_id = next_mid;
        }
        self.idle_text.push_str(text);
        self.last_chunk_at = Some(now);
        flushed
    }

    /// A reply Hermes streams outside a prompt is one message until its turn ends.
    /// Local models can pause for seconds mid-reply (warm-up, model swaps), so
    /// silence alone never ends it while Hermes still reports the turn running.
    fn flush_if_settled(&mut self, now: Instant, settle: StdDuration, turn_running: bool) -> Vec<HermesHarnessEvent> {
        let quiet = self.last_chunk_at.map(|at| now.saturating_duration_since(at));
        if quiet.is_some_and(|quiet| quiet >= settle && (!turn_running || quiet >= BOT_CHAT_WAKE_MAX_HOLD)) {
            self.flush_now()
        } else {
            Vec::new()
        }
    }

    fn holds_text(&self) -> bool {
        self.last_chunk_at.is_some()
    }

    fn flush_now(&mut self) -> Vec<HermesHarnessEvent> {
        let Some(raw_session_id) = self.idle_session_id.take() else {
            return Vec::new();
        };
        let message_id = self.idle_message_id.take();
        let text = std::mem::take(&mut self.idle_text).trim().to_string();
        self.last_chunk_at = None;
        if text.is_empty() {
            return Vec::new();
        }
        self.next_row_id += 1;
        let row_id = self.next_row_id;
        let full_session_id = format!("profile/assistant-companion/{raw_session_id}");
        let delivery_seed = format!(
            "bot-chat-wake:{raw_session_id}:{}:{row_id}",
            message_id.as_deref().unwrap_or("untagged")
        );
        let delivery_id = format!("hermes-chat:{:x}", Sha256::digest(delivery_seed.as_bytes()));
        vec![HermesHarnessEvent {
            request_id: format!("bot-chat:{row_id}"),
            session_id: full_session_id.clone(),
            kind: "background_completion".into(),
            text: Some(text.clone()),
            payload: json!({
                "version": 1,
                "sessionId": full_session_id,
                "targetSessionId": full_session_id,
                "deliveryId": delivery_id,
                "rowId": row_id,
                "text": text,
                "noticeId": "bot_chat_result",
                "chatResult": { "conversationId": "assistant-companion" },
            }),
        }]
    }
}

/// Hermes 0.23.5 publishes the durable stock Bot Mode result in the recipient's
/// mailbox. Observe only our exact admission and leave pending or unreadable
/// receipts alone, including a partially replaced file on Windows.
fn bot_mode_terminal_receipt(home: &Path, dispatch: &BotModeDispatch) -> Option<HermesHarnessEvent> {
    let profile_home = if dispatch.profile_id == "default" { home.to_path_buf() }
        else { home.join("profiles").join(&dispatch.profile_id) };
    let receipt = fs::File::open(profile_home.join("runtime/bot_live_delivery").join(format!("{}.json", dispatch.delivery_id))).ok()?;
    let mut contents = Vec::new();
    const MAX_RECEIPT_BYTES: usize = 1024 * 1024;
    receipt.take((MAX_RECEIPT_BYTES + 1) as u64).read_to_end(&mut contents).ok()?;
    if contents.len() > MAX_RECEIPT_BYTES { return None; }
    let receipt: Value = serde_json::from_slice(&contents).ok()?;
    if receipt["delivery_id"].as_str()? != dispatch.delivery_id
        || ["admission_id", "session_id", "principal_id"].into_iter().any(|key| {
            receipt[key].as_str().is_none_or(str::is_empty)
        })
    {
        return None;
    }
    let status = receipt["status"].as_str()?;
    if !matches!(status, "settled" | "failed" | "cancelled" | "ambiguous") { return None; }
    let owner_home = Path::new(receipt["profile_home"].as_str()?);
    if fs::canonicalize(owner_home).ok()? != fs::canonicalize(&profile_home).ok()? { return None; }
    let reply = if status == "settled" { receipt["reply"].as_str() } else { None };
    Some(bot_mode_background_turn_event(dispatch, "finished", Some(status), reply))
}

fn bot_mode_background_turn_event(
    dispatch: &BotModeDispatch,
    phase: &str,
    status: Option<&str>,
    text: Option<&str>,
) -> HermesHarnessEvent {
    let request_id = format!("bot:{}", dispatch.delivery_id);
    let mut turn = json!({
        "version": 1,
        "role": "worker",
        "phase": phase,
        "deliveryId": dispatch.delivery_id,
        "requestId": request_id,
        "sessionId": dispatch.session_id,
        "sourceSessionId": dispatch.source_session_id,
        "sourceConversationId": "assistant-companion",
        "sourceRunId": dispatch.source_run_id,
        "brief": dispatch.brief,
        "profileId": dispatch.profile_id,
    });
    if let Some(status) = status {
        turn["status"] = json!(status);
    }
    if let Some(text) = text {
        turn["text"] = json!(text);
    }
    HermesHarnessEvent {
        request_id,
        session_id: dispatch.session_id.clone(),
        kind: "background_turn".into(),
        text: text.map(str::to_string),
        payload: json!({
            "turn": turn,
            "kind": "agent_message_chunk",
            "event": {},
            "text": text.unwrap_or(""),
        }),
    }
}

fn is_valid_bot_worker_profile_id(value: &str) -> bool {
    if value.is_empty() || value.len() > 64 || value == "assistant-companion" {
        return false;
    }
    let mut chars = value.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    (first.is_ascii_lowercase() || first.is_ascii_digit())
        && chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_' || c == '-')
}

fn parse_bot_mode_dm_dispatch(
    raw_session_id: &str,
    source_run_id: &str,
    tool_title: &str,
    raw_input: Option<&Value>,
    update: &Value,
) -> Vec<BotModeDispatch> {
    if tool_title.split(':').next() != Some("message_agent")
        || !matches!(update["status"].as_str(), Some("completed" | "failed"))
    {
        return Vec::new();
    }
    let Some(admissions) = update.pointer("/rawOutput/avatarBotDeliveries").and_then(Value::as_array) else {
        return Vec::new();
    };
    let brief = raw_input
        .and_then(|v| v.get("message"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("Bot Mode worker task")
        .chars()
        .take(16000)
        .collect::<String>();
    let source_session_id = format!("profile/assistant-companion/{raw_session_id}");
    admissions.iter().filter_map(|admission| {
            if !matches!(admission["status"].as_str(), Some("queued" | "claimed" | "settled")) { return None; }
            let profile_id = admission["avatar_profile_id"].as_str()?;
            let delivery_id = admission["delivery_id"].as_str()?;
            if !is_valid_bot_worker_profile_id(profile_id) || !matches!(delivery_id.len(), 32 | 64)
                || !delivery_id.bytes().all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
            { return None; }
            Some(BotModeDispatch {
                session_id: format!("bot-dm:{profile_id}:{delivery_id}"),
                profile_id: profile_id.to_string(),
                delivery_id: delivery_id.to_string(),
                source_session_id: source_session_id.clone(),
                source_run_id: source_run_id.to_string(),
                brief: brief.clone(),
            })
        })
        .collect()
}

fn ensure_bot_mode_profile_home(profile_home: &Path, profile_name: &str) {
    let meta_path = profile_home.join("profile.yaml");
    if meta_path.is_file() && !meta_path.symlink_metadata().is_ok_and(|m| m.file_type().is_symlink()) {
        if let Ok(raw) = fs::read_to_string(&meta_path) {
            if !raw.contains("hermes-bots") {
                if let Ok(mut doc) = serde_yaml::from_str::<serde_yaml::Value>(&raw) {
                    if let Some(map) = doc.as_mapping_mut() {
                        let title = map
                            .get(serde_yaml::Value::String("display_name".into()))
                            .and_then(serde_yaml::Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .unwrap_or(profile_name)
                            .to_string();
                        let ui_key = serde_yaml::Value::String("ui_meta".into());
                        let ui_entry = map
                            .entry(ui_key)
                            .or_insert_with(|| serde_yaml::Value::Mapping(serde_yaml::Mapping::new()));
                        if let Some(ui_map) = ui_entry.as_mapping_mut() {
                            let mut bot_map = serde_yaml::Mapping::new();
                            bot_map.insert(
                                serde_yaml::Value::String("title".into()),
                                serde_yaml::Value::String(title),
                            );
                            ui_map.insert(
                                serde_yaml::Value::String("hermes-bots".into()),
                                serde_yaml::Value::Mapping(bot_map),
                            );
                            if let Ok(serialized) = serde_yaml::to_string(&doc) {
                                let _ = fs::write(&meta_path, serialized);
                            }
                        }
                    }
                }
            }
        }
    }
}

struct ActivePromptOwner {
    session_id: String,
    request_id: String,
    require_tag: bool,
    cancellation: Arc<AtomicBool>,
}

struct ActivePromptGuard(Arc<Mutex<Option<ActivePromptOwner>>>);

impl Drop for ActivePromptGuard {
    fn drop(&mut self) {
        if let Ok(mut owner) = self.0.lock() { *owner = None; }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct FabricCliContract {
    mcp_args: Vec<String>,
    daemon_ready_address: &'static str,
}

impl FabricCliContract {
    fn inspect(command: &PathBuf) -> Self {
        let Ok(binary) = fs::read(command) else {
            return Self::disabled();
        };
        if !Self::supports_managed_credentials(&binary) {
            return Self::disabled();
        }
        let help = command_stdout(command, &["mcp", "--help"]).unwrap_or_default();
        Self::from_mcp_help(&help)
    }

    fn supports_managed_credentials(binary: &[u8]) -> bool {
        let markers: &[&[u8]] = if cfg!(unix) {
            &[b"FABRIC_SIGNING_KEY_REF", b"FABRIC_MANAGED_SECRET_DIR"]
        } else {
            &[b"FABRIC_SIGNING_KEY_REF", b"FABRIC_DAEMON_TOKEN_SERVICE"]
        };
        markers
            .iter()
            .all(|marker| binary.windows(marker.len()).any(|window| window == *marker))
    }

    fn from_mcp_help(help: &str) -> Self {
        if help.contains("--daemon-address") {
            Self {
                mcp_args: vec![
                    "mcp".into(),
                    "--transport".into(),
                    "stdio".into(),
                    "--daemon-address".into(),
                    product_identity().fabric_proxy_address.as_str().into(),
                ],
                daemon_ready_address: product_identity().fabric_proxy_address.as_str(),
            }
        } else {
            Self::disabled()
        }
    }

    fn disabled() -> Self {
        Self {
            mcp_args: Vec::new(),
            daemon_ready_address: product_identity().fabric_proxy_address.as_str(),
        }
    }
}

static HERMES_COMPANION: OnceLock<Mutex<Option<HarnessHandle>>> = OnceLock::new();
static HERMES_PROFILES: OnceLock<Mutex<HashMap<String, HarnessHandle>>> = OnceLock::new();
static HERMES_TASKS: OnceLock<Mutex<HashMap<String, TaskHandle>>> = OnceLock::new();

#[derive(Clone)]
struct TaskHandle { handle: HarnessHandle, goal_delivery_id: String, external_session_id: String,
    native_task_id: String, profile_id: String, native_session_id: Option<String> }

fn task_slot() -> &'static Mutex<HashMap<String, TaskHandle>> { HERMES_TASKS.get_or_init(|| Mutex::new(HashMap::new())) }

static HERMES_HARNESS: OnceLock<Mutex<Option<HarnessHandle>>> = OnceLock::new();
static HERMES_MANAGEMENT_SERVER: OnceLock<Mutex<Option<HermesManagementServer>>> = OnceLock::new();
static HERMES_GATEWAY_PROCESS: OnceLock<Mutex<Option<OwnedGatewayProcess>>> = OnceLock::new();
static HERMES_REGISTERED_HOMES: OnceLock<Mutex<HashSet<PathBuf>>> = OnceLock::new();
static HERMES_GATEWAY_CLIENT: OnceLock<Mutex<Option<ManagedGatewayClient>>> = OnceLock::new();
static HERMES_UPDATE: OnceLock<Mutex<()>> = OnceLock::new();
static HERMES_RUNTIME_STARTUP: OnceLock<Mutex<()>> = OnceLock::new();
static HERMES_SKILLS_READY: OnceLock<Mutex<HashSet<(PathBuf, PathBuf)>>> = OnceLock::new();

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
struct OwnedGatewayProcess {
    child: Child,
    hermes_home: PathBuf,
    hermes_path: PathBuf,
}

fn gateway_process_slot() -> &'static Mutex<Option<OwnedGatewayProcess>> {
    HERMES_GATEWAY_PROCESS.get_or_init(|| Mutex::new(None))
}

fn registered_homes_slot() -> &'static Mutex<HashSet<PathBuf>> {
    HERMES_REGISTERED_HOMES.get_or_init(|| Mutex::new(HashSet::new()))
}

fn register_managed_hermes_home(hermes_home: &Path) {
    crate::hidden_process::register_hermes_home(hermes_home);
    if let Ok(mut homes) = registered_homes_slot().lock() {
        homes.insert(hermes_home.to_path_buf());
    }
}

fn signal_owned_gateway_child(child: &mut Child) {
    if child.try_wait().ok().flatten().is_some() {
        return;
    }
    #[cfg(unix)]
    {
        let _ = crate::hidden_process::command("/bin/kill")
            .args(["-TERM", &child.id().to_string()])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
}

fn finish_stop_owned_gateway_child(child: &mut Child, deadline: Instant) {
    if child.try_wait().ok().flatten().is_some() {
        return;
    }
    #[cfg(unix)]
    {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if !remaining.is_zero() && matches!(child.wait_timeout(remaining), Ok(Some(_))) {
            return;
        }
    }
    #[cfg(not(unix))]
    let _ = deadline;
    terminate_child(child);
}

fn stop_owned_gateway_child(child: &mut Child) {
    signal_owned_gateway_child(child);
    finish_stop_owned_gateway_child(child, Instant::now() + StdDuration::from_secs(2));
}

fn reap_exited_owned_gateway(hermes_home: &Path) {
    let Ok(mut slot) = gateway_process_slot().lock() else { return; };
    if let Some(owned) = slot.as_mut() {
        if owned.hermes_home == hermes_home {
            if matches!(owned.child.wait_timeout(StdDuration::from_secs(2)), Ok(Some(_))) {
                slot.take();
            }
        }
    }
}

#[cfg(target_os = "macos")]
fn gateway_state_ready_for_pid(hermes_home: &Path, pid: u32) -> bool {
    let Ok(bytes) = fs::read(hermes_home.join("gateway_state.json")) else {
        return false;
    };
    let Ok(state) = serde_json::from_slice::<Value>(&bytes) else {
        return false;
    };
    state["pid"].as_u64() == Some(u64::from(pid))
        && matches!(state["gateway_state"].as_str(), Some("running" | "degraded"))
}

/// On macOS, run Hermes' Bot Mode gateway in the foreground as an Avatar-owned
/// child (`hermes --profile default gateway run --quiet`) so Hermes clients
/// attach to it instead of spawning a detached `com.nousresearch.hermes.runtime.*`
/// launchd job that outlives Avatar.
#[cfg(target_os = "macos")]
fn ensure_owned_bot_gateway(paths: &HermesPaths) {
    register_managed_hermes_home(&paths.hermes_home);
    if !paths.hermes_path.is_file() || !paths.hermes_home.join("config.yaml").is_file() {
        return;
    }
    let Ok(mut slot) = gateway_process_slot().lock() else {
        return;
    };
    if let Some(existing) = slot.as_mut() {
        if existing.hermes_home == paths.hermes_home
            && existing.hermes_path == paths.hermes_path
            && existing.child.try_wait().ok().flatten().is_none()
        {
            return;
        }
        if let Some(mut stale) = slot.take() {
            stop_owned_gateway_child(&mut stale.child);
        }
    }
    crate::hermes_host_process::cleanup_hermes_runtime_launchd_jobs(&paths.hermes_home);

    let logs_dir = paths.hermes_home.join("logs");
    let _ = fs::create_dir_all(&logs_dir);
    let log_path = logs_dir.join("gateway-stdio.log");
    let log_file = {
        use std::os::unix::fs::OpenOptionsExt;
        fs::OpenOptions::new()
            .create(true)
            .append(true)
            .mode(0o600)
            .open(&log_path)
            .ok()
    };

    let mut command = crate::hidden_process::command(&paths.hermes_path);
    command
        .args(["--profile", "default", "gateway", "run", "--quiet"])
        .envs(scoped_env(paths))
        .env("ASSISTANT_HERMES_ROOT", &paths.hermes_home)
        .env("HERMES_KANBAN_HOME", &paths.hermes_home)
        .env("FABRIC_SIGNING_KEY_REF", product_identity().fabric_signing_key_ref.as_str())
        .env("FABRIC_DAEMON_TOKEN_SERVICE", product_identity().fabric_token_service.as_str())
        .env("FABRIC_MANAGED_SECRET_DIR", &paths.fabric_secret_dir)
        .env("FABRIC_DATABASE", &paths.fabric_database)
        .stdin(Stdio::null());
    for key in [
        "XPC_SERVICE_NAME",
        "LAUNCHD_SOCKET",
        "HERMES_LAUNCHD_LABEL",
        "HERMES_GATEWAY_EXTERNAL_SUPERVISOR",
        "HERMES_SUPERVISED_CHILD",
        "INVOCATION_ID",
        "JOURNAL_STREAM",
        "NOTIFY_SOCKET",
    ] {
        command.env_remove(key);
    }
    if let Some(file) = log_file {
        if let Ok(stderr) = file.try_clone() {
            command.stdout(Stdio::from(file)).stderr(Stdio::from(stderr));
        } else {
            command.stdout(Stdio::null()).stderr(Stdio::null());
        }
    } else {
        command.stdout(Stdio::null()).stderr(Stdio::null());
    }

    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => {
            eprintln!("[assistant-hermes] could not start foreground gateway: {error}");
            return;
        }
    };
    let pid = child.id();
    let deadline = Instant::now() + StdDuration::from_secs(10);
    while Instant::now() < deadline {
        if gateway_state_ready_for_pid(&paths.hermes_home, pid) {
            break;
        }
        if matches!(child.try_wait(), Ok(Some(_))) {
            return;
        }
        thread::sleep(StdDuration::from_millis(50));
    }
    if matches!(child.try_wait(), Ok(Some(_))) {
        return;
    }
    *slot = Some(OwnedGatewayProcess {
        child,
        hermes_home: paths.hermes_home.clone(),
        hermes_path: paths.hermes_path.clone(),
    });
}

#[cfg(not(target_os = "macos"))]
fn ensure_owned_bot_gateway(paths: &HermesPaths) {
    register_managed_hermes_home(&paths.hermes_home);
}

/// Startup sweep on macOS: remove any stale `<bundle>.hermes-host` KeepAlive
/// LaunchAgent, any stale `com.nousresearch.hermes.runtime.*` launchd jobs for
/// this app's `HERMES_HOME`, and any Avatar-owned `ai.hermes.gateway` service.
#[cfg(desktop)]
pub(crate) fn cleanup_stale_services(app: &tauri::AppHandle) {
    let paths = hermes_paths(app);
    register_managed_hermes_home(&paths.hermes_home);
    #[cfg(target_os = "macos")]
    {
        crate::hermes_host_process::cleanup_stale_host_launch_agent(
            &paths.hermes_home,
            &host_service_label(),
        );
        crate::hermes_host_process::cleanup_hermes_runtime_launchd_jobs(&paths.hermes_home);
        if paths.hermes_path.exists() {
            let _ = remove_installed_gateway_service(&paths);
        }
    }
}

struct HermesManagementServer {
    process: crate::hermes_host_process::HostProcess,
    base_url: String,
    token: String,
    hermes_home: PathBuf,
    active_calls: Arc<AtomicUsize>,
    retirement_committed: bool,
}

struct ManagementLease(Arc<AtomicUsize>);
impl ManagementLease {
    fn new(calls: &Arc<AtomicUsize>) -> Self {
        calls.fetch_add(1, Ordering::AcqRel);
        Self(calls.clone())
    }
}
impl Drop for ManagementLease {
    fn drop(&mut self) { self.0.fetch_sub(1, Ordering::AcqRel); }
}

struct ManagedGatewayClient {
    server_pid: u32,
    client_id: uuid::Uuid,
    client: crate::hermes_gateway::GatewayClient,
    voice_controls: bool,
}

fn harness_slot() -> &'static Mutex<Option<HarnessHandle>> {
    HERMES_HARNESS.get_or_init(|| Mutex::new(None))
}

/// One ACP owner per named Hermes profile, so an agent's sessions live in that
/// profile's home with its SOUL, memory, skills and model.
fn profile_slots() -> &'static Mutex<HashMap<String, HarnessHandle>> {
    HERMES_PROFILES.get_or_init(|| Mutex::new(HashMap::new()))
}

static HERMES_PROFILE_MODELS: OnceLock<Mutex<HashMap<String, String>>> = OnceLock::new();

fn profile_model_slots() -> &'static Mutex<HashMap<String, String>> {
    HERMES_PROFILE_MODELS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn configured_profile_model(name: &str) -> Option<String> {
    profile_model_slots().lock().ok().and_then(|slots| slots.get(name).cloned())
}

fn set_configured_profile_model(name: &str, model_id: String) {
    if let Ok(mut slots) = profile_model_slots().lock() {
        slots.insert(name.to_string(), model_id);
    }
}

fn acp_model_id_for_selection(provider: &str, model: &str) -> String {
    match provider {
        "ollama" => format!("custom:ollama:{model}"),
        "llamacpp" => model.to_string(),
        "cloudflare" => format!("custom:cloudflare:{model}"),
        other if !other.is_empty() => format!("{other}:{model}"),
        _ => model.to_string(),
    }
}

/// `profile/<name>/<hermes session>`: the owning profile travels with the id.
fn profile_session(session_id: &str) -> Option<(&str, &str)> {
    session_id.strip_prefix("profile/")?.split_once('/').filter(|(_, id)| !id.is_empty())
}

/// Hermes' own profile name rule. `default` is the root execution profile;
/// named profiles including `assistant-companion` open through stock Hermes ACP -> Gateway.
fn validate_profile_name(name: &str) -> Result<(), String> {
    let allowed = |c: char| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || c == '_';
    if name.is_empty() || name.len() > 64 || !name.chars().all(allowed) || name.starts_with(['-', '_'])
        || name == "default" {
        return Err("That agent profile cannot be opened.".into());
    }
    Ok(())
}

fn retire_idle_profiles() -> Result<bool, String> {
    let slots = profile_slots().lock().map_err(|e| e.to_string())?;
    if slots.values().any(|handle| handle.active_calls.load(Ordering::Acquire) != 0) { return Ok(false); }
    for handle in slots.values() {
        if !retire_idle_harness(&mut Some(handle.clone()))? { return Ok(false); }
    }
    Ok(true)
}

/// Stop one profile's owner unless it is working. Hermes cannot remove a profile
/// whose files are open, and a new owner reads the saved instructions.
fn retire_profile(name: &str) -> Result<bool, String> {
    if name == "assistant-companion" {
        let mut slot = companion_slot().lock().map_err(|e| e.to_string())?;
        if !retire_idle_harness(&mut slot)? { return Ok(false); }
    }
    let mut slots = profile_slots().lock().map_err(|e| e.to_string())?;
    let Some(handle) = slots.get(name) else { return Ok(true); };
    if handle.active_calls.load(Ordering::Acquire) != 0 { return Ok(false); }
    stop_harness_and_wait(handle)?;
    slots.remove(name);
    Ok(true)
}

fn stop_profiles() {
    let handles = profile_slots().lock().map(|mut slots| slots.drain().map(|(_, handle)| handle).collect::<Vec<_>>());
    for handle in handles.unwrap_or_default() { stop_harness_handle(handle); }
}

fn management_server_slot() -> &'static Mutex<Option<HermesManagementServer>> {
    HERMES_MANAGEMENT_SERVER.get_or_init(|| Mutex::new(None))
}

/// Loopback management address and its session token. The token stays in this process.
pub(crate) fn management_speech_socket() -> Result<(String, String), String> {
    let slot = management_server_slot().lock().map_err(|error| error.to_string())?;
    let server = slot.as_ref().ok_or_else(|| "Hermes management server is unavailable.".to_string())?;
    Ok((server.base_url.clone(), server.token.clone()))
}

// Observe the physical owner: Child::try_wait for app children; authenticated
// native identity and OS ancestry for supervised hosts. A socket alone cannot
// establish exit. Live retirement requires Hermes' committed permit.
fn reap_finished_management_server(
    slot: &mut Option<HermesManagementServer>,
) -> Result<Option<u32>, String> {
    let Some(server) = slot.as_mut() else { return Ok(None); };
    let previous_pid = server.process.id();
    if !server.process.has_exited()? {
        if server.process.id() != previous_pid {
            server.retirement_committed = false;
            return Ok(Some(previous_pid));
        }
        return Ok(None);
    }
    let pid = server.process.id();
    if matches!(server.process, crate::hermes_host_process::HostProcess::Child(_)) {
        crate::hermes_management_process::clear(&server.hermes_home, pid)?;
    }
    slot.take();
    Ok(Some(pid))
}

fn management_server_is_running(slot: &mut Option<HermesManagementServer>) -> Result<bool, String> {
    if let Some(pid) = reap_finished_management_server(slot)? {
        let previous = {
            let mut gateway = gateway_client_slot().lock().map_err(|error| error.to_string())?;
            if gateway.as_ref().is_some_and(|client| client.server_pid == pid) {
                gateway.take()
            } else { None }
        };
        if let Some(previous) = previous { previous.client.stop(); }
    }
    Ok(slot.is_some())
}

fn gateway_client_slot() -> &'static Mutex<Option<ManagedGatewayClient>> {
    HERMES_GATEWAY_CLIENT.get_or_init(|| Mutex::new(None))
}

fn update_slot() -> &'static Mutex<()> {
    HERMES_UPDATE.get_or_init(|| Mutex::new(()))
}

fn runtime_startup_slot() -> &'static Mutex<()> {
    HERMES_RUNTIME_STARTUP.get_or_init(|| Mutex::new(()))
}

pub async fn start_after_setup(app: tauri::AppHandle, selected_model: Option<String>) -> Result<(), String> {
    // Launch rechecks readiness under the native setup owner. Conversation
    // attachment must wait for that owner, rather than lose result recovery
    // because its one initialization attempt raced setup.
    let span = crate::dispatch_trace::span("harness.start", "");
    let _setup_owner = crate::assistant_setup::await_configuration_owner().await;
    span.mark("setup_owner");
    let result = tauri::async_runtime::spawn_blocking(move || start_configured(app, selected_model))
        .await.map_err(|error| error.to_string())?;
    span.mark("configured");
    result
}

pub fn start(app: tauri::AppHandle, selected_model: Option<String>) -> Result<(), String> {
    let _setup_owner = crate::assistant_setup::configuration_owner()?;
    start_configured(app, selected_model)
}

fn start_configured(app: tauri::AppHandle, selected_model: Option<String>) -> Result<(), String> {
    let managed_models = has_managed_profile_models(&hermes_paths(&app));
    let selected_model = if managed_models { None } else { read_companion_binding(&hermes_paths(&app)).and_then(|v| v.get("workerModel").and_then(Value::as_str).map(str::to_string))
        .or_else(|| selected_model.and_then(|value| non_empty(&value).map(str::to_string))) };
    if e2e_enabled() {
        return Ok(());
    }
    let _startup = runtime_startup_slot().lock().map_err(|error| error.to_string())?;
    let paths = prepare_runtime_paths_locked(hermes_paths(&app))?;
    let mut slot = harness_slot().lock().map_err(|error| error.to_string())?;
    let status = status_from_paths(&paths);
    if status.status != "ready" {
        return Err(status.message);
    }
    create_scoped_dirs(&paths)?;
    write_provider_config(&paths, selected_model.as_deref())?;
    ensure_bundled_skills(&paths)?;
    // ACP owns chat execution. Management and voice callers start Hermes'
    // separate management server on demand through their existing entrypoints.
    if slot
        .as_ref()
        .is_some_and(|handle| handle.selected_model == selected_model)
    {
        return Ok(());
    }
    let mut context = HarnessRuntimeContext::for_app(app)?;
    context.selected_model = selected_model.clone();
    if let Some(previous) = slot.take() {
        stop_harness_handle(previous);
    }

    let (commands, receiver) = mpsc::channel();
    let (stopped_sender, stopped_receiver) = mpsc::sync_channel(1);
    let cancellations = Arc::new(Mutex::new(HashMap::new()));
    let permission_decisions = Arc::new(Mutex::new(PermissionMailbox::default()));
    let actor_decisions = Arc::clone(&permission_decisions);
    let actor_cancellations = Arc::clone(&cancellations);
    let active_calls = Arc::new(AtomicUsize::new(0));
    let actor_calls = Arc::clone(&active_calls);
    thread::Builder::new()
        .name("assistant-hermes-acp".into())
        .spawn(move || {
            run_harness_actor(context, paths, receiver, actor_decisions, Arc::clone(&actor_cancellations), Arc::clone(&actor_calls));
            let _ = stopped_sender.send(());
        })
        .map_err(|error| error.to_string())?;
    *slot = Some(HarnessHandle {
        commands,
        cancellations,
        permission_decisions,
        stopped: Arc::new(Mutex::new(stopped_receiver)),
        selected_model,
        active_calls,
    });
    Ok(())
}

pub fn create_session(app: &tauri::AppHandle, cwd: Option<String>, session_id: Option<String>, profile: Option<String>) -> Result<String, String> {
    let _span = crate::dispatch_trace::span("harness.create_session", if session_id.is_some() { "load" } else { "new" });
    if e2e_enabled() {
        return Ok(session_id.unwrap_or_else(|| "e2e-hermes-session".to_string()));
    }
    let companion = session_id.as_deref().is_some_and(|id| id.starts_with("companion:"));
    // A resumed id names its profile; a new session is told which one to open.
    let (profile, session_id) = match session_id.as_deref().and_then(profile_session) {
        Some((name, id)) => (Some(name.to_string()), Some(id.to_string())),
        None => (profile, session_id.map(|id| id.strip_prefix("companion:").unwrap_or(&id).to_string())),
    };
    let handle = match &profile {
        Some(name) => profile_handle(app, name)?,
        None if companion => current_companion_handle(app)?,
        None => current_handle(app)?,
    };
    let (response, result) = mpsc::sync_channel(1);
    handle
        .commands
        .send(HarnessCommand::CreateSession {
            session_id,
            cwd: cwd.map(PathBuf::from),
            response,
        })
        .map_err(|_| "Hermes harness actor stopped.".to_string())?;
    result
        .recv()
        .map_err(|_| "Hermes harness actor did not return a session.".to_string())?
        .map(|id| match &profile {
            Some(name) => format!("profile/{name}/{id}"),
            None if companion => format!("companion:{id}"),
            None => id,
        })
}

/// Shape check for a composer-selected Hermes model reference. The host's
/// TypeScript layer already accepted it from its own catalog; Hermes performs
/// the authoritative provider/credential resolution in `_switch_model`.
pub fn validate_model_override(value: &Value) -> Result<Value, String> {
    let object = value.as_object().ok_or("Invalid model selection.")?;
    let keys: HashSet<&str> = object.keys().map(String::as_str).collect();
    if keys != HashSet::from(["version", "provider", "model", "connectionId"]) || object.get("version") != Some(&json!(1)) {
        return Err("Invalid model selection.".into());
    }
    let text = |key: &str, max: usize, allowed: fn(char) -> bool| -> Result<String, String> {
        let value = object.get(key).and_then(Value::as_str).ok_or("Invalid model selection.")?;
        if value.is_empty() || value.chars().count() > max || !value.chars().all(allowed) {
            return Err("Invalid model selection.".into());
        }
        Ok(value.to_string())
    };
    let slug = |c: char| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.');
    let provider = text("provider", 80, slug)?;
    let connection_id = text("connectionId", 80, slug)?;
    let model = text("model", 160, |c| !c.is_whitespace() && !c.is_control())?;
    Ok(json!({"version": 1, "provider": provider, "model": model, "connectionId": connection_id}))
}

pub fn prompt_session(
    app: &tauri::AppHandle,
    session_id: String,
    cwd: Option<String>,
    input: String,
    request_id: String,
    conversation_persona: Option<String>,
    conversation_context: Option<Value>,
    model_override: Option<Value>,
) -> Result<String, String> {
    if conversation_persona.as_deref().is_some_and(|id| id != "avatar-companion-v1") {
        return Err("Unsupported conversation persona.".into());
    }
    let model_override = model_override.map(|value| validate_model_override(&value)).transpose()?;
    if model_override.is_some() && session_id.starts_with("companion:") {
        return Err("The Assistant conversation uses its configured Hermes conversation model.".into());
    }
    if let Some(reply) = deterministic_e2e_reply_from_env(&input) {
        return Ok(reply);
    }
    let span = crate::dispatch_trace::span("harness.prompt", if session_id.starts_with("companion:") { "companion" } else { "worker" });
    let stored_profile = profile_session(&session_id).map(|(name, id)| (name.to_string(), id.to_string()));
    let started_at = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0.0, |elapsed| elapsed.as_secs_f64());
    let (mut handle, session_id) = match profile_session(&session_id) {
        Some((name, id)) => (profile_handle(app, name)?, id.to_string()),
        None => (
            if session_id.starts_with("companion:") { current_companion_handle(app)? } else { current_handle(app)? },
            session_id.strip_prefix("companion:").unwrap_or(&session_id).to_string(),
        ),
    };
    span.mark("handle");
    let cancellation = Arc::new(AtomicBool::new(false));
    if request_id.trim().is_empty() {
        return Err("Hermes prompt request id is required.".into());
    }
    {
        let mut requests = handle.cancellations.lock().map_err(|error| error.to_string())?;
        if requests.contains_key(&request_id) {
            return Err("Hermes prompt request is already active.".into());
        }
        requests.insert(request_id.clone(), Arc::clone(&cancellation));
    }
    handle.1 = Some(request_id.clone());
    let (response, result) = mpsc::sync_channel(1);
    handle
        .commands
        .send(HarnessCommand::Prompt {
            session_id,
            cwd: cwd.map(PathBuf::from),
            request_id: request_id.clone(),
            input,
            conversation_persona,
            conversation_context,
            model_override,
            cancellation,
            response,
        })
        .map_err(|_| "Hermes harness actor stopped.".to_string())?;
    let outcome = result
        .recv()
        .map_err(|_| "Hermes harness actor did not finish the prompt.".to_string())?;
    drop(handle);
    // The stream is what Hermes showed live; the reply to store is what it settled on.
    let outcome = match (outcome, stored_profile) {
        (Ok(streamed), Some((profile, hermes_session))) if !e2e_enabled() => {
            let settled = tauri::async_runtime::block_on(settled_profile_reply(&profile, &hermes_session, started_at));
            span.mark(match &settled { Ok(Some(_)) => "settled_reply", Ok(None) => "settled_reply_none", Err(reason) => reason });
            Ok(settled.ok().flatten().unwrap_or(streamed))
        }
        (outcome, _) => outcome,
    };
    drop(span);
    // A completed/cancelled prompt is the idle transition for this actor.
    // Apply only a fully prepared candidate; never turn an accepted result
    // into a failed conversation because update activation could not finish.
    let paths = hermes_paths(app);
    if paths.hermes_home.join(HERMES_PENDING_RELEASE_RECORD).exists() {
        match activate_pending_release(&paths) {
            Ok(Some(release)) => emit_progress(app, "hermes-update", "success",
                &format!("Hermes {} is ready.", release.version)),
            Err(_) => emit_progress(app, "hermes-update", "info",
                "The prepared Hermes update will be checked at the next idle opportunity."),
            _ => {},
        }
    }
    outcome
}

/// Hermes' settled final reply for a profile prompt: the newest stored assistant message of the
/// session, read from the dashboard's `GET /api/sessions/{id}/messages` (a read-only stored read).
/// It only uses a management server that is already running: it never starts or refreshes one, and
/// takes neither the setup owner nor the startup gate. `Err` keeps the streamed text.
async fn settled_profile_reply(profile: &str, session_id: &str, started_at: f64) -> Result<Option<String>, &'static str> {
    let (base_url, token, _lease) = {
        let slot = management_server_slot().lock().map_err(|_| "settled_reply_unavailable")?;
        let server = slot.as_ref().ok_or("settled_reply_server_down")?;
        (server.base_url.clone(), server.token.clone(), ManagementLease::new(&server.active_calls))
    };
    fn unavailable<E>(_: E) -> &'static str { "settled_reply_unavailable" }
    let mut url = reqwest::Url::parse(&base_url).map_err(unavailable)?;
    url.path_segments_mut().map_err(|_| "settled_reply_unavailable")?.extend(["api", "sessions", session_id, "messages"]);
    url.query_pairs_mut().append_pair("profile", profile).append_pair("limit", "24")
        .append_pair("order", "latest").append_pair("inline_images", "false");
    let page: Value = reqwest::Client::builder().timeout(StdDuration::from_secs(3)).build().map_err(unavailable)?
        .get(url).bearer_auth(token).send().await.map_err(unavailable)?
        .error_for_status().map_err(unavailable)?.json().await.map_err(unavailable)?;
    Ok(stored_final_reply(&page, started_at))
}

/// The final assistant text of a stored-messages page (oldest first), when Hermes stored it for the
/// prompt that began at `not_before`. A retried attempt it left behind is never the newest message.
fn stored_final_reply(page: &Value, not_before: f64) -> Option<String> {
    for message in page.get("messages")?.as_array()?.iter().rev() {
        let role = message.get("role").and_then(Value::as_str)?;
        if role == "tool" { continue; }
        if role != "assistant" { return None; }
        let text = message.get("content").and_then(Value::as_str).map_or("", str::trim);
        if text.is_empty() { continue; }
        // Stored in the same clock as this host; a message from before this prompt is an earlier turn's reply.
        return message.get("timestamp").and_then(Value::as_f64).is_none_or(|stamp| stamp >= not_before - 2.0)
            .then(|| text.to_string());
    }
    None
}

/// Native conversation transport only. Hermes owns admission, execution and
/// receipt waiting; the existing gateway projects the original reply stream.
pub async fn native_prompt_session(
    app: &tauri::AppHandle, session_id: String, cwd: Option<String>, input: String,
    request_id: String, conversation_id: String,
) -> Result<Value, String> {
    if std::env::var("ASSISTANT_HERMES_NATIVE_CONVERSATION_VERSION").as_deref() != Ok("1")
        || !session_id.starts_with("companion:") {
        return Err("Native companion prompts are unavailable.".into());
    }
    let identity = json!({"version":1,"requestId":request_id,"conversationId":conversation_id});
    let mut prepare = identity.clone();
    prepare["operation"] = json!("prepare");
    prepare["expectedSessionId"] = json!(session_id.strip_prefix("companion:").unwrap());
    if let Some(cwd) = cwd { prepare["cwd"] = json!(cwd); }
    let prepared = native_conversation_request(app, prepare).await?;
    if prepared["status"] != "prepared" {
        return Err("The native companion is still preparing; no input was submitted.".into());
    }
    let mut input_body = identity.clone();
    input_body["operation"] = json!("admit");
    input_body["sessionId"] = prepared["liveSessionId"].clone();
    input_body["text"] = json!(input);
    let admitted = native_conversation_request(app, input_body).await
        .map_err(|error| if error == COMPANION_GATEWAY_UNAVAILABLE { error } else { "NATIVE_CONVERSATION_UNSETTLED".into() })?;
    let mut current = admitted;
    if matches!(current["status"].as_str(), Some("queued" | "claimed")) {
        let mut wait = identity.clone();
        wait["operation"] = json!("wait"); wait["until"] = json!("observable");
        wait["timeoutSeconds"] = json!(120);
        // This wait attaches the author-bound gateway when a cursor exists.
        // A wait expiring does not submit another turn or repeat any effect.
        current = native_conversation_request(app, wait).await
            .map_err(|_| "NATIVE_CONVERSATION_UNSETTLED".to_string())?;
    }
    if matches!(current["status"].as_str(), Some("queued" | "claimed")) {
        let mut reply = identity.clone(); reply["operation"] = json!("reply");
        current = native_conversation_request(app, reply).await
            .map_err(|_| "NATIVE_CONVERSATION_UNSETTLED".to_string())?;
    }
    native_human_terminal(&current, &identity, &session_id)
}

/// Read/wait for the original native receipt. Never prepare, admit or resume.
pub async fn native_observe_human(
    app: &tauri::AppHandle, session_id: String, request_id: String, conversation_id: String,
) -> Result<Value, String> {
    if std::env::var("ASSISTANT_HERMES_NATIVE_CONVERSATION_VERSION").as_deref() != Ok("1")
        || !session_id.starts_with("companion:") || session_id.len() <= 10 {
        return Err("Native companion observation is unavailable.".into());
    }
    let identity = json!({"version":1,"requestId":request_id,"conversationId":conversation_id});
    let mut read=identity.clone(); read["operation"]=json!("read");
    read["expectedSessionId"]=json!(session_id.strip_prefix("companion:").unwrap());
    let mut current=native_conversation_request(app,read.clone()).await
        .map_err(|_| "NATIVE_CONVERSATION_UNSETTLED".to_string())?;
    if matches!(current["status"].as_str(),Some("queued" | "claimed")) {
        read["operation"]=json!("reply");
        current=native_conversation_request(app,read).await
            .map_err(|_| "NATIVE_CONVERSATION_UNSETTLED".to_string())?;
    }
    native_human_terminal(&current,&identity,&session_id)
}

fn native_human_terminal(current: &Value, identity: &Value, session_id: &str) -> Result<Value, String> {
    if current["version"] != 1 || current["requestId"] != identity["requestId"]
        || current["conversationId"] != identity["conversationId"]
        || !matches!(current["status"].as_str(), Some("settled" | "failed" | "cancelled")) {
        return Err("NATIVE_CONVERSATION_UNSETTLED".into());
    }
    Ok(json!({"nativeHumanOutcome":1,"requestId":identity["requestId"],
        "conversationId":identity["conversationId"],"sessionId":session_id,
        "status":current["status"],"reply":current["reply"].as_str().unwrap_or("")}))
}

/// Stop the original admitted input, then await Hermes' own terminal receipt.
/// Interrupt acceptance alone never acknowledges completed cancellation.
pub async fn native_cancel_prompt(
    app: &tauri::AppHandle, session_id: String, request_id: String, conversation_id: String,
) -> Result<Value, String> {
    if std::env::var("ASSISTANT_HERMES_NATIVE_CONVERSATION_VERSION").as_deref() != Ok("1")
        || !session_id.starts_with("companion:") {
        return Err("Native companion cancellation is unavailable.".into());
    }
    let identity = json!({"version":1,"requestId":request_id,"conversationId":conversation_id});
    let mut cancel = identity.clone(); cancel["operation"] = json!("cancel");
    cancel["expectedSessionId"] = json!(session_id.strip_prefix("companion:").unwrap());
    let mut current = native_conversation_request(app, cancel).await?;
    if current["status"] == "interrupt_requested" {
        let mut reply = identity.clone(); reply["operation"] = json!("reply");
        current = native_conversation_request(app, reply).await
            .map_err(|_| "The original turn cancellation was not confirmed. Inspect its current state.".to_string())?;
    }
    let terminal = native_human_terminal(&current, &identity, &session_id)?;
    if terminal["status"] != "cancelled" {
        return Err("The turn ended before cancellation was confirmed. Its actual outcome is preserved.".into());
    }
    Ok(terminal)
}

fn emit_chat_completion_recovery(app: &tauri::AppHandle, result: &Value) {
    // The native adapter exposes one pending projection. A durable transcript
    // ACK advances it, without a timer, repeated prompt or scheduler of our own.
    if let Some(items) = result["chatCompletions"].as_array().filter(|items| items.len() <= 1) {
        for payload in items {
            if let Some(completion) = crate::hermes_gateway::native_companion_completion(&json!({"method":"event",
                "params":{"type":"assistant.completion","session_id":"","payload":payload}})) {
                let _ = app.emit("assistant://harness-event", completion["harnessEvent"].clone());
            }
        }
    }
}

const COMPANION_GATEWAY_UNAVAILABLE: &str = "COMPANION_GATEWAY_UNAVAILABLE";

async fn native_conversation_request(app: &tauri::AppHandle, body: Value) -> Result<Value, String> {
    let operation = match body["operation"].as_str() {
        Some("prepare") => "prepare",
        Some("admit") => "admit",
        Some("wait" | "read" | "reply") => "observe",
        Some("cancel") => "cancel",
        _ => "control",
    };
    let correlation = format!("{:x}", Sha256::digest(body["requestId"].as_str().unwrap_or_default().as_bytes()));
    let started = std::time::Instant::now();
    let result = Box::pin(management_request(app, "POST".into(), "/assistant/native/conversation".into(),
        None, Some(body), None)).await;
    if let Err(error) = &result {
        let code = if error == COMPANION_GATEWAY_UNAVAILABLE { "companion_gateway_unavailable" } else { "native_request_failed" };
        let elapsed_ms = started.elapsed().as_millis() as u64;
        eprintln!("[assistant-hermes-native] operation={operation} code={code} request={} elapsed_ms={}",
            &correlation[..16], elapsed_ms);
        // Keep one bounded record for GUI launches without a console.
        let log = || -> Option<()> {
            let directory = app.path().app_log_dir().ok()?;
            fs::create_dir_all(&directory).ok()?;
            let mut record = tempfile::NamedTempFile::new_in(&directory).ok()?;
            serde_json::to_writer(record.as_file_mut(), &json!({
                "at": chrono::Utc::now().to_rfc3339(), "operation": operation, "code": code,
                "request": &correlation[..16], "elapsedMs": elapsed_ms,
            })).ok()?;
            record.persist(directory.join("last-native-conversation-error.json")).ok()?;
            Some(())
        };
        let _ = log();
    }
    result
}

pub fn cancel_prompt(app: &tauri::AppHandle, request_id: &str) -> Result<(), String> {
    if e2e_enabled() { return Ok(()); }
    if std::env::var("ASSISTANT_HERMES_NATIVE_CONVERSATION_VERSION").as_deref() == Ok("1")
        && std::env::var("ASSISTANT_HERMES_NATIVE_HANDOFF_VERSION").as_deref() == Ok("1") {
        if let Some(delivery) = request_id.strip_prefix("bot:")
            .filter(|key| key.len() == 64 && key.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))) {
            let result = tauri::async_runtime::block_on(management_request(app, "POST".into(), "/assistant/native/work".into(), None,
                Some(json!({"version":1,"operation":"cancel","deliveryId":delivery})), None))?;
            if result["status"] != "cancelled" { return Err("Hermes did not confirm cancellation of the original native task.".into()); }
            return Ok(());
        }
    }
    // Stop this actual owner immediately, before a management RPC can wait on
    // an operational session. A stop request does not release native input.
    let handle = handle_for_request(app, request_id)?;
    let cancellation = handle.cancellations.lock().map_err(|error| error.to_string())?
        .get(request_id).cloned().ok_or_else(|| "Hermes prompt is not active.".to_string())?;
    cancellation.store(true, Ordering::Release);
    drop(handle);
    let native_goal = task_slot().lock().map_err(|e| e.to_string())?.iter().find(|(key, task)| request_id == format!("bot:{key}") || task.handle.cancellations.lock().ok().is_some_and(|entries| entries.contains_key(request_id))).map(|(_, task)| task.goal_delivery_id.clone());
    if let Some(goal) = native_goal {
        // Descendant input stops immediately too. Hermes persists the goal
        // fence; do not report an acknowledged stop if that mutation failed.
        for task in task_slot().lock().map_err(|e| e.to_string())?.values().filter(|task| task.goal_delivery_id == goal) {
            if let Ok(entries) = task.handle.cancellations.lock() { for flag in entries.values() { flag.store(true, Ordering::Release); } }
        }
        let worker = current_handle(app)?;
        let result = extension_request(&worker, "assistant/team/cancel", json!({"goalDeliveryId":goal}))?;
        if result["status"] != "ok" { return Err("Hermes did not confirm the durable goal cancellation. Inspect its current state before resuming.".into()); }
    }
    Ok(())
}

pub(crate) fn bind_guidance_goal(event: &crate::NativeHermesExecution) -> Result<(String, String), String> {
    let key = event.run_id.strip_prefix("bot:").ok_or("This guidance has no managed goal.")?;
    let tasks = task_slot().lock().map_err(|_| "Native goal ownership unavailable.")?;
    let task = tasks.get(key).ok_or("The presented native goal is no longer active.")?;
    if task.profile_id != event.profile_id || task.native_session_id.as_deref() != Some(&event.session_id)
        || !task.handle.cancellations.lock().map_err(|_| "Native execution unavailable.")?.contains_key(&event.run_id) {
        return Err("Guidance does not belong to the native goal owner.".into());
    }
    Ok((task.native_task_id.clone(), task.goal_delivery_id.clone()))
}

/// Called only by the native Avatar composition, with its retained goal binding.
/// The caller cannot select arbitrary task identities or initiate OS input.
pub fn native_guidance_goal_control(app: &tauri::AppHandle, task: &str, delivery: &str, operation: &str) -> Result<Value, String> {
    if std::env::var("ASSISTANT_AVATAR_GUIDANCE_VERSION").as_deref() != Ok("1")
        || !matches!(operation, "read" | "pause" | "resume" | "stop") {
        return Err("Native goal controls are unavailable.".into());
    }
    tauri::async_runtime::block_on(management_request(app, "POST".into(), "/assistant/models/control".into(), None,
        Some(json!({"operation":match operation {"read"=>"goal_status","pause"=>"goal_pause","resume"=>"goal_resume",_=>"goal_stop"},
            "taskId":task,"goalDeliveryId":delivery})), None))
}

pub fn respond_to_permission(
    app: &tauri::AppHandle,
    prompt_request_id: &str,
    request_id: i64,
    decision: HermesPermissionDecision,
) -> Result<(), String> {
    let handle = handle_for_request(app, prompt_request_id)?;
    let result = handle
        .permission_decisions
        .lock()
        .map_err(|error| error.to_string())?
        .decide(prompt_request_id, request_id, decision);
    result
}

pub fn desktop_control(app: &tauri::AppHandle, operation: &str) -> Result<Value, String> {
    if std::env::var("ASSISTANT_AVATAR_GUIDANCE_VERSION").as_deref() != Ok("1")
        || !matches!(operation, "read" | "takeover" | "handback") {
        return Err("Native desktop control is unavailable.".into());
    }
    tauri::async_runtime::block_on(desktop_lease(app, operation))
}

fn lease_projection(lease: &Value, owned: bool) -> Value {
    json!({
        "schemaVersion": 1,
        "supported": true,
        "holder": lease.get("holder").and_then(Value::as_str).unwrap_or("agent"),
        "owned": owned,
        "epoch": lease.get("epoch").and_then(Value::as_i64).unwrap_or(0),
    })
}

async fn desktop_lease(app: &tauri::AppHandle, operation: &str) -> Result<Value, String> {
    let client = gateway_client(app, false)?;
    let profile = json!({"profile": "assistant-companion"});
    let status = client.call("display.status".into(), profile.clone()).await?;
    let lease = status.get("lease").cloned().unwrap_or_else(|| json!({}));
    if operation == "read" {
        let owned = lease.get("holder").and_then(Value::as_str) == Some("human");
        return Ok(lease_projection(&lease, owned));
    }
    if operation == "handback" {
        let released = client.call("display.lease.release".into(), json!({"profile": "assistant-companion", "force": true})).await?;
        let lease = released.get("lease").cloned().unwrap_or(lease);
        return Ok(lease_projection(&lease, false));
    }
    let observed = client.call("display.observe".into(), profile).await?;
    let viewer = observed.get("viewer_id").and_then(Value::as_str).ok_or("Hermes did not mint a desktop viewer.")?;
    let acquired = client.call("display.lease.acquire".into(), json!({"profile": "assistant-companion", "viewer_id": viewer, "reason": "Human control from Avatar"})).await?;
    let lease = acquired.get("lease").cloned().unwrap_or(lease);
    Ok(lease_projection(&lease, lease.get("holder").and_then(Value::as_str) == Some("human")))
}

pub fn memory_control(app: &tauri::AppHandle, request: Value) -> Result<Value, String> {
    if e2e_enabled() {
        return deterministic_e2e_memory_control(request);
    }
    run_memory_bridge(app, request, HERMES_MEMORY_BRIDGE_SOURCE, false)
}

pub(crate) fn device_state_control(app: &tauri::AppHandle, mut request: Value) -> Result<Value, String> {
    if request["kind"] == "capture" { request["deviceId"] = crate::device_identity::load_or_create(app)?.into(); }
    let mut companion = companion_slot().lock().map_err(|e|e.to_string())?;
    let mut harness = harness_slot().lock().map_err(|e|e.to_string())?;
    let tasks = task_slot().lock().map_err(|e|e.to_string())?;
    if request["kind"] == "apply" {
        if tasks.values().any(|t|t.handle.active_calls.load(Ordering::Acquire) != 0)
            || !retire_idle_harness(&mut companion)? || !retire_idle_harness(&mut harness)? || !retire_idle_profiles()? { return Err("Finish active Hermes work before reconciling memory.".into()); }
    }
    run_memory_bridge(app, request, include_str!("hermes_device_state.py"), true)
}

fn run_memory_bridge(app: &tauri::AppHandle, request: Value, source: &str, replica: bool) -> Result<Value, String> {
    let paths = hermes_paths(app);
    let status = status_from_paths(&paths);
    if status.status != "ready" { return Err("Assistant memory is unavailable until Hermes is ready.".into()); }
    write_provider_config(&paths, None)?;
    let request_json = serde_json::to_vec(&request)
        .map_err(|_| "Assistant memory request is invalid.".to_string())?;
    if request_json.len() > if replica { 700*1024 } else { HERMES_MEMORY_BRIDGE_MAX_REQUEST_BYTES } {
        return Err("Assistant memory request is too large.".to_string());
    }

    let memory_home = if !replica && read_companion_binding(&paths).is_some() { paths.hermes_home.join("profiles/assistant-companion") } else { paths.hermes_home.clone() };
    let bridge_dir = memory_home.join("runtime");
    fs::create_dir_all(&bridge_dir)
        .map_err(|_| "Assistant memory bridge is unavailable.".to_string())?;
    let bridge_path = bridge_dir.join(if replica { "assistant-device-state.py" } else { "assistant-memory-bridge.py" });
    if fs::read(&bridge_path).ok().as_deref() != Some(source.as_bytes()) {
        fs::write(&bridge_path, source)
            .map_err(|_| "Assistant memory bridge is unavailable.".to_string())?;
    }

    let python_path = hermes_python_path(&paths);
    if !python_path.exists() {
        return Err("Assistant memory Python runtime is unavailable.".to_string());
    }
    let mut child = hermes_script_command(&paths, source)?
        .envs(scoped_env(&paths))
        .env("HERMES_HOME", &memory_home)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|_| "Assistant memory bridge failed to start.".to_string())?;
    child
        .stdin
        .as_mut()
        .ok_or_else(|| "Assistant memory bridge input is unavailable.".to_string())?
        .write_all(&request_json)
        .map_err(|_| "Assistant memory bridge input failed.".to_string())?;
    drop(child.stdin.take());
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "Assistant memory bridge output is unavailable.".to_string())?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| "Assistant memory bridge diagnostics are unavailable.".to_string())?;
    let stdout_reader = thread::spawn(move || {
        let mut bytes = Vec::new();
        stdout
            .take((HERMES_MEMORY_BRIDGE_MAX_RESPONSE_BYTES + 1) as u64)
            .read_to_end(&mut bytes)
            .map(|_| bytes)
    });
    let stderr_reader = thread::spawn(move || {
        let mut bytes = Vec::new();
        stderr
            .take((HERMES_MEMORY_BRIDGE_MAX_ERROR_BYTES + 1) as u64)
            .read_to_end(&mut bytes)
            .map(|_| bytes)
    });
    let status = match child
        .wait_timeout(HERMES_MEMORY_BRIDGE_TIMEOUT)
        .map_err(|_| "Assistant memory bridge did not complete.".to_string())?
    {
        Some(status) => status,
        None => {
            let _ = child.kill();
            let _ = child.wait();
            let _ = stdout_reader.join();
            let _ = stderr_reader.join();
            return Err("Assistant memory operation timed out.".to_string());
        }
    };
    let stdout = stdout_reader
        .join()
        .map_err(|_| "Assistant memory bridge output failed.".to_string())?
        .map_err(|_| "Assistant memory bridge output failed.".to_string())?;
    let _stderr = stderr_reader
        .join()
        .map_err(|_| "Assistant memory bridge diagnostics failed.".to_string())?
        .map_err(|_| "Assistant memory bridge diagnostics failed.".to_string())?;
    if !status.success() {
        return Err("Hermes could not complete the memory operation.".to_string());
    }
    if stdout.len() > HERMES_MEMORY_BRIDGE_MAX_RESPONSE_BYTES {
        return Err("Hermes memory response is too large.".to_string());
    }
    serde_json::from_slice(&stdout)
        .map_err(|_| "Hermes returned an invalid memory response.".to_string())
}

pub fn stop() {
    // Signal long-lived local servers to begin graceful shutdown in parallel
    // with harness/Fabric teardown so Cmd-Q completes quickly and cleanly.
    if let Ok(mut slot) = gateway_client_slot().lock() {
        if let Some(gateway) = slot.take() {
            gateway.client.stop();
        }
    }
    let mut management = management_server_slot().lock().ok().and_then(|mut slot| slot.take());
    if let Some(server) = management.as_mut() {
        server.process.signal_stop();
    }
    let mut gateway = gateway_process_slot().lock().ok().and_then(|mut slot| slot.take());
    if let Some(owned) = gateway.as_mut() {
        signal_owned_gateway_child(&mut owned.child);
    }
    let deadline = Instant::now() + StdDuration::from_secs(2);

    if let Ok(mut tasks) = task_slot().lock() { for (_, task) in tasks.drain() { stop_harness_handle(task.handle); } }
    stop_profiles();
    if let Ok(mut slot) = companion_slot().lock() {
        if let Some(handle) = slot.take() { stop_harness_handle(handle); }
    }
    if let Ok(mut slot) = harness_slot().lock() {
        if let Some(handle) = slot.take() {
            stop_harness_handle(handle);
        }
    }
    if let Some(mut server) = management {
        server.process.finish_stop(deadline);
        let _ = crate::hermes_management_process::clear(&server.hermes_home, server.process.id());
    }
    if let Some(mut owned) = gateway {
        finish_stop_owned_gateway_child(&mut owned.child, deadline);
    }
    if let Ok(homes) = registered_homes_slot().lock() {
        for home in homes.iter() {
            crate::hermes_host_process::cleanup_hermes_runtime_launchd_jobs(home);
        }
    }
    crate::hidden_process::shutdown();
}

fn stop_harness_handle(handle: HarnessHandle) {
    let _ = stop_harness_and_wait(&handle);
}

fn stop_harness_and_wait(handle: &HarnessHandle) -> Result<(), String> {
    if let Ok(cancellations) = handle.cancellations.lock() {
        for cancellation in cancellations.values() {
            cancellation.store(true, Ordering::SeqCst);
        }
    }
    let _ = handle.commands.send(HarnessCommand::Stop);
    // The actor owns both Hermes ACP and the Fabric daemon. Give it time to
    // reap those children before the desktop process exits or replaces it.
    let stopped = handle.stopped.lock().map_err(|error| error.to_string())?;
    match stopped.recv_timeout(StdDuration::from_secs(5)) {
        Ok(()) => Ok(()),
        Err(mpsc::RecvTimeoutError::Disconnected) => Err("Hermes did not confirm child cleanup; release activation was deferred.".into()),
        Err(mpsc::RecvTimeoutError::Timeout) => Err("Hermes is still stopping; release activation was deferred.".into()),
    }
}

fn retire_idle_harness(slot: &mut Option<HarnessHandle>) -> Result<bool, String> {
    let Some(handle) = slot.as_ref() else { return Ok(true); };
    if handle.active_calls.load(Ordering::Acquire) != 0 { return Ok(false); }
    let (response, completed) = mpsc::sync_channel(1);
    handle.commands.send(HarnessCommand::RetireRuntime { response })
        .map_err(|_| "Hermes actor is unavailable; release activation was deferred.".to_string())?;
    completed.recv_timeout(StdDuration::from_secs(5))
        .map_err(|_| "Hermes did not confirm ACP cleanup; release activation was deferred.".to_string())??;
    // Keep the command actor and independent Fabric runtime available. Its next
    // command selects the active release and loads the same persisted session.
    Ok(true)
}

/// A person's message must not be lost because a start or a background update
/// check briefly owns setup. Everything a conversation and its tasks need waits
/// (bounded) for that owner; other management callers keep failing fast.
/// Settings and automatic local inference reads issued while setup briefly
/// owns configuration wait the same bounded time instead of failing as busy,
/// as do plain reads such as the profile list the app reconciles at launch.
/// Profile writes queue behind that owner too, so a save that overlaps another
/// management call runs as soon as it finishes and nothing has to resend it.
fn management_waits_for_setup(method: &str, path: &str, body: Option<&Value>) -> bool {
    method == "GET" || matches!(path, "/api/plugins/assistant-native-conversation/control"
            | "/api/plugins/assistant-native-conversation/work" | "/api/plugins/assistant-native-conversation/result"
            | "/api/plugins/assistant-native-conversation/voice")
        || path == "/api/plugins/assistant-native-conversation/models"
            && body.is_some_and(|value| matches!(value["operation"].as_str(),
                Some("status" | "profiles_list" | "profile_read" | "role_routing_status"
                    | "profile_model_status" | "profile_model_configure" | "profile_preferences"
                    | "profile_create" | "profile_save" | "profile_delete"
                    | "approvals_read" | "approvals_save" | "bot_chat_history_read" | "bot_approvals_read" | "bot_approval_answer" | "local_runtime_status" | "local_runtime_engine_status" | "local_runtime_job" | "local_runtime_auto_plan"
                    | "strata_status" | "avatar_llama_register"
                    | "local_engines_list" | "local_engine_probe" | "local_engine_register" | "local_engine_remove" | "local_engine_test")))
}

pub async fn management_request(
    app: &tauri::AppHandle,
    method: String,
    path: String,
    profile: Option<String>,
    body: Option<Value>,
    idempotency_key: Option<String>,
) -> Result<Value, String> {
    let route = path.split('?').next().unwrap_or("");
    let op = body.as_ref().and_then(|value| value["operation"].as_str())
        .filter(|op| op.len() <= 48 && op.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-'))
        .unwrap_or("");
    let _span = crate::dispatch_trace::span("management.request", format!("{method} {route} {op}"));
    let path = if matches!(path.as_str(), "/assistant/native/conversation" | "/assistant/native/work" | "/assistant/native/result") {
        if std::env::var("ASSISTANT_HERMES_NATIVE_CONVERSATION_VERSION").as_deref() != Ok("1")
            || method != "POST" || profile.is_some() || idempotency_key.is_some()
            || !body.as_ref().is_some_and(|value| value.is_object() && value.to_string().len() <= 72 * 1024) {
            return Err("Native conversation controls are unavailable or invalid.".into());
        }
        if path == "/assistant/native/result" { "/api/plugins/assistant-native-conversation/result".to_string() }
        else if path == "/assistant/native/work" { "/api/plugins/assistant-native-conversation/work".to_string() }
        else { "/api/plugins/assistant-native-conversation/control".to_string() }
    } else { path };
    let managed_local = path == "/assistant/models/control"
        && body.as_ref().and_then(|value| value["operation"].as_str())
            .is_some_and(|operation| operation.starts_with("local_runtime_"));
    if managed_local && (!product_identity().permits_runtime_installation() || e2e_enabled()) {
        return Ok(json!({"status":"unsupported","reason":"Local model setup requires a native Hermes host."}));
    }
    if path == "/assistant/models/control" {
        if let Some(value) = body.as_ref().filter(|value| {
            matches!(value["operation"].as_str(), Some("profile_save" | "profile_delete"))
                || (value["operation"] == "profile_preferences" && value["apply"] == true)
        }) {
            if let Some(name) = value["profileId"].as_str().map(str::to_string) {
                let requires_idle = value["operation"] != "profile_save";
                if value["operation"] == "profile_preferences" && name != "default" { validate_profile_name(&name)?; }
                let retired = tauri::async_runtime::spawn_blocking(move || retire_profile(&name))
                    .await.map_err(|_| "The profile's Hermes owner could not be stopped.".to_string())??;
                // Saved instructions apply to a working profile's next owner; deletion waits.
                if !retired && requires_idle { return Ok(json!({"status":"busy"})); }
            }
        }
    }
    let path = if path == "/assistant/models/control"
        && std::env::var("ASSISTANT_HERMES_NATIVE_CONVERSATION_VERSION").as_deref() == Ok("1") {
        if method != "POST" || profile.is_some() || idempotency_key.is_some()
            || !body.as_ref().is_some_and(|value| value.is_object() && value.to_string().len() <= 64 * 1024) {
            return Err("Models controls address the configured local Hermes owner only.".into());
        }
        "/api/plugins/assistant-native-conversation/models".to_string()
    } else { path };
    if path == "/assistant/models/control" {
        if method != "POST" || profile.is_some() || idempotency_key.is_some() {
            return Err("Models controls address the configured local Hermes owner only.".into());
        }
        let params = body.unwrap_or_else(|| json!({}));
        if !params.is_object() || params.to_string().len() > 64 * 1024 {
            return Err("Invalid models control payload.".into());
        }
        // This ACP path restarts the harness after changing the chat's model.
        // Reserve the setup owner before the write so the restart cannot lose admission.
        let model_owner = if params["operation"] == "profile_model_configure" {
            Some(crate::assistant_setup::await_runtime_configuration_reader_for(NATIVE_CONVERSATION_SETUP_WAIT).await?)
        } else {
            None
        };
        let app = app.clone();
        return tauri::async_runtime::spawn_blocking(move || {
            let mutating = matches!(params.get("operation").and_then(Value::as_str), Some("configure" | "profile_model_configure" | "connect" | "disconnect" | "oauth_start" | "role_routing_save"));
            if params["operation"] == "goal_resume" {
                // A Pause or process exit never resolves an uncertain OS input.
                // This state belongs to the native admission owner, not Hermes
                // task metadata, a WebView acknowledgement, or receipt age.
                if std::env::var("ASSISTANT_AVATAR_GUIDANCE_VERSION").as_deref() != Ok("1") {
                    return Ok(json!({"status":"unsupported"}));
                }
                let Some(desktop) = app.try_state::<Arc<Mutex<crate::hermes_desktop_admission::DesktopAdmission>>>() else {
                    return Ok(json!({"status":"unavailable","reason":"Desktop admission owner is unavailable."}));
                };
                if desktop.lock().map_err(|e| e.to_string())?.unresolved().is_some() {
                    return Ok(json!({"status":"unavailable","reason":"An input outcome is unresolved. Inspect its receipt and actual state before resuming."}));
                }
            }
            if mutating && task_slot().lock().map_err(|e| e.to_string())?.values().any(|task| task.handle.active_calls.load(Ordering::Acquire) != 0) { return Ok(json!({"status":"busy"})); }
            if mutating && companion_slot().lock().map_err(|e| e.to_string())?.as_ref().is_some_and(|h| h.active_calls.load(Ordering::Acquire) != 0) {
                return Ok(json!({"status":"busy"}));
            }
            let worker = current_handle(&app)?;
            let result = extension_request(&worker, "assistant/models/control", params.clone())?;
            if matches!(params["operation"].as_str(), Some("goal_pause" | "goal_stop")) && result["status"] == "ok" {
                let goal = result["goalDeliveryId"].as_str().unwrap_or("");
                for task in task_slot().lock().map_err(|e| e.to_string())?.values().filter(|task| task.goal_delivery_id == goal) {
                    if let Ok(entries) = task.handle.cancellations.lock() { for flag in entries.values() { flag.store(true, Ordering::Release); } }
                }
            }
            drop(worker);
            if matches!(params["operation"].as_str(), Some("configure" | "profile_model_configure" | "connect" | "disconnect")) && result["status"] == "ok" {
                if let Some(previous) = companion_slot().lock().map_err(|e| e.to_string())?.take() { stop_harness_handle(previous); }
                if let Some(previous) = harness_slot().lock().map_err(|e| e.to_string())?.take() { stop_harness_handle(previous); }
                stop_profiles();
                if let Some(_owner) = model_owner {
                    start_configured(app.clone(), None)?;
                } else {
                    start(app.clone(), None)?;
                }
                crate::ollama_residency::refresh(app);
            }
            Ok(result)
        }).await.map_err(|_| "Hermes models control could not complete.".to_string())?;
    }
    if path.starts_with("/assistant/companion/") {
        if profile.is_some() || idempotency_key.is_some() {
            return Err("Companion controls address the configured local roles only.".into());
        }
        let operation = path.trim_start_matches("/assistant/companion/").to_string();
        if !matches!((method.as_str(), operation.as_str()), ("GET", "status") | ("PUT", "configuration") | ("POST", "session") | ("POST", "admit") | ("POST", "result") | ("POST", "acknowledge_chat_completion")) {
            return Err("Unsupported companion operation.".into());
        }
        let params = body.unwrap_or_else(|| json!({}));
        if params.to_string().len() > 16 * 1024 || !params.is_object() {
            return Err("Companion configuration is too large or invalid.".into());
        }
        if operation == "result" {
            if std::env::var("ASSISTANT_HERMES_NATIVE_CONVERSATION_VERSION").as_deref() != Ok("1")
                || std::env::var("ASSISTANT_HERMES_NATIVE_HANDOFF_VERSION").as_deref() != Ok("1") {
                return Err("Native companion result delivery is unavailable.".into());
            }
            if params.as_object().is_none_or(|p| p.len() != 4) {
                return Err("Invalid native result product correlation.".into());
            }
            let mut acknowledgement = params.clone();
            acknowledgement["version"] = json!(1); acknowledgement["operation"] = json!("deliver");
            let result = Box::pin(management_request(app, "POST".into(), "/assistant/native/result".into(), None,
                Some(acknowledgement), None)).await?;
            if !matches!(result["status"].as_str(), Some("queued" | "claimed" | "settled")) {
                return Err("Native companion result outcome remains inspectable.".into());
            }
            return Ok(json!({"status":"ok"}));
        }
        if operation == "acknowledge_chat_completion"
            && std::env::var("ASSISTANT_HERMES_NATIVE_CONVERSATION_VERSION").as_deref() == Ok("1") {
            let result = native_conversation_request(app, json!({"version":1,"operation":"completion_ack",
                "requestId":"chat-completion","conversationId":params["conversationId"],"deliveryId":params["deliveryId"]})).await?;
            emit_chat_completion_recovery(app, &result);
            return Ok(result);
        }
        if operation == "session" && std::env::var("ASSISTANT_HERMES_NATIVE_CONVERSATION_VERSION").as_deref() == Ok("1") {
            // Retire only our idle legacy owner, using its existing native
            // retirement acknowledgement. Never displace an external writer.
            {
                let _startup = runtime_startup_slot().lock().map_err(|e| e.to_string())?;
                let mut slot = companion_slot().lock().map_err(|e| e.to_string())?;
                if !retire_idle_harness(&mut slot)? { return Ok(json!({"status":"busy"})); }
            }
            let conversation = params["conversationId"].as_str().ok_or("The original conversation identity is required.")?;
            let mut native = json!({"version":1,"operation":"prepare","requestId":"prepare","conversationId":conversation});
            if let Some(cwd) = params.get("cwd") { native["cwd"] = cwd.clone(); }
            if let Some(expected) = params.get("expectedSessionId") { native["expectedSessionId"] = expected.clone(); }
            let mut result = native_conversation_request(app, native).await?;
            if result["status"] == "prepared" {
                // Native attachment returned only saved, originally admitted
                // outcomes. Restore presentation, never a prompt or a task.
                let recoveries = result.get("workRecovery").and_then(Value::as_array)
                    .filter(|items| items.len() <= 64).cloned().unwrap_or_default();
                if !recoveries.is_empty() {
                    let client = conversation_gateway_client(app).await?;
                    client.call("ping".into(), json!({})).await?;
                    let server_pid = management_server_slot().lock().map_err(|e| e.to_string())?
                        .as_ref().ok_or("Native result owner unavailable.")?.process.id();
                    for recovery in recoveries {
                        if recovery["result"]["status"] == "running" {
                            client.observe_native_work(recovery["subscription"].clone()).await?;
                            continue;
                        }
                        if let Some(event) = project_native_work_result(app, server_pid,
                            &recovery["subscription"], &recovery["result"]).await {
                            let _ = app.emit("assistant://harness-event", event);
                            if let Some(completion) = recovery.get("completion").and_then(|payload|
                                crate::hermes_gateway::native_companion_completion(&json!({"method":"event",
                                    "params":{"type":"assistant.completion","session_id":"","payload":payload}}))) {
                                let _ = app.emit("assistant://harness-event", completion["harnessEvent"].clone());
                            }
                        }
                    }
                }
            }
            if result["status"] == "prepared" { emit_chat_completion_recovery(app, &result); }
            result["status"] = json!(if result["status"] == "prepared" { "ok" } else { "busy" });
            if let Some(id) = result["sessionId"].as_str().map(str::to_string) {
                result["sessionId"] = json!(format!("companion:{id}"));
            }
            return Ok(result);
        }
        if operation == "admit"
            && std::env::var("ASSISTANT_HERMES_NATIVE_CONVERSATION_VERSION").as_deref() == Ok("1")
            && std::env::var("ASSISTANT_HERMES_NATIVE_HANDOFF_VERSION").as_deref() == Ok("1") {
            if params.as_object().is_none_or(|p| p.len() != 4) {
                return Err("Native task admission has an invalid product correlation.".into());
            }
            let mut admission = params.clone(); admission["version"] = json!(1); admission["operation"] = json!("admit");
            let attached = Box::pin(management_request(app, "POST".into(), "/assistant/native/work".into(), None,
                Some(admission), None)).await?;
            if !matches!(attached["status"].as_str(), Some("attached" | "running")) {
                return Err("Native task owner was not attached; its original receipt remains inspectable.".into());
            }
            // management_request waits for approval observation acknowledgement
            // before permitting this once-only native start. No ACP worker or
            // application task executor is created in this migration.
            let started = Box::pin(management_request(app, "POST".into(), "/assistant/native/work".into(), None,
                Some(json!({"version":1,"operation":"start","deliveryId":params["deliveryId"]})), None)).await?;
            if started["status"] != "running" { return Err("Hermes did not confirm native task execution.".into()); }
            return Ok(json!({"status":"ok"}));
        }
        if operation == "status"
            && std::env::var("ASSISTANT_HERMES_NATIVE_CONVERSATION_VERSION").as_deref() == Ok("1") {
            if let Some(mut binding) = read_companion_binding(&hermes_paths(app)) {
                // Native configuration and conversation admission do not depend
                // on the legacy ACP mailbox. Probe the serving version-qualified
                // owner without creating a session or requesting inference.
                let probe = native_conversation_request(app, json!({"version":1,"operation":"read",
                    "requestId":uuid::Uuid::new_v4().to_string(),"conversationId":"companion-capability-check"})).await?;
                if probe["status"] != "absent" {
                    return Err("Native conversation capability could not be verified.".into());
                }
                binding["status"] = json!("ok");
                binding["capability"] = json!({"version":1,"nativeConversation":1,
                    "profileMessaging":false,"isolatedModels":false,"localWorkerOnly":true});
                return Ok(binding);
            }
        }
        let app = app.clone();
        return tauri::async_runtime::spawn_blocking(move || {
            if operation == "configuration" && companion_slot().lock().map_err(|e| e.to_string())?
                .as_ref().is_some_and(|h| h.active_calls.load(Ordering::Acquire) != 0) {
                return Ok(json!({"status":"busy"}));
            }
            let worker = current_handle(&app)?;
            if operation == "session" {
                let attached = extension_request(&worker, "assistant/companion/session", params.clone())?;
                if attached.get("status").and_then(Value::as_str) != Some("ok") { return Ok(attached); }
                drop(worker);
                let companion = current_companion_handle(&app)?;
                let mut result = extension_request(&companion, "assistant/companion/session", params)?;
                if let Some(id) = result.get("sessionId").and_then(Value::as_str).map(str::to_string) {
                    result["sessionId"] = json!(format!("companion:{id}"));
                }
                return Ok(result);
            }
            let rpc = match operation.as_str() { "status" => "read", "configuration" => "configure", _ => "admit" };
            let mut result = extension_request(&worker, &format!("assistant/companion/{rpc}"), params.clone())?;
            if operation == "admit" && result["status"] == "ok" && result.get("task").is_some() {
                let task = result["task"].clone();
                let attempt = (|| -> Result<Value, String> {
                    let dedicated = create_task_handle(&app, task.clone())?;
                    let prepared = extension_request(&dedicated, "assistant/team/prepare", json!({}))?;
                    if prepared["status"] == "ok" {
                        let session = prepared["sessionId"].as_str().ok_or("Native task session is missing.")?;
                        let mut tasks = task_slot().lock().map_err(|_| "Native task ownership unavailable.")?;
                        let task = tasks.get_mut(params["deliveryId"].as_str().ok_or("Task delivery is missing.")?)
                            .ok_or("Native task owner retired during preparation.")?;
                        task.native_session_id = Some(session.to_owned());
                    }
                    if prepared["status"] != "ok" { return Ok(prepared); }
                    let attached = extension_request(&worker, "assistant/team/attach", json!({"deliveryId":params["deliveryId"],"pid":prepared["pid"],"nativeSessionId":prepared["sessionId"]}))?;
                    if attached["status"] != "ok" { return Ok(attached); }
                    extension_request(&dedicated, "assistant/team/run", json!({}))
                })();
                if !attempt.as_ref().is_ok_and(|value| value["status"] == "ok") {
                    // A failed preparation/admission cannot leave a CLI fallback,
                    // orphan process, or automatic retry of uncertain effects.
                    let key = params["deliveryId"].as_str().unwrap_or("");
                    let removed = task_slot().lock().map_err(|e| e.to_string())?.remove(key);
                    if let Some(task) = removed { stop_harness_handle(task.handle); }
                    let _ = extension_request(&worker, "assistant/team/reject", json!({"deliveryId":key}));
                }
                return attempt;
            }
            if operation == "configuration" && params.get("enabled").and_then(Value::as_bool) == Some(false)
                && result.get("status").and_then(Value::as_str) == Some("unsupported") {
                // Rollback is an Assistant-owned flag, independent of a new
                // Hermes release supporting the previous private adapter contract.
                if let Some(mut binding) = read_companion_binding(&hermes_paths(&app)) {
                    binding["enabled"] = json!(false); binding["checkIns"]["enabled"] = json!(false);
                    let path = hermes_paths(&app).hermes_home.join("runtime/assistant-companion.json");
                    let temporary = path.with_extension(format!("{}.tmp", uuid::Uuid::new_v4()));
                    fs::write(&temporary, serde_json::to_vec(&binding).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
                    #[cfg(unix)] { use std::os::unix::fs::PermissionsExt; fs::set_permissions(&temporary, fs::Permissions::from_mode(0o600)).map_err(|e| e.to_string())?; }
                    fs::rename(temporary, path).map_err(|e| e.to_string())?;
                    result = binding; result["status"] = json!("ok");
                }
            }
            if operation == "status" && result.get("status").and_then(Value::as_str) == Some("unsupported") {
                if let Some(binding) = read_companion_binding(&hermes_paths(&app)) { result["enabled"] = binding["enabled"].clone(); }
            }
            drop(worker);
            if operation == "configuration" && result.get("status").and_then(Value::as_str) == Some("ok") {
                if let Some(previous) = companion_slot().lock().map_err(|e| e.to_string())?.take() { stop_harness_handle(previous); }
                // The ordinary picker controls the worker; it cannot change the companion.
                start(app, None)?;
            }
            Ok(result)
        }).await.map_err(|_| "Companion operation could not complete.".to_string())?;
    }
    // Assistant-local extension carried by the existing management IPC. It
    // never reaches the stock HTTP server or accepts a profile/path target.
    if path == "/assistant/persona" {
        if profile.is_some() || idempotency_key.is_some() { return Err("Persona targets the shared default profile.".into()); }
        let params = match method.as_str() {
            "GET" if body.is_none() => json!({}),
            "PUT" => {
                let value = body.ok_or("Persona replacement is missing.")?;
                let object = value.as_object().ok_or("Persona replacement is invalid.")?;
                if object.len() != 2 || !object.get("expectedRevision").and_then(Value::as_str).is_some_and(|s| s.len() == 71 && s.starts_with("sha256:"))
                    || !object.get("content").and_then(Value::as_str).is_some_and(|s| s.len() <= 65536) {
                    return Err("Persona replacement is invalid.".into());
                }
                value
            }
            _ => return Err("Persona operation is unsupported.".into()),
        };
        let handle = current_handle(app)?;
        let (response, result) = mpsc::sync_channel(1);
        handle.commands.send(HarnessCommand::Extension { method: if method == "GET" { "_assistant/persona/read" } else { "_assistant/persona/replace" }.into(), params, response })
            .map_err(|_| "Hermes harness actor stopped.")?;
        return tauri::async_runtime::spawn_blocking(move || {
            let _lease = handle;
            result.recv().map_err(|_| "Hermes persona response unavailable.".to_string())?
        }).await.map_err(|_| "Hermes persona response unavailable.".to_string())?;
    }
    validate_management_request(&method, &path, profile.as_deref())?;
    validate_management_body(&method, &path, profile.as_deref(), body.as_ref())?;
    validate_idempotency_key(idempotency_key.as_deref())?;
    if e2e_enabled() {
        return deterministic_e2e_management_request(
            &method,
            &path,
            profile.as_deref(),
            body,
            idempotency_key.as_deref(),
        );
    }
    let configuration = if management_waits_for_setup(&method, &path, body.as_ref()) {
        crate::assistant_setup::await_runtime_configuration_reader_for(NATIVE_CONVERSATION_SETUP_WAIT).await?
    } else {
        crate::assistant_setup::runtime_configuration_reader()?
    };
    let (base_url, token, _lease) = {
        // UI status reads can launch Hermes too. Reserve setup admission only
        // until the generation lease is installed; holding it over HTTP would
        // block recursive management calls and human-decision delivery.
        let _configuration = configuration;
        let _startup = runtime_startup_slot().lock().map_err(|error| error.to_string())?;
        let paths = prepare_runtime_paths_locked(hermes_paths(app))?;
        ensure_management_server(&paths)?;
        let slot = management_server_slot()
            .lock()
            .map_err(|error| error.to_string())?;
        let server = slot
            .as_ref()
            .ok_or_else(|| "Hermes management server is unavailable.".to_string())?;
        (server.base_url.clone(), server.token.clone(), ManagementLease::new(&server.active_calls))
    };
    // Hermes owns the bounded receipt wait. Allow its response to arrive after
    // that budget; a transport timeout must never resubmit the admitted input.
    let timeout = if path == "/api/plugins/assistant-native-conversation/control"
        && body.as_ref().is_some_and(|value| value["operation"] == "wait") {
        let seconds = body.as_ref().and_then(|value| value["timeoutSeconds"].as_f64())
            .filter(|value| value.is_finite() && (0.0..=120.0).contains(value))
            .ok_or("Invalid native conversation wait budget.")?;
        StdDuration::from_secs_f64(seconds + 30.0)
    } else if (managed_local && body.as_ref().is_some_and(|value| matches!(value["operation"].as_str(), Some("local_runtime_select" | "local_runtime_select_profile" | "local_runtime_auto_apply" | "local_runtime_update_engine"))))
        || (path == "/api/plugins/assistant-native-conversation/models" && body.as_ref().is_some_and(|value|
            value["operation"] == "profile_model_configure" && value["connectionId"] == "llamacpp")) {
        StdDuration::from_secs(300) // Native router startup plus bounded inference validation, or Hermes' engine pin.
    } else if path == "/api/plugins/assistant-native-conversation/models"
        && body.as_ref().is_some_and(|value| value["operation"].as_str() == Some("role_execute")) {
        StdDuration::from_secs(180) // Long-context 256K role execution turn.
    } else if matches!(path.as_str(), "/api/plugins/assistant-native-conversation/voice" | "/api/plugins/assistant-native-conversation/discord-voice") {
        StdDuration::from_secs(600) // First local Whisper model acquisition; no app-side retries.
    } else { StdDuration::from_secs(30) };
    let apply_timeout = !(path == "/api/plugins/assistant-native-conversation/control"
        && body.as_ref().is_some_and(|value| value["operation"] == "reply"));
    // Reuse one pooled loopback HTTP client instead of creating a new client
    // and TCP connection on every 125-250 ms voice audio frame.
    static MANAGEMENT_HTTP: std::sync::OnceLock<Result<reqwest::Client, String>> = std::sync::OnceLock::new();
    let client = MANAGEMENT_HTTP.get_or_init(|| {
        reqwest::Client::builder()
            .connect_timeout(StdDuration::from_secs(30))
            .pool_idle_timeout(StdDuration::from_secs(90))
            .build()
            .map_err(|error| error.to_string())
    }).as_ref().map_err(Clone::clone)?;
    let mut url = reqwest::Url::parse(&format!("{base_url}{path}"))
        .map_err(|_| "Hermes management path is invalid.".to_string())?;
    if let Some(profile) = profile {
        url.query_pairs_mut().append_pair("profile", &profile);
    }
    let parsed_method = reqwest::Method::from_bytes(method.as_bytes())
        .map_err(|_| "Hermes management method is invalid.".to_string())?;
    if path == "/api/plugins/assistant-native-conversation/work"
        && body.as_ref().and_then(|v| v.get("operation")).and_then(Value::as_str) == Some("answer") {
        // A saved decision can outlive the observation socket. Recover only
        // its original native admission before releasing the waiting tool;
        // an HTTP answer alone cannot restore delivery of the final result.
        // Attach never submits a prompt, creates a task or repeats an effect.
        let attached: Value = client.post(url.clone()).timeout(timeout).bearer_auth(&token)
            .json(&json!({"version":1,"operation":"attach","deliveryId":body.as_ref().unwrap()["deliveryId"]}))
            .send().await.map_err(|_| "Native approval observation could not be restored.".to_string())?
            .error_for_status().map_err(|_| "Native approval observation was not confirmed.".to_string())?
            .json().await.map_err(|_| "Native approval observation was invalid.".to_string())?;
        if attached["status"] != "running" {
            // Unknown, cancelled and completed tasks cannot license a new
            // permission answer. A missing request is never confirmation.
            return Err("The original native approval owner is no longer waiting.".into());
        }
        conversation_gateway_client(app).await?.observe_native_work(attached["subscription"].clone()).await?;
    }
    let mut last_error = None;
    for _ in 0..150 {
        let mut request = client
            .request(parsed_method.clone(), url.clone())
            .bearer_auth(&token);
        if apply_timeout {
            request = request.timeout(timeout);
        }
        if let Some(value) = body.as_ref() {
            request = request.json(value);
        }
        if let Some(value) = idempotency_key.as_deref() {
            request = request.header("Idempotency-Key", value);
        }
        if path == "/api/plugins/assistant-native-conversation/work"
            && body.as_ref().and_then(|v| v.get("operation")).and_then(Value::as_str) == Some("artifact") {
            // Native task/run admission and attachment containment remain in
            // Hermes. Binary report bytes never pass through the WebView; only
            // this verified content-addressed reference reaches product UI.
            let directory = app.path().app_local_data_dir()
                .map_err(|_| "Report storage is unavailable.")?.join("tool-result-reports");
            let report = crate::hermes_reports::receive_native_attachment(request, &directory).await?;
            return Ok(json!({"resultReports": [report]}));
        }
        match request.send().await {
            Ok(response) => {
                let status = response.status();
                let bytes = response.bytes().await.map_err(|error| error.to_string())?;
                if !status.is_success() {
                    if path == "/api/plugins/assistant-native-conversation/control" {
                        if status == reqwest::StatusCode::CONFLICT && bytes.len() <= 512
                            && serde_json::from_slice::<Value>(&bytes).is_ok_and(|value|
                                value["detail"]["code"] == "companion_gateway_unavailable") {
                            return Err(COMPANION_GATEWAY_UNAVAILABLE.into());
                        }
                        return Err(format!("Hermes native conversation request failed ({status})."));
                    }
                    let detail = String::from_utf8_lossy(&bytes);
                    return Err(format!(
                        "Hermes management request failed ({status}): {}",
                        detail.chars().take(512).collect::<String>()
                    ));
                }
                if bytes.is_empty() {
                    return Ok(Value::Null);
                }
                let mut result: Value = serde_json::from_slice(&bytes)
                    .map_err(|_| "Hermes management response was not valid JSON.".to_string())?;
                if path == "/api/plugins/assistant-native-conversation/models" && op == "bot_chat_history_read" {
                    let documents = app.path().document_dir().ok();
                    let directory = app.path().app_local_data_dir().ok().map(|path| path.join("tool-result-reports"));
                    crate::hermes_reports::attach_bot_reports(&mut result, documents.as_deref(), directory.as_deref());
                }
                if path == "/api/plugins/assistant-native-conversation/work"
                    && matches!(body.as_ref().and_then(|v| v.get("operation")).and_then(Value::as_str), Some("attach" | "admit"))
                    && matches!(result["status"].as_str(), Some("attached" | "running" | "paused" | "ready_to_finish")) {
                    // The native API has committed this task's exact admission.
                    // Subscribe to its existing session without running a turn.
                    conversation_gateway_client(app).await?.observe_native_work(result["subscription"].clone()).await?;
                }
                if path == "/api/plugins/assistant-native-conversation/control"
                    && matches!(body.as_ref().and_then(|v| v["operation"].as_str()), Some("read" | "admit" | "wait"))
                    && result["status"] == "claimed" && result.get("streamCursor").is_some() {
                    // Receipt inspection must remain possible when streaming
                    // is unavailable. Never turn an admitted native input into
                    // a failed submission or replay it to repair observation.
                    let observation = match conversation_gateway_client(app).await {
                        Ok(client) => client.observe_native_conversation(result.clone()).await,
                        Err(error) => Err(error),
                    };
                    result["streamObservation"] = json!({"status":if observation.is_ok() {"observing"} else {"unavailable"}});
                }
                if path == "/api/plugins/assistant-native-conversation/work"
                    && result["status"] == "cancelled"
                    && body.as_ref().and_then(|v| v.get("operation")).and_then(Value::as_str) == Some("cancel") {
                    if let Some(delivery) = result["deliveryId"].as_str() {
                        let client = gateway_client_slot().lock().map_err(|error| error.to_string())?
                            .as_ref().map(|owner| owner.client.clone());
                        if let Some(client) = client {
                            // A closed observation socket cannot undo a native
                            // terminal outcome; its bindings are already gone.
                            let _ = client.stop_observing_work(delivery.to_owned()).await;
                        }
                    }
                }
                if path == "/api/plugins/assistant-native-conversation/models"
                    && result["status"] == "ok"
                    && body.as_ref().and_then(|v| v.get("operation")).and_then(Value::as_str) == Some("profile_model_configure") {
                    if let Some(profile_id) = body.as_ref().and_then(|v| v.get("profileId")).and_then(Value::as_str) {
                        let provider = result.pointer("/modelStatus/selection/connectionId")
                            .or_else(|| result.pointer("/modelStatus/provider"))
                            .or_else(|| body.as_ref().and_then(|v| v.get("connectionId")))
                            .and_then(Value::as_str)
                            .unwrap_or("");
                        let model = result.pointer("/modelStatus/selection/model")
                            .or_else(|| result.pointer("/modelStatus/selectedModel"))
                            .or_else(|| body.as_ref().and_then(|v| v.get("model")))
                            .and_then(Value::as_str);
                        if let Some(model) = model.filter(|m| !m.is_empty()) {
                            set_configured_profile_model(profile_id, acp_model_id_for_selection(provider, model));
                        }
                    }
                }
                if result["status"] == "ok"
                    && path == "/api/plugins/assistant-native-conversation/models"
                    && matches!(op, "profile_model_configure" | "configure" | "disconnect" | "local_runtime_select" | "local_runtime_select_profile" | "local_runtime_auto_apply") {
                    crate::ollama_residency::refresh(app.clone());
                }
                return Ok(result);
            }
            Err(error) if error.is_connect() => {
                last_error = Some(error.to_string());
                tokio::time::sleep(StdDuration::from_millis(100)).await;
            }
            Err(error) => return Err(error.to_string()),
        }
    }
    Err(format!(
        "Hermes management server did not become ready: {}",
        last_error.unwrap_or_else(|| "unknown error".to_string())
    ))
}

/// Read-only Hermes TUI Gateway probes. The per-server session token never
/// enters the WebView, and the caller cannot submit arbitrary gateway RPCs.
pub async fn gateway_probe(
    app: &tauri::AppHandle,
    method: String,
    params: Value,
) -> Result<Value, String> {
    validate_gateway_probe(&method, &params)?;
    validate_gateway_launch_profile(&params)?;
    if e2e_enabled() {
        return Err("Hermes Gateway probes are unavailable in deterministic tests.".into());
    }
    gateway_client(app, false)?.call(method, params).await
}

/// Mutating Hermes Gateway actions stay on the native owner and use a closed
/// allowlist. In particular, the WebView cannot feed raw audio or issue an
/// arbitrary JSON-RPC method with the Gateway bearer token.
pub async fn gateway_control(
    app: &tauri::AppHandle,
    method: String,
    params: Value,
) -> Result<Value, String> {
    if method == "voice.session" {
        validate_native_voice_control(&params)?;
        if e2e_enabled() || std::env::var("ASSISTANT_HERMES_NATIVE_CONVERSATION_VERSION").as_deref() != Ok("1") {
            return Err("Native voice requires the live native conversation host.".into());
        }
        // Start errors are tagged by step (voice_unavailable, speech_models,
        // hermes) so the host can name the failed step to a remote caller
        // without forwarding paths or native error text.
        let start = params["action"] == "start";
        if start {
            let model: crate::local_tts::VoiceModel = serde_json::from_value(params["model"].clone())
                .map_err(|_| "voice_unavailable: Choose OmniVoice or Pocket TTS.".to_string())?;
            // A call made while the app is still settling waits, as a message does.
            drop(crate::assistant_setup::await_runtime_configuration_reader_for(NATIVE_CONVERSATION_SETUP_WAIT).await?);
            let voice_app = app.clone();
            tauri::async_runtime::spawn_blocking(move || crate::local_tts::prepare(&voice_app, model))
                .await.map_err(|_| "voice_unavailable: Voice preparation stopped.".to_string())?
                .map_err(|error| format!("voice_unavailable: {error}"))?;
            if !e2e_enabled() {
                assistant_local_speech::voice_call::install(app.clone())
                    .await
                    .map_err(|error| format!("speech_models: {error}"))?;
            }
            // Subscribe before recording: the first listening/transcript event may
            // precede the HTTP result. No raw host URL or credentials enter the UI.
            let owner = crate::assistant_setup::await_runtime_configuration_reader_for(NATIVE_CONVERSATION_SETUP_WAIT).await?;
            gateway_client_owned(app, true, owner)?.call("voice.toggle".into(),
                json!({"action":"status","profile":"default"})).await
                .map_err(|error| format!("hermes: {error}"))?;
        }
        let mut body = params.clone();
        body.as_object_mut().unwrap().remove("model");
        let result = management_request(app, "POST".into(),
            "/api/plugins/assistant-native-conversation/voice".into(), None, Some(body), None).await;
        return if start { result.map_err(|error| format!("hermes: {error}")) } else { result };
    }
    validate_gateway_control(&method, &params)?;
    validate_gateway_launch_profile(&params)?;
    if e2e_enabled() {
        return Err("Hermes Gateway controls are unavailable in deterministic tests.".into());
    }
    let client = gateway_client(app, true)?;
    if method == "voice.toggle" && params["action"] == "on" {
        let status = client
            .call(
                "voice.toggle".into(),
                json!({"action":"status","profile":params["profile"]}),
            )
            .await?;
        if status["available"] != true {
            return Err(status["details"]
                .as_str()
                .unwrap_or("Hermes voice is unavailable on this host.")
                .to_string());
        }
    }
    if method == "wake.start" {
        let status = client
            .call(
                "wake.status".into(),
                json!({"surface":"gui","profile":params["profile"]}),
            )
            .await?;
        if params["persist"] == false && status["enabled"] != true {
            return Err("Wake word is not enabled in Hermes.".into());
        }
        if status["available"] != true || status["capture"] != "local" {
            return Err(status["hint"]
                .as_str()
                .filter(|hint| !hint.is_empty())
                .unwrap_or("Hermes requires a local microphone for wake word on this host.")
                .to_string());
        }
    }
    let result = client.call(method.clone(), params.clone()).await?;
    if method == "voice.record" && params["action"] == "start" && result["status"] != "recording" {
        return Err(result["reason"]
            .as_str()
            .unwrap_or("Hermes could not start recording.")
            .to_string());
    }
    if method == "wake.start" {
        if result["started"] != true || result["capture"] != "local" {
            if result["started"] == true {
                let _ = client
                    .call(
                        "wake.stop".into(),
                        json!({"persist":true,"profile":params["profile"]}),
                    )
                    .await;
            }
            return Err(result["hint"]
                .as_str()
                .filter(|hint| !hint.is_empty())
                .or_else(|| result["reason"].as_str())
                .unwrap_or("Hermes did not start wake detection.")
                .to_string());
        }
    }
    Ok(result)
}

async fn project_native_work_result(app: &tauri::AppHandle, server_pid: u32, subscription: &Value, result: &Value) -> Option<Value> {
    let mut event = crate::hermes_gateway::native_work_result(subscription, result)?;
    if result["status"] == "completed" {
        let connection = management_server_slot().lock().ok().and_then(|slot|
            slot.as_ref().filter(|server| server.process.id() == server_pid)
                .map(|server| (server.base_url.clone(), server.token.clone(), ManagementLease::new(&server.active_calls))));
        let imported = async {
            let (base, token, _lease) = connection.ok_or("The native report owner is unavailable.")?;
            let http = reqwest::Client::builder().timeout(StdDuration::from_secs(30)).build()
                .map_err(|_| "The native report transport is unavailable.")?;
            let directory = app.path().app_local_data_dir()
                .map_err(|_| "Report storage is unavailable.")?.join("tool-result-reports");
            crate::hermes_reports::attach_native_reports(&mut event, &result,
                http.post(format!("{base}/api/plugins/assistant-native-conversation/work")).bearer_auth(token),
                &directory).await
        }.await;
        if imported.is_err() {
            // A presentation failure does not repeat the task or
            // invent a report link. Preserve the actual work outcome.
            event["payload"]["kind"] = json!("tool_call_update");
            event["payload"]["event"] = json!({"sessionUpdate":"tool_call_update",
                "toolCallId":format!("native-report:{}",result["deliveryId"].as_str().unwrap_or("")),
                "title":"Report delivery","status":"failed",
                "content":[{"type":"content","content":{"type":"text",
                    "text":"The work finished, but its report could not be verified for delivery."}}]});
        }
    }
    Some(event)
}

/// The gateway a conversation observes through: it waits for setup as the conversation's requests do.
async fn conversation_gateway_client(app: &tauri::AppHandle) -> Result<crate::hermes_gateway::GatewayClient, String> {
    let owner = crate::assistant_setup::await_runtime_configuration_reader_for(NATIVE_CONVERSATION_SETUP_WAIT).await?;
    gateway_client_owned(app, false, owner)
}

fn gateway_client(app: &tauri::AppHandle, voice_controls: bool) -> Result<crate::hermes_gateway::GatewayClient, String> {
    gateway_client_owned(app, voice_controls, crate::assistant_setup::runtime_configuration_reader()?)
}

fn gateway_client_owned(app: &tauri::AppHandle, voice_controls: bool,
    _configuration: tokio::sync::RwLockReadGuard<'static, ()>) -> Result<crate::hermes_gateway::GatewayClient, String> {
    // Status probes must share setup admission with explicit runtime starts.
    // Keep creation of the microphone-owning Gateway under the same gate as
    // update activation, including installing its generation-bound owner slot.
    let _startup = runtime_startup_slot().lock().map_err(|error| error.to_string())?;
    let paths = prepare_runtime_paths_locked(hermes_paths(app))?;
    ensure_management_server(&paths)?;
    let (server_pid, base_url, token) = {
        let slot = management_server_slot()
            .lock()
            .map_err(|error| error.to_string())?;
        let server = slot
            .as_ref()
            .ok_or_else(|| "Hermes management server is unavailable.".to_string())?;
        (
            server.process.id(),
            server.base_url.clone(),
            server.token.clone(),
        )
    };
    let mut slot = gateway_client_slot()
        .lock()
        .map_err(|error| error.to_string())?;
    if let Some(existing) = slot.as_mut() {
        if existing.server_pid == server_pid && !existing.client.is_closed() {
            existing.voice_controls |= voice_controls;
            return Ok(existing.client.clone());
        }
    }
    if let Some(previous) = slot.take() {
        previous.client.stop();
    }
    let mut url = reqwest::Url::parse(&base_url)
        .map_err(|_| "Hermes Gateway address is invalid.".to_string())?;
    url.set_scheme("ws")
        .map_err(|_| "Hermes Gateway address is invalid.".to_string())?;
    url.set_path("/api/ws");
    url.query_pairs_mut().append_pair("token", &token);
    let event_app = app.clone();
    let client_id = uuid::Uuid::new_v4();
    let client = crate::hermes_gateway::GatewayClient::spawn(
        url.to_string(),
        Arc::new(move |event| {
            // A replaced socket can finish shutdown after its successor is
            // ready. Its late disconnect/transcript must not reset that owner.
            // This fences local Hermes clients only; OpenRTC owns its routes.
            if let Ok(slot) = gateway_client_slot().lock() {
                if slot.as_ref().is_some_and(|owner| owner.client_id == client_id) {
                    if matches!(event["type"].as_str(), Some("native.work.approval" | "native.work.activity" | "native.conversation.delta" | "native.conversation.handoff" | "native.conversation.notice" | "native.companion.completion")) {
                        let _ = event_app.emit("assistant://harness-event", event["harnessEvent"].clone());
                    } else if event["type"] == "native.work.changed" {
                        let app = event_app.clone();
                        let subscription = event["subscription"].clone();
                        // Hermes emitted a native status invalidation. Inspect
                        // its receipt once; this is not a task poll/retry loop.
                        tauri::async_runtime::spawn(async move {
                            let result = management_request(&app, "POST".into(), "/assistant/native/work".into(), None,
                                Some(json!({"version":1,"operation":"read","deliveryId":subscription["deliveryId"]})), None).await;
                            if let Ok(result) = result {
                                if let Some(event) = project_native_work_result(&app, server_pid, &subscription, &result).await {
                                    // A replaced owner must not publish a late
                                    // observation over its successor's stream.
                                    let client = gateway_client_slot().lock().ok().and_then(|slot|
                                        slot.as_ref().filter(|owner| owner.client_id == client_id)
                                            .map(|owner| owner.client.clone()));
                                    if let Some(client) = client {
                                        // Status invalidations can race while the
                                        // native goal commits. Consume the exact
                                        // observation before emitting, instead of
                                        // publishing each successful status read.
                                        if client.finish_observing_work(subscription).await == Ok(true)
                                            && gateway_client_slot().lock().ok().is_some_and(|slot|
                                                slot.as_ref().is_some_and(|owner| owner.client_id == client_id)) {
                                            let _ = app.emit("assistant://harness-event", event);
                                        }
                                    }
                                }
                            }
                        });
                    } else {
                        let _ = event_app.emit("assistant://hermes-gateway-event", event);
                    }
                }
            }
        }),
    );
    *slot = Some(ManagedGatewayClient {
        server_pid,
        client_id,
        client: client.clone(),
        voice_controls,
    });
    Ok(client)
}

fn validate_gateway_launch_profile(params: &Value) -> Result<(), String> {
    // Hermes 0.21.5 accepts `profile` in these contracts but does not apply
    // its profile-scoped decorator to voice/wake. All handlers close over the
    // serve process's global mode, config and microphone lease. Until a
    // profile-bound runtime is provided, never mutate the wrong harness.
    if params
        .get("profile")
        .and_then(Value::as_str)
        .is_some_and(|profile| profile != "default")
    {
        return Err("Hermes voice and wake on this host require the default profile; named profiles need a separate profile-bound runtime.".into());
    }
    Ok(())
}

fn validate_native_voice_control(params: &Value) -> Result<(), String> {
    let valid = params.as_object().is_some_and(|object| {
        let action = object.get("action").and_then(Value::as_str);
        object.keys().all(|key| matches!(key.as_str(), "action" | "session_id" | "model" | "enabled" | "sequence" | "pcm" | "heard" | "text"))
            && matches!(action, Some("status" | "start" | "stop" | "mute" | "speaker" | "audio" | "playback"))
            && (!matches!(action, Some("mute" | "speaker" | "playback")) || object.get("enabled").is_some_and(Value::is_boolean))
            && ["heard", "text"].iter().all(|key| object.get(*key).is_none_or(|v| v.as_str().is_some_and(|text| text.len() <= 32_000)))
            && (action != Some("audio") || (object.get("sequence").and_then(Value::as_u64).is_some()
                && object.get("pcm").and_then(Value::as_str).is_some_and(|v| !v.is_empty() && v.len() <= 22000)))
            && (action == Some("status") || object.get("session_id").and_then(Value::as_str)
                .is_some_and(|id| uuid::Uuid::parse_str(id).is_ok()))
            && (action != Some("start") || matches!(object.get("model").and_then(Value::as_str), Some("omnivoice" | "pocket")))
    });
    if !valid { return Err("Native voice operation is invalid.".into()); }
    Ok(())
}

fn validate_gateway_probe(method: &str, params: &Value) -> Result<(), String> {
    let object = params
        .as_object()
        .ok_or("Hermes Gateway probe parameters are invalid.")?;
    let profile = object.get("profile").and_then(Value::as_str);
    if object.contains_key("profile") && profile.is_none() {
        return Err("Hermes profile id is invalid.".into());
    }
    if profile.is_some_and(|value| {
        value.is_empty()
            || value.len() > 64
            || !value
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
    }) {
        return Err("Hermes profile id is invalid.".into());
    }
    let allowed = match method {
        "voice.toggle" => {
            object.get("action").and_then(Value::as_str) == Some("status")
                && object
                    .keys()
                    .all(|key| matches!(key.as_str(), "action" | "profile"))
        }
        "wake.status" => {
            object.get("surface").and_then(Value::as_str) == Some("gui")
                && object
                    .keys()
                    .all(|key| matches!(key.as_str(), "surface" | "profile"))
        }
        _ => false,
    };
    if !allowed {
        return Err("Hermes Gateway method is not allowed.".into());
    }
    Ok(())
}

fn validate_gateway_control(method: &str, params: &Value) -> Result<(), String> {
    let object = params
        .as_object()
        .ok_or("Hermes Gateway control parameters are invalid.")?;
    let profile = object.get("profile").and_then(Value::as_str);
    if object.contains_key("profile") && profile.is_none() {
        return Err("Hermes profile id is invalid.".into());
    }
    if profile.is_some_and(|value| {
        value.is_empty()
            || value.len() > 64
            || !value
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
    }) {
        return Err("Hermes profile id is invalid.".into());
    }
    let allowed = match method {
        "voice.toggle" => {
            matches!(
                object.get("action").and_then(Value::as_str),
                Some("on" | "off")
            ) && object
                .keys()
                .all(|key| matches!(key.as_str(), "action" | "profile"))
        }
        "wake.start" => {
            object.get("surface").and_then(Value::as_str) == Some("gui")
                && object.get("persist").and_then(Value::as_bool).is_some()
                && object.get("client_capture").and_then(Value::as_bool) == Some(false)
                && object.keys().all(|key| {
                    matches!(
                        key.as_str(),
                        "surface" | "persist" | "client_capture" | "profile"
                    )
                })
        }
        "wake.stop" => {
            object.get("persist").and_then(Value::as_bool) == Some(true)
                && object
                    .keys()
                    .all(|key| matches!(key.as_str(), "persist" | "profile"))
        }
        "wake.resume" => object.keys().all(|key| key == "profile"),
        "voice.record" => {
            matches!(
                object.get("action").and_then(Value::as_str),
                Some("start" | "stop")
            ) && object
                .get("session_id")
                .and_then(Value::as_str)
                .is_some_and(|value| uuid::Uuid::parse_str(value).is_ok())
                && object
                    .keys()
                    .all(|key| matches!(key.as_str(), "action" | "session_id" | "profile"))
        }
        _ => false,
    };
    if !allowed {
        return Err("Hermes Gateway control is not allowed.".into());
    }
    Ok(())
}

fn validate_idempotency_key(value: Option<&str>) -> Result<(), String> {
    if value.is_some_and(|value| {
        value.is_empty()
            || value.len() > 160
            || !value.chars().all(|character| {
                character.is_ascii_alphanumeric() || matches!(character, '-' | '_' | ':' | '.')
            })
    }) {
        return Err("Hermes management idempotency key is invalid.".to_string());
    }
    Ok(())
}

// Serialize initialization across ACP and management startup, once per profile
// and executable location in this app process. A release switch gets a new key;
// failed attempts are never cached. Hermes handles updates and user overrides.
fn ensure_bundled_skills(paths: &HermesPaths) -> Result<(), String> {
    let mut ready = HERMES_SKILLS_READY
        .get_or_init(|| Mutex::new(HashSet::new()))
        .lock()
        .map_err(|error| error.to_string())?;
    let key = (paths.hermes_home.clone(), paths.tool_bin_dir.clone());
    if ready.contains(&key)
        && bundled_skill_source(paths).join(".assistant-package-digest").is_file()
    {
        return Ok(());
    }
    let mut child = hermes_script_command(paths, HERMES_SKILLS_BOOTSTRAP_SOURCE)?
        .envs(scoped_env(paths))
        // Resolve the original packaged source, not our previously composed
        // cache. Preserve an explicit user-supplied source override.
        .env(
            "HERMES_BUNDLED_SKILLS",
            env::var("HERMES_BUNDLED_SKILLS").unwrap_or_default(),
        )
        .env("ASSISTANT_BUNDLED_SKILLS_DIR", bundled_skill_source(paths))
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|error| format!("Start Hermes skill initialization: {error}"))?;
    let input = child.stdin.take().expect("piped skill package input");
    // Package input can exceed a platform's pipe capacity. Write concurrently
    // so the same 30-second child deadline bounds initialization and delivery.
    let writer = thread::spawn(move || {
        let mut input = input;
        input.write_all(HERMES_AGENT_RESOURCES.as_bytes())
    });
    let outcome = match child.wait_timeout(StdDuration::from_secs(30)) {
        Ok(Some(status)) if status.success() => Ok(()),
        Ok(Some(_)) => Err("Hermes bundled skills could not be initialized. Check the managed Hermes installation.".into()),
        outcome => {
            terminate_child(&mut child);
            match outcome {
                Err(error) => Err(format!("Wait for Hermes skill initialization: {error}")),
                _ => Err("Hermes skill initialization timed out.".into()),
            }
        }
    };
    let delivered = writer
        .join()
        .map_err(|_| "Hermes skill package delivery failed.".to_string())?
        .map_err(|error| format!("Deliver Hermes skill package: {error}"));
    outcome?;
    delivered?;
    ready.insert(key);
    Ok(())
}

fn bundled_skill_source(paths: &HermesPaths) -> PathBuf {
    let mut digest = Sha256::new();
    digest.update(paths.tool_bin_dir.to_string_lossy().as_bytes());
    digest.update(b"\0");
    digest.update(HERMES_AGENT_RESOURCES.as_bytes());
    paths
        .cache_dir
        .join("bundled-agent-skills")
        .join(format!("{:x}", digest.finalize()))
}

fn host_service_label() -> String {
    format!("{}.hermes-host", product_identity().bundle_identifier)
}

#[derive(Serialize)]
pub struct BackgroundServiceStatus { supported: bool, enabled: bool, running: bool, ready: bool }

pub async fn background_service(app: tauri::AppHandle, enabled: Option<bool>) -> Result<BackgroundServiceStatus, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let paths = hermes_paths(&app);
        crate::hermes_host_process::cleanup_stale_host_launch_agent(&paths.hermes_home, &host_service_label());
        if enabled.is_some() {
            return Err("Background service control is unavailable for this installation.".into());
        }
        Ok(BackgroundServiceStatus { supported: false, enabled: false, running: false, ready: false })
    }).await.map_err(|_| "Background service control stopped unexpectedly.".to_string())?
}

/// Packaged files Hermes loads from its `plugins` directory.
fn management_adapter_sources() -> [(&'static str, &'static str); 13] {
    [
        ("assistant-native-conversation/dashboard/api.py", HERMES_NATIVE_CONVERSATION_SOURCE),
        ("assistant-native-conversation/dashboard/report_receipts.py", HERMES_REPORT_RECEIPTS_SOURCE),
        ("assistant-native-conversation/dashboard/hermes_models.py", HERMES_MODELS_SOURCE),
        ("assistant-native-conversation/dashboard/hermes_local_runtime.py", HERMES_LOCAL_RUNTIME_SOURCE),
        ("assistant-native-conversation/dashboard/hermes_voice.py", HERMES_VOICE_SOURCE),
        ("assistant-native-conversation/dashboard/hermes_voice_stt.py", HERMES_VOICE_STT_SOURCE),
        ("assistant-native-conversation/dashboard/hermes_voice_duplex.py", HERMES_VOICE_DUPLEX_SOURCE),
        ("assistant-native-conversation/dashboard/hermes_companion.py", HERMES_COMPANION_SOURCE),
        ("assistant-native-conversation/dashboard/hermes_delegation.py", HERMES_DELEGATION_SOURCE),
        ("assistant-native-conversation/dashboard/hermes_persona_control.py", HERMES_PERSONA_CONTROL_SOURCE),
        ("assistant-voice-meter/plugin.yaml", HERMES_VOICE_METER_MANIFEST),
        ("assistant-voice-meter/__init__.py", HERMES_VOICE_METER_SOURCE),
        ("assistant-ollama-residency/__init__.py", HERMES_OLLAMA_RESIDENCY_SOURCE),
    ]
}

fn sync_management_adapter_sources(paths: &HermesPaths) -> Result<(), String> {
    let plugins = paths.hermes_home.join("plugins");
    for (name, content) in management_adapter_sources() {
        let path = plugins.join(name);
        fs::create_dir_all(path.parent().expect("adapter file parent")).map_err(|error| error.to_string())?;
        if fs::read_to_string(&path).is_ok_and(|actual| installed_adapter_matches(&actual, content)) {
            continue;
        }
        let temporary = path.with_extension(format!("{}.tmp", uuid::Uuid::new_v4()));
        fs::write(&temporary, content).map_err(|error| error.to_string())?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&temporary, fs::Permissions::from_mode(0o600)).map_err(|error| error.to_string())?;
        }
        fs::rename(&temporary, &path).map_err(|error| error.to_string())?;
    }
    Ok(())
}

fn prepare_management_profile(paths: &HermesPaths) -> Result<(), String> {
    // Seed a new profile before native plugin management creates config.yaml;
    // otherwise generated defaults arrive only on the next host restart.
    write_provider_config(paths, None)?;
    let dashboard = paths.hermes_home.join("plugins/assistant-native-conversation/dashboard");
    let native = std::env::var("ASSISTANT_HERMES_NATIVE_CONVERSATION_VERSION").as_deref() == Ok("1");
    let plugin_installed = dashboard.join("hermes_models.py").is_file();
    if native {
        let source = serde_json::to_string(HERMES_NATIVE_CONVERSATION_SOURCE).map_err(|e| e.to_string())?;
        let reports = serde_json::to_string(HERMES_REPORT_RECEIPTS_SOURCE).map_err(|e| e.to_string())?;
        let models = serde_json::to_string(HERMES_MODELS_SOURCE).map_err(|e| e.to_string())?;
        let local_runtime = serde_json::to_string(HERMES_LOCAL_RUNTIME_SOURCE).map_err(|e| e.to_string())?;
        let companion = serde_json::to_string(HERMES_COMPANION_SOURCE).map_err(|e| e.to_string())?;
        let delegation = serde_json::to_string(HERMES_DELEGATION_SOURCE).map_err(|e| e.to_string())?;
        let persona = serde_json::to_string(HERMES_PERSONA_CONTROL_SOURCE).map_err(|e| e.to_string())?;
        let voice = serde_json::to_string(HERMES_VOICE_SOURCE).map_err(|e| e.to_string())?;
        let voice_stt = serde_json::to_string(HERMES_VOICE_STT_SOURCE).map_err(|e| e.to_string())?;
        let voice_duplex = serde_json::to_string(HERMES_VOICE_DUPLEX_SOURCE).map_err(|e| e.to_string())?;
        let meter = serde_json::to_string(&json!({"plugin.yaml": HERMES_VOICE_METER_MANIFEST, "__init__.py": HERMES_VOICE_METER_SOURCE}))
            .map_err(|e| e.to_string())?;
        let residency = hermes_ollama_residency_install_source();
        let script = format!("import sys,os\nimport hermes_bootstrap\nexec({source})\nif not qualified_conversation(): raise SystemExit(2)\nprepare_enabled_features()\ninstall_plugin(Path(os.environ['HERMES_HOME']), {source}, {reports}, {{'hermes_models':{models},'hermes_local_runtime':{local_runtime},'hermes_companion':{companion},'hermes_delegation':{delegation},'hermes_persona_control':{persona},'hermes_voice':{voice},'hermes_voice_stt':{voice_stt},'hermes_voice_duplex':{voice_duplex}}}, {meter})\n{residency}\nfrom pm import sync_venv\ntry:\n sync_venv(['audio-io', 'discord', 'wake-sherpa'], explicit=True)\nexcept Exception as error:\n print('Native voice dependency preparation unavailable: ' + type(error).__name__, file=sys.stderr)\nprint('NATIVE_CONVERSATION_PLUGIN_READY', file=sys.__stdout__)\n");
        if !probe_hermes_script(paths, &script, &[],
            StdDuration::from_secs(600), &scoped_env(paths), None).and_then(|(ok, text)| ok.then_some(text))
            .is_some_and(|value| value.contains("NATIVE_CONVERSATION_PLUGIN_READY")) {
            // Pin qualification can fail while Settings still needs this build's
            // OAuth/models modules. Refresh them before returning the error.
            if plugin_installed {
                let _ = sync_management_adapter_sources(paths);
            }
            return Err("Native conversation adapter setup did not qualify. Ordinary ACP chat remains available.".into());
        }
        // install_plugin owns the native dashboard set; sync keeps every packaged
        // management adapter byte-identical to this binary (including modules the
        // install allowlist may lag).
        sync_management_adapter_sources(paths)?;
    } else if plugin_installed {
        // Debug/local builds may omit the native harness compile-time gate while
        // still owning a previously installed dashboard plugin. Refresh embedded
        // management modules so Settings cannot keep a pre-rebuild OAuth surface.
        sync_management_adapter_sources(paths)?;
    }
    ensure_bundled_skills(paths)?;
    Ok(())
}

fn ensure_management_server(paths: &HermesPaths) -> Result<(), String> {
    ensure_management_server_with(paths, true)
}

/// `refresh_stale_adapter` is false when called from retirement while the
/// adapter refresh is already in progress: that call only adopts the surviving
/// owner. Refreshing again would re-enter retirement and recurse forever.
fn ensure_management_server_with(paths: &HermesPaths, refresh_stale_adapter: bool) -> Result<(), String> {
    #[cfg(desktop)]
    if crate::app_maintenance::is_armed() { return Err("The app is restarting.".into()); }
    register_managed_hermes_home(&paths.hermes_home);
    crate::hermes_host_process::cleanup_stale_host_launch_agent(&paths.hermes_home, &host_service_label());
    // A rebuilt app can leave stale dashboard adapters on disk. Refresh
    // packaged plugins before launching or reusing the management server.
    let stale_adapter = refresh_stale_adapter && !management_adapter_is_current(paths);
    if stale_adapter {
        let Some(_) = retire_runtime_consumers(paths)? else {
            return Err("Hermes is working. Finish that work so Assistant can refresh provider sign-in controls.".into());
        };
        prepare_management_profile(paths)?;
        if !management_adapter_is_current(paths) {
            return Err("Native conversation adapters did not refresh to this app build.".into());
        }
    }
    let mut slot = management_server_slot()
        .lock()
        .map_err(|error| error.to_string())?;
    if management_server_is_running(&mut slot)? {
        drop(slot);
        ensure_owned_bot_gateway(paths);
        return Ok(());
    }
    if !stale_adapter {
        crate::hermes_management_process::reclaim(&paths.hermes_home, &paths.hermes_path)?;
        prepare_management_profile(paths)?;
    } else {
        crate::hermes_management_process::reclaim(&paths.hermes_home, &paths.hermes_path)?;
    }
    let listener = TcpListener::bind("127.0.0.1:0").map_err(|error| error.to_string())?;
    let port = listener
        .local_addr()
        .map_err(|error| error.to_string())?
        .port();
    drop(listener);

    let token = format!("assistant-{}", uuid::Uuid::new_v4());
    let mut command = crate::hidden_process::command(&paths.hermes_path);
    command
        .args([
            "serve",
            "--host",
            "127.0.0.1",
            "--port",
            &port.to_string(),
            "--skip-build",
            "--isolated",
        ])
        .envs(scoped_env(paths))
        .env("HERMES_DASHBOARD_SESSION_TOKEN", &token)
        .env("HERMES_DESKTOP", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    // Hermes' parent-death watch backs up our Unix process guardian so this
    // server exits if the app dies without stopping it.
    #[cfg(unix)]
    command.env("HERMES_PARENT_PID", std::process::id().to_string());
    let mut child = command
        .spawn()
        .map_err(|error| format!("Could not start Hermes management server: {error}"))?;
    if let Err(error) = crate::hermes_management_process::register(
        &paths.hermes_home,
        child.id(),
        &paths.hermes_path,
        port,
    ) {
        terminate_child(&mut child);
        return Err(error);
    }
    *slot = Some(HermesManagementServer {
        process: crate::hermes_host_process::HostProcess::Child(child),
        base_url: format!("http://127.0.0.1:{port}"),
        token,
        hermes_home: paths.hermes_home.clone(),
        active_calls: Arc::new(AtomicUsize::new(0)),
        retirement_committed: false,
    });
    drop(slot);
    ensure_owned_bot_gateway(paths);
    Ok(())
}

fn validate_management_request(
    method: &str,
    path: &str,
    profile: Option<&str>,
) -> Result<(), String> {
    if !matches!(method, "GET" | "POST" | "PUT" | "PATCH" | "DELETE") {
        return Err("Hermes management method is not allowed.".to_string());
    }
    if profile.is_some_and(|value| {
        value.is_empty()
            || value.len() > 64
            || !value
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
    }) {
        return Err("Hermes profile id is invalid.".to_string());
    }
    if path.contains('?') || path.contains("..") || path.len() > 256 {
        return Err("Hermes management path is invalid.".to_string());
    }
    if path.starts_with("/api/messaging/") || matches!(path, "/api/gateway/restart" | "/api/actions/gateway-restart/status") {
        let allowed = profile == Some("default") && matches!((method, path),
            ("GET", "/api/messaging/platforms")
            | ("GET", "/api/actions/gateway-restart/status")
            | ("PUT", "/api/messaging/platforms/discord")
            | ("POST", "/api/messaging/platforms/discord/test" | "/api/gateway/restart"));
        return if allowed { Ok(()) } else { Err("Discord management targets this host's default Hermes profile.".into()) };
    }
    let segments = path.trim_start_matches('/').split('/').collect::<Vec<_>>();
    let identifier = |value: &str| {
        !value.is_empty()
            && value.len() <= 128
            && value
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | ':' | '.'))
    };
    let allowed = matches!(
        (method, segments.as_slice()),
        ("GET" | "POST", ["api", "profiles"])
            | ("GET" | "PUT", ["api", "config"])
            | ("GET", ["api", "status"])
            | ("POST", ["api", "gateway", "start" | "stop"])
            | ("GET", ["api", "tools", "computer-use", "status"])
            | (
                "POST",
                ["api", "tools", "toolsets", "computer_use", "post-setup"]
            )
            | (
                "POST",
                ["api", "tools", "computer-use", "permissions", "grant"]
            )
            | ("GET" | "POST", ["api", "cron", "jobs"])
    )
        || (method == "POST" && profile.is_none()
            && matches!(path, "/api/plugins/assistant-native-conversation/control" | "/api/plugins/assistant-native-conversation/work" | "/api/plugins/assistant-native-conversation/result" | "/api/plugins/assistant-native-conversation/models" | "/api/plugins/assistant-native-conversation/voice" | "/api/plugins/assistant-native-conversation/discord-voice")
            && std::env::var("ASSISTANT_HERMES_NATIVE_CONVERSATION_VERSION").as_deref() == Ok("1"))
        || matches!(segments.as_slice(), ["api", "cron", "jobs", job_id] if matches!(method, "GET" | "PUT" | "DELETE") && identifier(job_id))
        || matches!(segments.as_slice(), ["api", "cron", "jobs", job_id, action] if method == "POST" && identifier(job_id) && matches!(*action, "pause" | "resume" | "trigger" | "cancel"));
    if !allowed {
        return Err("Hermes management path is not allowed.".to_string());
    }
    Ok(())
}

fn validate_management_body(
    method: &str,
    path: &str,
    profile: Option<&str>,
    body: Option<&Value>,
) -> Result<(), String> {
    if path == "/api/plugins/assistant-native-conversation/discord-voice" {
        let valid = method == "POST" && profile.is_none() && body.and_then(Value::as_object).is_some_and(|object| {
            object.len() == 1 && object.get("action").and_then(Value::as_str).is_some_and(|action| matches!(action, "status" | "prepare"))
        });
        return if valid { Ok(()) } else { Err("Invalid Discord voice operation.".into()) };
    }
    if path.starts_with("/api/messaging/") || matches!(path, "/api/gateway/restart" | "/api/actions/gateway-restart/status") {
        if method != "PUT" {
            return if body.is_none() { Ok(()) } else { Err("Discord status and gateway actions do not accept a body.".into()) };
        }
        let valid = profile == Some("default") && body.and_then(Value::as_object).is_some_and(|object| {
            object.keys().all(|key| matches!(key.as_str(), "enabled" | "env"))
                && object.get("enabled").is_some_and(Value::is_boolean)
                && object.get("env").and_then(Value::as_object).is_some_and(|env| env.iter().all(|(key, value)| {
                    value.as_str().is_some_and(|text| match key.as_str() {
                        "DISCORD_BOT_TOKEN" => !text.is_empty() && text.len() <= 4096 && !text.chars().any(char::is_whitespace),
                        "DISCORD_ALLOWED_USERS" => !text.is_empty() && text.len() <= 2048 && text.split(',').all(|id| {
                            let id = id.trim(); (5..=25).contains(&id.len()) && id.bytes().all(|c| c.is_ascii_digit())
                        }),
                        _ => false,
                    })
                }))
        });
        return if valid { Ok(()) } else { Err("Discord settings accept only enabled, bot token and allowed numeric user IDs.".into()) };
    }
    if method != "POST" || path != "/api/tools/toolsets/computer_use/post-setup" {
        return Ok(());
    }
    let valid = profile.is_some_and(|profile| {
        body.and_then(Value::as_object).is_some_and(|object| {
            object.len() == 2
                && object.get("profile").and_then(Value::as_str) == Some(profile)
                && object.get("key").and_then(Value::as_str) == Some("cua_driver")
        })
    });
    if !valid {
        return Err("Hermes Computer Use setup request is invalid.".to_string());
    }
    Ok(())
}

fn current_handle(_app: &tauri::AppHandle) -> Result<HarnessLease, String> {
    let slot = harness_slot().lock().map_err(|error| error.to_string())?;
    slot.as_ref().cloned().map(HarnessLease::new)
        .ok_or_else(|| "Hermes harness is not started.".to_string())
}

fn companion_slot() -> &'static Mutex<Option<HarnessHandle>> {
    HERMES_COMPANION.get_or_init(|| Mutex::new(None))
}

fn read_companion_binding(paths: &HermesPaths) -> Option<Value> {
    let file = paths.hermes_home.join("runtime/assistant-companion.json");
    let bytes = fs::read(file).ok()?;
    if bytes.len() > 16 * 1024 { return None; }
    let value: Value = serde_json::from_slice(&bytes).ok()?;
    (value.get("version").and_then(Value::as_u64) == Some(1)
        && value.get("enabled").and_then(Value::as_bool) == Some(true)).then_some(value)
}

fn handle_for_request(app: &tauri::AppHandle, request_id: &str) -> Result<HarnessLease, String> {
    {
        let tasks = task_slot().lock().map_err(|error| error.to_string())?;
        for task in tasks.values() {
            if task.handle.cancellations.lock().map_err(|error| error.to_string())?.contains_key(request_id) { return Ok(HarnessLease::new(task.handle.clone())); }
        }
    }
    for slot in [harness_slot(), companion_slot()] {
        let slot = slot.lock().map_err(|error| error.to_string())?;
        if let Some(handle) = slot.as_ref() {
            if handle.cancellations.lock().map_err(|error| error.to_string())?.contains_key(request_id) {
                return Ok(HarnessLease::new(handle.clone()));
            }
        }
    }
    for handle in profile_slots().lock().map_err(|error| error.to_string())?.values() {
        if handle.cancellations.lock().map_err(|error| error.to_string())?.contains_key(request_id) {
            return Ok(HarnessLease::new(handle.clone()));
        }
    }
    // Preserve the existing ownership error for absent requests.
    current_handle(app)
}

fn current_companion_handle(app: &tauri::AppHandle) -> Result<HarnessLease, String> {
    let _span = crate::dispatch_trace::span("harness.companion_handle", "");
    if std::env::var("ASSISTANT_HERMES_NATIVE_CONVERSATION_VERSION").as_deref() == Ok("1") {
        return Err("The companion uses its native Hermes owner; legacy ACP attachment is disabled.".into());
    }
    let _startup = runtime_startup_slot().lock().map_err(|error| error.to_string())?;
    let paths = prepare_runtime_paths_locked(hermes_paths(app))?;
    let binding = read_companion_binding(&paths).ok_or("The conversational profile split is disabled.")?;
    let mut slot = companion_slot().lock().map_err(|error| error.to_string())?;
    if let Some(handle) = slot.as_ref() { return Ok(HarnessLease::new(handle.clone())); }
    let home = paths.hermes_home.join("profiles/assistant-companion");
    if !home.join("profile.yaml").is_file() { return Err("The companion's Hermes profile is not configured.".into()); }
    let mut context = HarnessRuntimeContext::for_app(app.clone())?;
    context.profile_home = Some(home);
    // The companion cannot obtain presentation admission by emitting a Bot tag.
    context.presentation = None;
    context.selected_model = if has_managed_profile_models(&paths) { None } else { binding.get("companionModel").and_then(Value::as_str).map(str::to_string) };
    context.emit = namespaced_emit(context.emit, "companion:".into());
    let (commands, receiver) = mpsc::channel();
    let (stopped_sender, stopped_receiver) = mpsc::sync_channel(1);
    let cancellations = Arc::new(Mutex::new(HashMap::new()));
    let permissions = Arc::new(Mutex::new(PermissionMailbox::default()));
    let active_calls = Arc::new(AtomicUsize::new(0));
    let actor_permissions = Arc::clone(&permissions);
    let actor_cancellations = Arc::clone(&cancellations);
    let actor_calls = Arc::clone(&active_calls);
    thread::Builder::new().name("assistant-hermes-companion".into()).spawn(move || {
        run_harness_actor(context, paths, receiver, actor_permissions, actor_cancellations, actor_calls);
        let _ = stopped_sender.send(());
    }).map_err(|error| error.to_string())?;
    let handle = HarnessHandle { commands, cancellations, permission_decisions: permissions,
        stopped: Arc::new(Mutex::new(stopped_receiver)),
        selected_model: binding.get("companionModel").and_then(Value::as_str).map(str::to_string), active_calls };
    *slot = Some(handle.clone());
    Ok(HarnessLease::new(handle))
}

/// Report an owner's native session ids under its prefix, as the app stores them.
fn namespaced_emit(emit: Arc<dyn Fn(HermesHarnessEvent) + Send + Sync>, prefix: String) -> Arc<dyn Fn(HermesHarnessEvent) + Send + Sync> {
    Arc::new(move |mut event| {
        // Background turns already carry the worker ID in both the envelope and payload.
        if event.kind != "background_turn" && !event.session_id.starts_with(&prefix) {
            event.session_id = format!("{prefix}{}", event.session_id);
        }
        if event.kind == "background_completion" {
            for key in ["sessionId", "targetSessionId"] {
                if let Some(id) = event.payload.get(key).and_then(Value::as_str).map(str::to_string) {
                    if !id.starts_with(&prefix) {
                        event.payload[key] = json!(format!("{prefix}{id}"));
                    }
                }
            }
        }
        if let Some(provenance) = event.payload.pointer_mut("/_meta/hermes/sessionProvenance") {
            for key in ["acpSessionId", "previousHermesSessionId", "currentHermesSessionId", "rootHermesSessionId"] {
                if let Some(id) = provenance.get(key).and_then(Value::as_str).map(str::to_string) {
                    provenance[key] = json!(format!("{prefix}{id}"));
                }
            }
        }
        emit(event);
    })
}

/// The worker owner for a named Hermes profile: `HERMES_HOME` is that profile's
/// home, which is how Hermes itself selects a profile.
fn profile_handle(app: &tauri::AppHandle, name: &str) -> Result<HarnessLease, String> {
    validate_profile_name(name)?;
    let _startup = runtime_startup_slot().lock().map_err(|error| error.to_string())?;
    let paths = prepare_runtime_paths_locked(hermes_paths(app))?;
    let mut slots = profile_slots().lock().map_err(|error| error.to_string())?;
    if let Some(handle) = slots.get(name) { return Ok(HarnessLease::new(handle.clone())); }
    let home = paths.hermes_home.join("profiles").join(name);
    if !home.join("config.yaml").is_file() && !home.join("profile.yaml").is_file() {
        return Err("This agent's Hermes profile is not set up on this computer yet.".into());
    }
    let mut context = HarnessRuntimeContext::for_app(app.clone())?;
    context.profile_home = Some(home);
    context.profile = Some(name.to_string());
    context.selected_model = configured_profile_model(name);
    if name == "assistant-companion" {
        // The main Conversation profile cannot obtain presentation admission directly.
        context.presentation = None;
    } else if let Some(presentation) = context.presentation.as_mut() {
        presentation.profile_id = name.to_string();
    }
    context.emit = namespaced_emit(context.emit, format!("profile/{name}/"));
    let (commands, receiver) = mpsc::channel();
    let (stopped_sender, stopped_receiver) = mpsc::sync_channel(1);
    let cancellations = Arc::new(Mutex::new(HashMap::new()));
    let permissions = Arc::new(Mutex::new(PermissionMailbox::default()));
    let active_calls = Arc::new(AtomicUsize::new(0));
    let actor_permissions = Arc::clone(&permissions);
    let actor_cancellations = Arc::clone(&cancellations);
    let actor_calls = Arc::clone(&active_calls);
    thread::Builder::new().name("assistant-hermes-profile".into()).spawn(move || {
        run_harness_actor(context, paths, receiver, actor_permissions, actor_cancellations, actor_calls);
        let _ = stopped_sender.send(());
    }).map_err(|error| error.to_string())?;
    let handle = HarnessHandle { commands, cancellations, permission_decisions: permissions,
        stopped: Arc::new(Mutex::new(stopped_receiver)), selected_model: None, active_calls };
    slots.insert(name.to_string(), handle.clone());
    Ok(HarnessLease::new(handle))
}

fn create_task_handle(app: &tauri::AppHandle, task: Value) -> Result<HarnessLease, String> {
    let key = task.pointer("/info/deliveryId").and_then(Value::as_str).ok_or("Native task delivery is missing.")?.to_string();
    let profile = task.get("profileId").and_then(Value::as_str).ok_or("Native task profile is missing.")?;
    if profile != "default" { return Err("Managed tasks require the execution profile.".into()); }
    let cwd = task.get("workspace").and_then(Value::as_str).ok_or("Native task workspace is missing.")?;
    let external_session_id = task.pointer("/info/sessionId").and_then(Value::as_str).ok_or("Native task session is missing.")?.to_string();
    let goal_delivery_id = task.pointer("/info/goalDeliveryId").and_then(Value::as_str).ok_or("Native task goal is missing.")?.to_string();
    let _startup = runtime_startup_slot().lock().map_err(|e| e.to_string())?;
    let paths = prepare_runtime_paths_locked(hermes_paths(app))?;
    let mut tasks = task_slot().lock().map_err(|e| e.to_string())?;
    if let Some(previous) = tasks.get(&key) { return Ok(HarnessLease::new(previous.handle.clone())); }
    let home = paths.hermes_home.clone();
    if !home.join("config.yaml").is_file() { return Err("Native execution profile is unconfigured.".into()); }
    let mut context = HarnessRuntimeContext::for_app(app.clone())?;
    context.session_cwd = resolve_hermes_session_cwd(Some(Path::new(cwd)), &context.session_cwd)?;
    context.profile_home = Some(home);
    if let Some(presentation) = context.presentation.as_mut() { presentation.profile_id = profile.into(); }
    let native_task_id = task.pointer("/info/nativeTaskId").and_then(Value::as_str).ok_or("Native task identity is missing.")?.to_owned();
    let profile_id = profile.to_owned();
    context.task = Some(task);
    let map_key = key.clone();
    let original_emit = context.emit;
    let public_sid = external_session_id.clone();
    context.emit = Arc::new(move |mut event| {
        let finished = event.kind == "background_turn" && event.payload.pointer("/turn/phase").and_then(Value::as_str) == Some("finished");
        event.session_id = public_sid.clone();
        if let Some(turn) = event.payload.get_mut("turn") { turn["sessionId"] = json!(public_sid); }
        original_emit(event);
        if finished {
            let key = key.clone();
            thread::spawn(move || {
                let removed = task_slot().lock().ok().and_then(|mut tasks| tasks.remove(&key));
                if let Some(task) = removed { stop_harness_handle(task.handle); }
            });
        }
    });
    let (commands, receiver) = mpsc::channel();
    let (stopped_sender, stopped_receiver) = mpsc::sync_channel(1);
    let cancellations = Arc::new(Mutex::new(HashMap::new()));
    let permissions = Arc::new(Mutex::new(PermissionMailbox::default()));
    let active_calls = Arc::new(AtomicUsize::new(0));
    let actor_permissions = Arc::clone(&permissions);
    let actor_cancellations = Arc::clone(&cancellations);
    let actor_calls = Arc::clone(&active_calls);
    thread::Builder::new().name("assistant-hermes-task".into()).spawn(move || {
        run_harness_actor(context, paths, receiver, actor_permissions, actor_cancellations, actor_calls);
        let _ = stopped_sender.send(());
    }).map_err(|e| e.to_string())?;
    let handle = HarnessHandle { commands, cancellations, permission_decisions: permissions,
        stopped: Arc::new(Mutex::new(stopped_receiver)), selected_model: None, active_calls };
    tasks.insert(map_key, TaskHandle { handle: handle.clone(), goal_delivery_id, external_session_id,
        native_task_id, profile_id, native_session_id: None });
    Ok(HarnessLease::new(handle))
}

fn extension_request(handle: &HarnessLease, method: &str, params: Value) -> Result<Value, String> {
    let _span = crate::dispatch_trace::span("acp.extension", method);
    let (response, result) = mpsc::sync_channel(1);
    handle.commands.send(HarnessCommand::Extension { method: format!("_{method}"), params, response })
        .map_err(|_| "Hermes actor is unavailable.".to_string())?;
    // Distinguish a crashed ACP owner from a structured unsupported/unavailable
    // response so Settings can still show sign-in and model recovery actions.
    result.recv().map_err(|_| {
        if method == "assistant/models/control" {
            "Hermes model settings stopped before finishing. Provider sign-in and model selection remain available after Hermes restarts.".to_string()
        } else {
            "Hermes profile operation did not finish.".to_string()
        }
    })?
}

fn native_fabric_attestation(
    message: &Value,
    presentation: Option<&crate::hermes_presentation::PresentationContext>,
    foreground: &Mutex<Option<ActivePromptOwner>>,
    background: &Mutex<HashMap<String, Value>>,
    cancellations: &Mutex<HashMap<String, Arc<AtomicBool>>>,
) -> Result<Value, String> {
    let request: crate::hermes_presentation::NativeCallerRequest = serde_json::from_value(
        message.get("params").cloned().ok_or("Native caller parameters are missing.")?
    ).map_err(|_| "Native caller parameters are invalid.")?;
    native_execution_owned(&request.session_id, &request.request_id, foreground, background, cancellations)?;
    presentation.ok_or("Native presentation is unavailable.")?.attest(&request)
}

fn native_execution_owned(
    session_id: &str, request_id: &str,
    foreground: &Mutex<Option<ActivePromptOwner>>,
    background: &Mutex<HashMap<String, Value>>,
    cancellations: &Mutex<HashMap<String, Arc<AtomicBool>>>,
) -> Result<(), String> {
    let foreground = foreground.lock().map_err(|_| "Native foreground owner is unavailable.")?;
    let foreground_owned = foreground.as_ref().is_some_and(|owner| owner.require_tag
        && owner.session_id == session_id && owner.request_id == request_id
        && !owner.cancellation.load(Ordering::Acquire));
    let cancellations = cancellations.lock().map_err(|_| "Native background owner is unavailable.")?;
    let background = background.lock().map_err(|_| "Native background generation is unavailable.")?;
    let background_owned = cancellations.get(request_id).is_some_and(|flag| !flag.load(Ordering::Acquire))
        && background.get(request_id).is_some_and(|info| info.get("phase").and_then(Value::as_str) == Some("started")
            && info.get("sessionId").and_then(Value::as_str) == Some(session_id)
            && info.get("requestId").and_then(Value::as_str) == Some(request_id)
            && info.get("role").and_then(Value::as_str) == Some("worker")
            && info.get("version").and_then(Value::as_u64) == Some(1));
    if !foreground_owned && !background_owned { return Err("Native caller execution is no longer owned.".into()); }
    Ok(())
}

fn route_background_message(
    message: &Value, stdin: &Arc<Mutex<ChildStdin>>,
    emit: &Arc<dyn Fn(HermesHarnessEvent) + Send + Sync>,
    permissions: &Arc<Mutex<PermissionMailbox>>,
    cancellations: &Arc<Mutex<HashMap<String, Arc<AtomicBool>>>>,
    active_calls: &Arc<AtomicUsize>,
    media_root: Option<&Path>,
    workspace: &Path,
    presentation: Option<&crate::hermes_presentation::PresentationContext>,
) -> bool {
    let Some(info) = message.pointer("/params/update/_meta/assistantBotTurn")
        .or_else(|| message.pointer("/params/_meta/assistantBotTurn"))
        .or_else(|| message.pointer("/params/assistantBotTurn")) else { return false; };
    let Some(request_id) = info.get("requestId").and_then(Value::as_str) else { return true; };
    let Some(sid) = message.pointer("/params/sessionId").and_then(Value::as_str) else { return true; };
    if info.get("version").and_then(Value::as_u64) != Some(1)
        || info.get("role").and_then(Value::as_str) != Some("worker")
        || info.get("sessionId").and_then(Value::as_str) != Some(sid)
        || !request_id.starts_with("bot:") { return true; }
    let phase = info.get("phase").and_then(Value::as_str).unwrap_or("");
    if phase == "offered" || phase == "started" {
        if let Ok(mut entries) = cancellations.lock() {
            if !entries.contains_key(request_id) {
                let flag = Arc::new(AtomicBool::new(false));
                entries.insert(request_id.to_string(), Arc::clone(&flag));
                active_calls.fetch_add(1, Ordering::AcqRel);
                let stdin = Arc::clone(stdin);
                let entries = Arc::clone(cancellations);
                let request = request_id.to_string();
                let session = sid.to_string();
                let presentation = presentation.cloned();
                thread::spawn(move || loop {
                    thread::sleep(StdDuration::from_millis(50));
                    if !entries.lock().ok().is_some_and(|e| e.contains_key(&request)) { break; }
                    if flag.load(Ordering::Acquire) {
                        if let Some(owner) = &presentation { owner.observe(crate::NativeHermesExecutionPhase::Ended, &request, &session); }
                        let _ = write_rpc(&stdin, json!({"jsonrpc":"2.0", "method":"session/cancel", "params":{"sessionId":session}}));
                        break;
                    }
                });
            }
        }
    }
    let is_permission = message.get("method").and_then(Value::as_str) == Some("session/request_permission");
    if is_permission {
        let Some(rpc_id) = message.get("id").and_then(Value::as_i64) else { return true; };
        let owned = cancellations.lock().ok().is_some_and(|e| e.contains_key(request_id));
        let registered = owned && permissions.lock().ok().is_some_and(|mut p| p.register(request_id, rpc_id, message).is_ok());
        if !registered {
            let _ = write_rpc(stdin, json!({"jsonrpc":"2.0", "id":rpc_id,"result":{"outcome":{"outcome":"cancelled"}}}));
            return true;
        }
        let decisions = Arc::clone(permissions);
        let requests = Arc::clone(cancellations);
        let output = Arc::clone(stdin);
        let request = request_id.to_string();
        thread::spawn(move || loop {
            thread::sleep(StdDuration::from_millis(50));
            let cancelled = !requests.lock().ok().is_some_and(|r| r.get(&request).is_some_and(|f| !f.load(Ordering::Acquire)));
            let decision = decisions.lock().ok().and_then(|mut p| p.take(&request, rpc_id));
            if cancelled || decision.is_some() {
                let outcome = decision.filter(|_| !cancelled).map(|d| {
                    if d.outcome == "selected" { json!({"outcome":"selected","optionId":d.option_id}) }
                    else { json!({"outcome":"cancelled"}) }
                }).unwrap_or_else(|| json!({"outcome":"cancelled"}));
                let _ = write_rpc(&output, json!({"jsonrpc":"2.0","id":rpc_id,"result":{"outcome":outcome}}));
                break;
            }
        });
    }
    let mut update = message.pointer("/params/update").cloned().unwrap_or_else(|| message.clone());
    if update.get("sessionUpdate").and_then(Value::as_str) == Some("tool_call_update") {
        crate::hermes_reports::normalize(&mut update, workspace, media_root);
        crate::hermes_result_media::normalize(&mut update, media_root);
    }
    emit(HermesHarnessEvent { request_id: request_id.into(), session_id: sid.into(),
        kind: "background_turn".into(), text: None,
        payload: json!({"turn": info, "kind": if is_permission { "permission_request".to_string() } else { update_kind(&update) }, "event":update,
            "text": update_text(&update)}) });
    if phase == "finished" {
        if let Ok(mut p) = permissions.lock() { p.finish(request_id); }
        if cancellations.lock().ok().and_then(|mut e| e.remove(request_id)).is_some() {
            active_calls.fetch_sub(1, Ordering::AcqRel);
        }
    }
    true
}

// Window delivery is an output boundary, separate from the Hermes process
// owner. The actor uses this same context in shipping native runs and isolated
// real-release checks; process, session, permission and reservation logic is shared.
struct HarnessRuntimeContext {
    session_cwd: PathBuf,
    selected_model: Option<String>,
    profile_home: Option<PathBuf>,
    /// A named profile's worker owner, as opposed to the companion.
    profile: Option<String>,
    task: Option<Value>,
    media_root: Option<PathBuf>,
    presentation: Option<crate::hermes_presentation::PresentationContext>,
    emit: Arc<dyn Fn(HermesHarnessEvent) + Send + Sync>,
}

fn session_model_matches(current: Option<&str>, selected: &str) -> bool {
    let bare = selected.strip_prefix("custom:").unwrap_or(selected);
    current.is_some_and(|model| {
        let current_bare = model.strip_prefix("custom:").unwrap_or(model);
        model == selected
            || current_bare == bare
            || model.ends_with(&format!(":{selected}"))
            || current_bare.ends_with(&format!(":{bare}"))
    })
}

impl HarnessRuntimeContext {
    fn is_companion(&self) -> bool {
        self.task.is_none()
            && (self.profile.as_deref() == Some("assistant-companion")
                || (self.profile.is_none() && self.profile_home.is_some()))
    }

    fn for_app(app: tauri::AppHandle) -> Result<Self, String> {
        Ok(Self {
            session_cwd: hermes_session_cwd(&app)?,
            selected_model: None,
            profile_home: None,
            profile: None,
            task: None,
            media_root: app.path().app_local_data_dir().ok().map(|root| root.join("tool-result-images")),
            presentation: crate::hermes_presentation::PresentationContext::for_app(&app),
            emit: Arc::new(move |event| { let _ = app.emit("assistant://harness-event", event); }),
        })
    }
}

fn run_harness_actor(
    context: HarnessRuntimeContext,
    mut paths: HermesPaths,
    commands: mpsc::Receiver<HarnessCommand>,
    permission_decisions: Arc<Mutex<PermissionMailbox>>,
    cancellations: Arc<Mutex<HashMap<String, Arc<AtomicBool>>>>,
    active_calls: Arc<AtomicUsize>,
) {
    let mut process: Option<AcpProcess> = None;
    let companion = context.is_companion();
    let mut fabric_contract = if companion { FabricCliContract::disabled() } else { FabricCliContract::inspect(&paths.fabric_path) };
    let mut fabric_daemon = if fabric_contract.mcp_args.is_empty() {
        eprintln!("[assistant-fabric] bundled Fabric lacks managed credentials and daemon proxy support; Fabric tools are unavailable");
        None
    } else {
        let daemon = if context.task.is_some() || context.profile.is_some() {
            // The root actor is the only daemon/key owner. A specialist may
            // borrow its live generation; it must never launch another owner.
            if context.presentation.as_ref().and_then(|owner| owner.caller.as_ref()).and_then(|caller| caller.public_key()).is_some()
                && std::net::TcpStream::connect(fabric_contract.daemon_ready_address).is_ok() {
                Ok(FabricDaemon { child: None, _presentation: None })
            } else {
                Err("Managed Fabric owner is unavailable; specialist Fabric tools are disabled.".into())
            }
        } else {
            ensure_fabric_daemon(&paths, &fabric_contract,
                context.presentation.as_ref().and_then(|owner| owner.caller.as_deref()),
                context.presentation.as_ref().and_then(|owner| owner.provider.clone()))
        };
        match daemon {
            Ok(daemon) => Some(daemon),
            Err(error) => {
                if context.task.is_none() && context.profile.is_none() {
                    if let Some(caller) = context.presentation.as_ref().and_then(|owner| owner.caller.as_ref()) { caller.retire(); }
                }
                eprintln!("[assistant-fabric] {error}");
                // Never start a direct MCP process after daemon failure:
                // it could reopen the legacy Keychain item per session.
                fabric_contract = FabricCliContract::disabled();
                None
            }
        }
    };
    let mut last_crash: Option<Instant> = None;
    while let Ok(command) = commands.recv() {
        if matches!(command, HarnessCommand::Stop) {
            break;
        }
        if let HarnessCommand::RetireRuntime { response } = command {
            if let Some(running) = process.as_mut() {
                if running.qualified_callbacks {
                    let permit = running.request("_assistant/companion/retire", json!({}));
                    if permit.as_ref().ok().and_then(|v| v.pointer("/result/status")).and_then(Value::as_str) != Some("ok") {
                        let _ = response.send(Err("Hermes did not confirm it is idle; update deferred.".into()));
                        continue;
                    }
                }
            }
            let retired = if let Some(mut previous) = process.take() {
                // A success receipt requires the child to be observed reaped.
                let result = previous.child.kill().and_then(|_| previous.child.wait()).map(|_| ());
                if let Err(error) = result {
                    process = Some(previous);
                    Err(format!("Hermes ACP cleanup did not finish: {error}"))
                } else { Ok(()) }
            } else { Ok(()) };
            let _ = response.send(retired);
            continue;
        }
        if process.is_none() {
            // The command's caller holds an activity reservation, preventing
            // manifest replacement. Do not wait on the startup lock here: a
            // model change can hold it while waiting for this actor to stop.
            paths = match select_managed_runtime_paths(paths.clone()) {
                Ok(current) => current,
                Err(error) => { respond_actor_error(command, error); continue; }
            };
            if let Some(crash) = last_crash {
                let remaining = StdDuration::from_secs(1).saturating_sub(crash.elapsed());
                if !remaining.is_zero() {
                    thread::sleep(remaining);
                }
            }
            let _spawn = crate::dispatch_trace::span("acp.spawn", if companion { "companion" } else { "worker" });
            match AcpProcess::spawn_owned(&context, &paths, &fabric_contract, Arc::clone(&permission_decisions), Arc::clone(&cancellations), Arc::clone(&active_calls)) {
                Ok(started) => process = Some(started),
                Err(error) => {
                    respond_actor_error(command, error);
                    last_crash = Some(Instant::now());
                    continue;
                }
            }
        }
        let outcome = match (&mut process, command) {
            (Some(process), HarnessCommand::Extension { method, params, response }) => {
                let result = process.extension(&method, params);
                let failed = result.is_err();
                let _ = response.send(result);
                failed
            }
            (Some(process), HarnessCommand::CreateSession { cwd, session_id, response }) => {
                let result = if let Some(session_id) = session_id {
                    process.load_session(&session_id, cwd.as_deref(), true)
                } else { process.create_session(cwd.as_deref()) };
                let failed = result.is_err();
                let _ = response.send(result);
                failed
            }
            (
                Some(process),
                HarnessCommand::Prompt {
                    session_id,
                    cwd,
                    request_id,
                    input,
                    conversation_persona,
                    conversation_context,
                    model_override,
                    cancellation,
                    response,
                },
            ) => {
                let result = process.prompt(
                    &context,
                    &session_id,
                    cwd.as_deref(),
                    &request_id,
                    &input,
                    conversation_persona.as_deref(),
                    conversation_context.as_ref(),
                    model_override.as_ref(),
                    &cancellation,
                    &permission_decisions,
                );
                let failed = matches!(&result, Err(AcpPromptError::Failed(_)));
                let _ = response.send(result.map_err(AcpPromptError::message));
                failed
            }
            (_, HarnessCommand::Stop) => false,
            (_, HarnessCommand::RetireRuntime { .. }) => unreachable!(),
            (None, command) => {
                respond_actor_error(command, "Hermes ACP process is unavailable.".into());
                true
            }
        };
        if outcome {
            if let Some(mut failed) = process.take() {
                terminate_child(&mut failed.child);
            }
            last_crash = Some(Instant::now());
        }
    }
    if let Some(mut process) = process {
        terminate_child(&mut process.child);
    }
    if let Some(Some(mut child)) = fabric_daemon.as_mut().map(|daemon| daemon.child.take()) {
        terminate_child(&mut child);
        if let Some(caller) = context.presentation.as_ref().and_then(|owner| owner.caller.as_ref()) { caller.retire(); }
    }
}

fn respond_actor_error(command: HarnessCommand, error: String) {
    match command {
        HarnessCommand::Extension { response, .. } => { let _ = response.send(Err(error)); }
        HarnessCommand::CreateSession { response, .. } => {
            let _ = response.send(Err(error));
        }
        HarnessCommand::Prompt { response, .. } => {
            let _ = response.send(Err(error));
        }
        HarnessCommand::Stop => {}
        HarnessCommand::RetireRuntime { response } => { let _ = response.send(Err(error)); }
    }
}

impl AcpProcess {
    fn extension(&mut self, method: &str, mut params: Value) -> Result<Value, String> {
        if matches!(method, "_assistant/companion/session" | "_assistant/team/prepare") {
            // Resolve the configured host default before Hermes can persist a
            // canonical session. Relative paths never cross the admission boundary.
            let cwd = match params.get("cwd") {
                Some(Value::String(value)) => resolve_hermes_session_cwd(Some(Path::new(value)), &self.session_cwd)?,
                None | Some(Value::Null) => resolve_hermes_session_cwd(None, &self.session_cwd)?,
                _ => return Err("Companion workspace must be a directory path.".into()),
            };
            params.as_object_mut().ok_or("Companion session parameters must be an object.")?
                .insert("cwd".into(), json!(cwd));
        }
        let result = match self.request(method, params) {
            Ok(value) => value.get("result").cloned().ok_or_else(|| "Hermes extension response is invalid.".to_string()),
            Err(error) if serde_json::from_str::<Value>(&error).ok().and_then(|value| value.get("code").and_then(Value::as_i64)) == Some(-32601) => {
                Ok(json!({"status":"unsupported","activation":"new_sessions","conflictScope":"assistant_actor"}))
            }
            Err(_) => Err("Hermes extension control is unavailable.".into()),
        };
        if matches!(method, "_assistant/companion/session" | "_assistant/team/prepare") {
            if let Ok(value) = &result {
                if let Some(sid) = value.get("sessionId").and_then(Value::as_str) {
                    let sid = sid.to_string();
                    let raw_cwd = value.get("cwd").and_then(Value::as_str).map(PathBuf::from).unwrap_or_else(|| self.session_cwd.clone());
                    let cwd = resolve_hermes_session_cwd(Some(&raw_cwd), &self.session_cwd)?;
                    if let Ok(mut sessions) = self.loaded_sessions.lock() { sessions.insert(sid.clone()); }
                    self.session_cwds.insert(sid.clone(), cwd);
                    // Registration precedes replay frames, including on an empty process.
                    let _ = self.request("_assistant/companion/replay", json!({"sessionId":sid}));
                }
            }
        }
        result
    }

    fn spawn(context: &HarnessRuntimeContext, paths: &HermesPaths, fabric_contract: &FabricCliContract) -> Result<Self, String> {
        Self::spawn_owned(context, paths, fabric_contract, Arc::new(Mutex::new(PermissionMailbox::default())),
            Arc::new(Mutex::new(HashMap::new())), Arc::new(AtomicUsize::new(0)))
    }

    fn spawn_owned(
        context: &HarnessRuntimeContext,
        paths: &HermesPaths,
        fabric_contract: &FabricCliContract,
        background_permissions: Arc<Mutex<PermissionMailbox>>,
        background_cancellations: Arc<Mutex<HashMap<String, Arc<AtomicBool>>>>,
        background_calls: Arc<AtomicUsize>,
    ) -> Result<Self, String> {
        let session_cwd = resolve_hermes_session_cwd(Some(&context.session_cwd), &context.session_cwd)?;
        ensure_owned_bot_gateway(paths);
        let profile_home = context.profile_home.as_ref().unwrap_or(&paths.hermes_home);
        if let Some(profile_name) = context.profile.as_deref() {
            ensure_bot_mode_profile_home(profile_home, profile_name);
        }
        let mut command = hermes_script_command(paths, &hermes_acp_entry_source())?;
        // The companion source exceeds Windows' 32K environment-variable limit; pass its path.
        let companion_script = python_source_file(&adapter_scripts_dir(paths), HERMES_COMPANION_SOURCE)?;
        if has_managed_profile_models(paths) {
            for key in ["HERMES_INFERENCE_PROVIDER", "HERMES_MODEL", "OPENAI_BASE_URL", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY", "NVIDIA_API_KEY"] { command.env_remove(key); }
        }
        if let Some(task) = &context.task {
            // Match the native dispatch grant boundary: this dedicated process
            // is the claimed worker, never a delegated child of its launcher.
            command.env_remove("HERMES_DELEGATED_CHILD_CONTEXT").env_remove("HERMES_TUI");
            command.env("ASSISTANT_HERMES_TASK", task.to_string());
            if let Some(environment) = task.get("environment").and_then(Value::as_object) {
                for (key, value) in environment {
                    if let Some(value) = value.as_str() { command.env(key, value); }
                }
            }
        }
        // No caller private key enters the harness. Remove inherited metadata
        // configuration and select only the actual native daemon generation.
        command.env_remove("ASSISTANT_FABRIC_CALLER_PUBLIC_KEY");
        command.env_remove("ASSISTANT_DESKTOP_ADMISSION_VERSION");
        if context.presentation.as_ref().is_some_and(|owner| owner.caller.is_some()) {
            command.env("ASSISTANT_DESKTOP_ADMISSION_VERSION", "1");
        }
        command.env_remove("ASSISTANT_FABRIC_MCP_SERVERS");
        if !fabric_contract.mcp_args.is_empty() {
            if let Some(key) = context.presentation.as_ref().and_then(|owner| owner.caller.as_ref()).and_then(|caller| caller.public_key()) {
                command.env("ASSISTANT_FABRIC_CALLER_PUBLIC_KEY", key);
                // Direct Bot/task session creation does not traverse session/new.
                // Supply the same native ACP definition without credentials or
                // model-controlled server configuration.
                command.env("ASSISTANT_FABRIC_MCP_SERVERS", fabric_mcp_servers(
                    &paths.fabric_path.display().to_string(), &fabric_contract.mcp_args, &paths.fabric_secret_dir,
                ).to_string());
            }
        }
        let mut child = command
            .current_dir(&session_cwd)
            .envs(scoped_env(paths))
            .envs(if has_managed_profile_models(paths) { Vec::new() } else if context.is_companion() || read_companion_binding(paths).is_some_and(|value| value["enabled"] == true) { vec![("HERMES_INFERENCE_PROVIDER".into(), "ollama".into()), ("OPENAI_API_KEY".into(), "no-key-required".into())] } else { provider_env() })
            .env("HERMES_HOME", profile_home)
            .env("ASSISTANT_HERMES_ROOT", &paths.hermes_home)
            .env("ASSISTANT_HERMES_ADAPTER_DIGEST", format!("{:x}", Sha256::digest([HERMES_MODELS_SOURCE, HERMES_TEAM_SOURCE, HERMES_COMPANION_SOURCE, HERMES_ACP_LIFECYCLE_SOURCE, include_str!("hermes_backend.rs")].concat().as_bytes())))
            .env("HERMES_KANBAN_HOME", &paths.hermes_home)
            .env("ASSISTANT_HERMES_ROLE", if context.task.is_some() { "task" } else if context.is_companion() { "companion" } else { "worker" })
            .env("ASSISTANT_COMPANION_SOURCE_PATH", &companion_script)
            .env_remove("ASSISTANT_COMPANION_SOURCE")
            .env("FABRIC_SIGNING_KEY_REF", product_identity().fabric_signing_key_ref.as_str())
            .env("FABRIC_DAEMON_TOKEN_SERVICE", product_identity().fabric_token_service.as_str())
            .env("FABRIC_MANAGED_SECRET_DIR", &paths.fabric_secret_dir)
            .env("FABRIC_DATABASE", &paths.fabric_database)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|error| error.to_string())?;
        let stdin = Arc::new(Mutex::new(child
            .stdin
            .take()
            .ok_or_else(|| "Hermes ACP stdin unavailable.".to_string())?));
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "Hermes ACP stdout unavailable.".to_string())?;
        let stderr = child.stderr.take();
        let (sender, messages) = mpsc::channel();
        let attached_sessions = Arc::new(Mutex::new(HashSet::new()));
        let reader_sessions = Arc::clone(&attached_sessions);
        let loading_session = Arc::new(Mutex::new(None::<String>));
        let reader_loading_session = Arc::clone(&loading_session);
        let original_emit = Arc::clone(&context.emit);
        let native_presentation = context.presentation.clone();
        let reader_emit: Arc<dyn Fn(HermesHarnessEvent) + Send + Sync> = Arc::new(move |event| {
            // Only events already validated by route_background_message reach
            // this boundary. Native callbacks, not the public event bus, admit runs.
            if event.kind == "background_turn" {
                if let Some(owner) = &native_presentation {
                    match event.payload.pointer("/turn/phase").and_then(Value::as_str) {
                        Some("started") => owner.observe(crate::NativeHermesExecutionPhase::Started, &event.request_id, &event.session_id),
                        Some("finished") => owner.observe(crate::NativeHermesExecutionPhase::Ended, &event.request_id, &event.session_id),
                        _ => {},
                    }
                }
            }
            original_emit(event);
        });
        let active_prompt = Arc::new(Mutex::new(None));
        let reader_owner = Arc::clone(&active_prompt);
        let reader_stdin = Arc::clone(&stdin);
        let reader_media_root = context.media_root.clone();
        let reader_workspace = context.session_cwd.clone();
        let reader_presentation = context.presentation.clone();
        let is_companion = context.is_companion();
        let bot_wakeback = Arc::new(Mutex::new(BotModeWakebackTracker::default()));
        let reader_wakeback = Arc::clone(&bot_wakeback);
        let reader_alive = Arc::new(AtomicBool::new(true));
        if is_companion {
            let flusher_wakeback = Arc::clone(&bot_wakeback);
            let flusher_owner = Arc::clone(&active_prompt);
            let flusher_emit = Arc::clone(&reader_emit);
            let flusher_alive = Arc::clone(&reader_alive);
            let hermes_home = paths.hermes_home.clone();
            thread::spawn(move || {
                while flusher_alive.load(Ordering::Acquire) {
                    thread::sleep(StdDuration::from_millis(250));
                    if !flusher_alive.load(Ordering::Acquire) { break; }
                    let prompt_idle = flusher_owner.lock().ok().is_some_and(|owner| owner.is_none());
                    let events = flusher_wakeback
                        .lock()
                        .ok()
                        .map(|mut tracker| {
                            let mut events = tracker.observe_worker_receipts(&hermes_home);
                            if prompt_idle && tracker.holds_text() {
                                let running = companion_turn_running(&hermes_home);
                                events.extend(tracker.flush_if_settled(Instant::now(), StdDuration::from_millis(1200), running));
                            }
                            events
                        })
                        .unwrap_or_default();
                    for event in events {
                        flusher_emit(event);
                    }
                }
            });
        }
        thread::spawn(move || {
            let cleanup_cancellations = Arc::clone(&background_cancellations);
            let cleanup_permissions = Arc::clone(&background_permissions);
            let cleanup_calls = Arc::clone(&background_calls);
            let cleanup_emit = Arc::clone(&reader_emit);
            let generation = Arc::new(Mutex::new(HashMap::<String, Value>::new()));
            let cleanup_generation = Arc::clone(&generation);
            let cleanup_wakeback = Arc::clone(&reader_wakeback);
            let wakeback_emit = Arc::clone(&reader_emit);
            read_rpc_stream(stdout, sender, move |message| {
            if message.get("method").and_then(Value::as_str) == Some("_assistant/desktop/admission") {
                let result = (|| {
                    let request: crate::hermes_desktop_admission::DesktopAdmissionRequest = serde_json::from_value(
                        message.get("params").cloned().ok_or("Desktop admission parameters are missing.")?
                    ).map_err(|_| "Invalid desktop admission parameters.")?;
                    // A finish receipt can arrive after cancellation; it can only
                    // retire its existing permit, never admit another action.
                    if matches!(request.operation.as_str(), "begin" | "observe") {
                        native_execution_owned(&request.session_id, &request.request_id, &reader_owner, &generation, &background_cancellations)?;
                    }
                    reader_presentation.as_ref().ok_or("Native desktop admission is unsupported.")?.desktop_request(&request)
                })();
                if let Some(id) = message.get("id") {
                    let response = match result { Ok(reply) => json!({"jsonrpc":"2.0", "id":id, "result":reply}),
                        Err(error) => json!({"jsonrpc":"2.0", "id":id, "error":{"code":-32001,"message":error}}) };
                    let _ = write_rpc(&reader_stdin, response);
                }
                return true;
            }
            if message.get("method").and_then(Value::as_str) == Some("_assistant/fabric/attest") {
                let result = native_fabric_attestation(message, reader_presentation.as_ref(), &reader_owner, &generation, &background_cancellations);
                if let Some(id) = message.get("id") {
                    let response = match result { Ok(proof) => json!({"jsonrpc":"2.0", "id":id, "result":proof}),
                        Err(_) => json!({"jsonrpc":"2.0", "id":id, "error":{"code":-32001,"message":"Fabric caller is unsupported or no longer owned by this native execution."}}) };
                    let _ = write_rpc(&reader_stdin, response);
                }
                return true;
            }
            if route_background_message(message, &reader_stdin, &reader_emit,
                &background_permissions, &background_cancellations, &background_calls, reader_media_root.as_deref(), &reader_workspace, reader_presentation.as_ref()) {
                if let Some(info) = message.pointer("/params/update/_meta/assistantBotTurn").or_else(|| message.pointer("/params/_meta/assistantBotTurn")) {
                    if let Some(id) = info.get("requestId").and_then(Value::as_str).filter(|id| id.starts_with("bot:")
                        && info.get("version").and_then(Value::as_u64) == Some(1)
                        && info.get("role").and_then(Value::as_str) == Some("worker")
                        && info.get("sessionId").and_then(Value::as_str) == message.pointer("/params/sessionId").and_then(Value::as_str)) {
                        if let Ok(mut owned) = generation.lock() {
                            if info.get("phase").and_then(Value::as_str) == Some("finished") { owned.remove(id); }
                            else { owned.insert(id.into(), info.clone()); }
                        }
                    }
                }
                return true;
            }
            if message.get("method").and_then(Value::as_str) == Some("session/request_permission") {
                let owned = reader_owner.lock().ok().is_some_and(|owner| owner.as_ref().is_some_and(|owner: &ActivePromptOwner| {
                    !owner.cancellation.load(Ordering::Acquire)
                        && acp_message_belongs_to_prompt(message, &owner.session_id, &owner.request_id, owner.require_tag)
                }));
                if !owned {
                    if let Some(id) = message.get("id").and_then(Value::as_i64) {
                        let _ = write_rpc(&reader_stdin, json!({ "jsonrpc": "2.0", "id": id,
                            "result": { "outcome": { "outcome": "cancelled" } } }));
                    }
                    return true;
                }
            }
            if let Some(completion) = message.pointer("/params/update/_meta/assistantCompletion") {
                // Completion receipts are independent of whichever prompt is active.
                // Consume malformed receipt frames too: never treat them as prose.
                if let Some(event) = native_completion_event(message, completion, &reader_sessions) {
                    reader_emit(event);
                }
                return true;
            }
            if is_companion && message.get("method").and_then(Value::as_str) == Some("session/update") {
                let prompt_idle = reader_owner.lock().ok().is_some_and(|owner| owner.is_none());
                if prompt_idle {
                    if let Some(sid) = message.pointer("/params/sessionId").and_then(Value::as_str) {
                        let attached = reader_sessions.lock().ok().is_some_and(|set| set.contains(sid));
                        if attached {
                            let update = message.pointer("/params/update").unwrap_or(&Value::Null);
                            if update.get("sessionUpdate").and_then(Value::as_str) == Some("agent_message_chunk") {
                                // Hermes streams stored prose during session/load. Avatar
                                // already has this history in its conversation store.
                                if reader_loading_session.lock().ok().is_some_and(|loading| loading.as_deref() == Some(sid)) {
                                    return true;
                                }
                                if let Some(text) = update_text(update) {
                                    let message_id = update.get("messageId").and_then(Value::as_str);
                                    let flushed = reader_wakeback
                                        .lock()
                                        .ok()
                                        .map(|mut tracker| tracker.push_idle_chunk(sid, message_id, text, Instant::now()))
                                        .unwrap_or_default();
                                    for event in flushed {
                                        wakeback_emit(event);
                                    }
                                }
                                return true;
                            }
                        }
                    }
                }
            }
            false
        });
            reader_alive.store(false, Ordering::Release);
            if let Ok(mut tracker) = cleanup_wakeback.lock() {
                for event in tracker.flush_now() {
                    cleanup_emit(event);
                }
            }
            // Unknown outcomes terminate their product projections, never authorize replay.
            if let (Ok(mut requests), Ok(mut owned)) = (cleanup_cancellations.lock(), cleanup_generation.lock()) {
                for (id, mut info) in owned.drain() {
                    if requests.remove(&id).is_some() {
                        if let Ok(mut mailbox) = cleanup_permissions.lock() { mailbox.finish(&id); }
                        cleanup_calls.fetch_sub(1, Ordering::AcqRel);
                    }
                    let sid = info.get("sessionId").and_then(Value::as_str).unwrap_or("").to_string();
                    info["phase"] = json!("finished"); info["status"] = json!("ambiguous"); info["text"] = json!("");
                    cleanup_emit(HermesHarnessEvent { request_id:id, session_id:sid, kind:"background_turn".into(), text:None,
                        payload:json!({"turn":info,"kind":"session","event":{}}) });
                }
            };
        });
        if let Some(stderr) = stderr {
            thread::spawn(move || {
                for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                    eprintln!("[assistant-hermes-acp] {line}");
                }
            });
        }
        let mut process = Self {
            child,
            stdin,
            active_prompt,
            messages,
            next_id: 1,
            loaded_sessions: attached_sessions,
            loading_session,
            qualified_callbacks: false,
            is_companion,
            profile_home: profile_home.to_path_buf(),
            bot_chat_titled: HashSet::new(),
            bot_wakeback,
            selected_model: context.selected_model.clone(),
            session_models: HashMap::new(),
            session_cwds: HashMap::new(),
            fabric_command: paths.fabric_path.display().to_string(),
            fabric_mcp_args: fabric_contract.mcp_args.clone(),
            fabric_secret_dir: paths.fabric_secret_dir.clone(),
            session_cwd,
            hermes_cli: (paths.hermes_path.clone(), {
                let mut environment = scoped_env(paths);
                for (name, value) in [("HERMES_HOME", profile_home), ("ASSISTANT_HERMES_ROOT", &paths.hermes_home), ("HERMES_KANBAN_HOME", &paths.hermes_home)] {
                    environment.push((name.into(), value.display().to_string()));
                }
                environment
            }),
            pending_models: HashMap::new(),
        };
        let initialization = process.request(
            "initialize",
            json!({
                "protocolVersion": 1,
                "clientCapabilities": {
                    "fs": { "readTextFile": false, "writeTextFile": false },
                    "terminal": false
                },
                "clientInfo": {
                    "name": "openrtc-avatar",
                    "title": "Avatar",
                    "version": "0.0.0"
                }
            }),
        )?;
        process.qualified_callbacks = initialization.pointer("/result/_meta/assistantCapabilities/callbackIdentity").and_then(Value::as_u64) == Some(1);
        Ok(process)
    }

    fn find_bot_chat_session(&mut self, cwd: &Path) -> Option<String> {
        let extract = |response: Value| -> Option<String> {
            let sessions = response.pointer("/result/sessions").and_then(Value::as_array)?;
            sessions.iter().find_map(|entry| {
                let title = entry.get("title").and_then(Value::as_str).map(str::trim);
                let sid = entry.get("sessionId").and_then(Value::as_str).map(str::trim);
                (title == Some(HERMES_BOT_CHAT_TITLE)).then_some(sid).flatten().map(str::to_string)
            })
        };
        if let Ok(response) = self.request("session/list", json!({ "cwd": cwd.display().to_string() })) {
            if let Some(found) = extract(response) {
                return Some(found);
            }
        }
        // Sessions migrated across app directories or cwd casing still belong
        // to the same profile's state.db; fall back to an unfiltered list.
        let response = self.request("session/list", json!({})).ok()?;
        extract(response)
    }

    fn ensure_bot_chat_title(&mut self, session_id: &str) -> Result<(), String> {
        if self.bot_chat_titled.contains(session_id) {
            return Ok(());
        }
        // Hermes answers this command in prose, which is not something the agent said.
        *self.loading_session.lock().map_err(|error| error.to_string())? = Some(session_id.to_string());
        let titled = self.request(
            "session/prompt",
            json!({
                "sessionId": session_id,
                "prompt": [{ "type": "text", "text": format!("/title {HERMES_BOT_CHAT_TITLE}") }]
            }),
        );
        *self.loading_session.lock().map_err(|error| error.to_string())? = None;
        titled?;
        self.bot_chat_titled.insert(session_id.to_string());
        Ok(())
    }

    fn create_session(&mut self, cwd: Option<&Path>) -> Result<String, String> {
        let cwd = resolve_hermes_session_cwd(cwd, &self.session_cwd)?;
        if self.is_companion {
            let retired = retired_companion_sessions(&self.profile_home);
            if let Some(existing) = self.find_bot_chat_session(&cwd).filter(|id| !retired.contains(id)) {
                if self.load_session(&existing, Some(&cwd), false).is_ok() {
                    self.bot_chat_titled.insert(existing.clone());
                    return Ok(existing);
                }
            }
        }
        let response = self.request(
            "session/new",
            session_params(
                None,
                &cwd,
                &self.fabric_command,
                &self.fabric_mcp_args,
                &self.fabric_secret_dir,
            ),
        )?;
        let session_id = response
            .get("result")
            .and_then(|result| result.get("sessionId"))
            .and_then(Value::as_str)
            .ok_or_else(|| "Hermes ACP did not return a session id.".to_string())?
            .to_string();
        if let Some(current) = response.pointer("/result/models/currentModelId").and_then(Value::as_str) {
            self.session_models.insert(session_id.clone(), current.to_string());
        }
        self.loaded_sessions.lock().map_err(|error| error.to_string())?.insert(session_id.clone());
        self.session_cwds.insert(session_id.clone(), cwd);
        if self.is_companion {
            let _ = self.ensure_bot_chat_title(&session_id);
        }
        Ok(session_id)
    }

    fn align_session_model(&mut self, session_id: &str, target: &str) -> Result<(), String> {
        let current = self.session_models.get(session_id).map(String::as_str);
        if session_model_matches(current, target) {
            return Ok(());
        }
        self.request("session/set_model", json!({"sessionId": session_id, "modelId": target}))?;
        self.session_models.insert(session_id.to_string(), target.to_string());
        Ok(())
    }

    /// The person was told the lost reply was not replayed, so their next message
    /// is the acknowledgement Hermes asks for. Hermes keeps the lost input in the
    /// transcript and does not run it again.
    fn discard_lost_turn(&self, session_id: &str) -> Result<(), String> {
        let (hermes, environment) = &self.hermes_cli;
        match probe_output_with_env(hermes, &["sessions", "discard", session_id, "--yes"], HERMES_DISCARD_TIMEOUT, environment) {
            Some((true, _)) => {
                eprintln!("[assistant-hermes] discarded a lost turn so its chat can continue");
                Ok(())
            }
            _ => Err("Hermes could not discard the reply it lost when it stopped, so this chat is still paused.".into()),
        }
    }

    fn ensure_session(&mut self, session_id: &str, cwd: Option<&Path>) -> Result<String, String> {
        self.load_session(session_id, cwd, false)
    }

    fn load_session(&mut self, session_id: &str, cwd: Option<&Path>, replay: bool) -> Result<String, String> {
        let cwd = resolve_hermes_session_cwd(cwd, &self.session_cwd)?;
        let mut target_id = session_id.to_string();
        // A session a companion session epoch retired is never loaded, and never
        // titled Bot Chat again: the companion starts a fresh one instead.
        if self.is_companion && retired_companion_sessions(&self.profile_home).contains(&target_id) {
            return self.create_session(Some(&cwd));
        }
        if self.is_companion && !self.bot_chat_titled.contains(&target_id) {
            if let Some(canonical) = self.find_bot_chat_session(&cwd) {
                self.bot_chat_titled.insert(canonical.clone());
                target_id = canonical;
            }
        }
        let session_id = target_id.as_str();
        if self.loaded_sessions.lock().map_err(|error| error.to_string())?.contains(session_id) {
            if self.session_cwds.get(session_id) != Some(&cwd) {
                return Err("Hermes session working directory changed unexpectedly.".into());
            }
            if !replay { return Ok(target_id); }
        }
        *self.loading_session.lock().map_err(|error| error.to_string())? = Some(session_id.to_string());
        self.loaded_sessions.lock().map_err(|error| error.to_string())?.insert(session_id.to_string());
        let response = self.request(
            "session/load",
            session_params(
                Some(session_id),
                &cwd,
                &self.fabric_command,
                &self.fabric_mcp_args,
                &self.fabric_secret_dir,
            ),
        );
        *self.loading_session.lock().map_err(|error| error.to_string())? = None;
        let response = match response {
            Ok(response) if response.get("result").is_some_and(|result| !result.is_null()) => response,
            result => {
                self.loaded_sessions.lock().map_err(|error| error.to_string())?.remove(session_id);
                return Err(result.err().unwrap_or_else(|| "Hermes session is no longer available.".into()));
            }
        };
        if response.get("result").is_none_or(Value::is_null) {
            return Err("Hermes session is no longer available.".into());
        }
        if let Some(current) = response.pointer("/result/models/currentModelId").and_then(Value::as_str) {
            self.session_models.insert(session_id.to_string(), current.to_string());
        }
        // Restored ACP sessions retain their previous model. The host picker is
        // the current selection owner; align through Hermes' stock idle-session
        // model command while retaining the same session and history.
        if let Some(model) = self.selected_model.clone() {
            match self.align_session_model(session_id, &model) {
                Ok(()) => {}
                // The chat still opens. Only a new message decides about the lost turn.
                Err(error) if refused_for_lost_turn(&error) => {
                    self.pending_models.insert(session_id.to_string(), model);
                }
                Err(error) => {
                    self.loaded_sessions.lock().map_err(|error| error.to_string())?.remove(session_id);
                    return Err(error);
                }
            }
        }
        self.session_cwds.insert(session_id.to_string(), cwd.clone());
        if self.is_companion && !self.bot_chat_titled.contains(session_id) {
            let _ = self.ensure_bot_chat_title(session_id);
        }
        Ok(target_id)
    }

    fn prompt(
        &mut self,
        context: &HarnessRuntimeContext,
        session_id: &str,
        cwd: Option<&Path>,
        request_id: &str,
        input: &str,
        conversation_persona: Option<&str>,
        conversation_context: Option<&Value>,
        model_override: Option<&Value>,
        cancellation: &Arc<AtomicBool>,
        permission_decisions: &Mutex<PermissionMailbox>,
    ) -> Result<String, AcpPromptError> {
        // Named profiles (including `assistant-companion`) own their SOUL.md directly
        // inside their profile home, so stock Hermes ACP -> Gateway needs no legacy
        // callback persona wrapper.
        let conversation_persona = if context.profile.is_some() && !self.qualified_callbacks {
            None
        } else {
            if conversation_persona.is_some() && !self.qualified_callbacks {
                return Err("This Hermes release does not support the companion personality adapter.".into());
            }
            conversation_persona
        };
        let span = crate::dispatch_trace::span("acp.prompt", "");
        if self.is_companion {
            let pending_wakeback = self
                .bot_wakeback
                .lock()
                .ok()
                .map(|mut tracker| tracker.flush_now())
                .unwrap_or_default();
            for event in pending_wakeback {
                (context.emit)(event);
            }
        }
        let session_id = self.ensure_session(session_id, cwd)?;
        let session_id = session_id.as_str();
        let pending_model = self.pending_models.remove(session_id);
        if let Some(target_model) = context.profile.as_deref().and_then(configured_profile_model).or(pending_model) {
            if let Err(error) = self.align_session_model(session_id, &target_model) {
                if !refused_for_lost_turn(&error) { return Err(error.into()); }
                self.discard_lost_turn(session_id)?;
                self.align_session_model(session_id, &target_model)?;
            }
        }
        span.mark("session");
        let mut presentation_lease = context.presentation.as_ref().map(|owner| owner.begin(request_id, session_id));
        *self.active_prompt.lock().map_err(|error| error.to_string())? = Some(ActivePromptOwner {
            session_id: session_id.into(), request_id: request_id.into(), require_tag: self.qualified_callbacks,
            cancellation: Arc::clone(cancellation),
        });
        let _owner = ActivePromptGuard(Arc::clone(&self.active_prompt));
        let mut rpc_id = self.next_rpc_id();
        let mut submission = json!({
            "jsonrpc": "2.0",
            "id": rpc_id,
            "method": "session/prompt",
            "params": {
                "sessionId": session_id,
                "_meta": { "assistantPromptRequestId": request_id, "assistantConversationPersona": conversation_persona, "assistantConversationContext": conversation_context, "assistantConversationId": conversation_context.and_then(|v| v.get("conversationId")), "assistantModelOverride": model_override },
                "prompt": [{ "type": "text", "text": input }]
            }
        });
        self.write(submission.clone())?;
        let mut prompt_started_at = Instant::now();
        let mut first_output_at: Option<Instant> = None;
        let mut discarded = false;
        span.mark("submitted");
        let mut first_update = true;
        let mut first_text = true;
        let mut reply = String::new();
        let mut cancel_sent_at: Option<Instant> = None;
        let mut pending_permissions = HashSet::new();
        let mut open_tool_calls: HashMap<String, (String, Option<Value>)> = HashMap::new();
        loop {
            if cancellation.load(Ordering::Acquire) && cancel_sent_at.is_none() {
                // Retire presentation immediately; an unacknowledged input must
                // never leave a convincing marker from a cancelled execution.
                drop(presentation_lease.take());
                permission_decisions.lock().map_err(|error| error.to_string())?.finish(request_id);
                for permission_id in pending_permissions.drain() {
                    self.write(json!({
                        "jsonrpc": "2.0", "id": permission_id,
                        "result": { "outcome": { "outcome": "cancelled" } }
                    }))?;
                }
                self.write(json!({
                    "jsonrpc": "2.0",
                    "method": "session/cancel",
                    "params": { "sessionId": session_id }
                }))?;
                cancel_sent_at = Some(Instant::now());
            }
            if cancel_sent_at.is_some_and(|sent| sent.elapsed() >= StdDuration::from_secs(10)) {
                return Err("Hermes did not acknowledge cancellation within ten seconds.".into());
            }
            self.flush_permission_decisions(permission_decisions, request_id, &mut pending_permissions)?;
            let message = match self.messages.recv_timeout(StdDuration::from_millis(50)) {
                Ok(message) => message?,
                Err(mpsc::RecvTimeoutError::Timeout) => continue,
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    return Err("Hermes ACP closed stdout.".into());
                }
            };
            match message.get("method").and_then(Value::as_str) {
                Some("session/update") => {
                    // ACP updates name their owning session. Never relabel a late
                    // update from another session as this foreground invocation.
                    if !acp_message_belongs_to_prompt(&message, session_id, request_id, self.qualified_callbacks) {
                        continue;
                    }
                    let mut update = message
                        .get("params")
                        .and_then(|params| params.get("update"))
                        .cloned()
                        .unwrap_or(Value::Null);
                    if update.get("sessionUpdate").and_then(Value::as_str) == Some("tool_call") {
                        if let Some(call_id) = update.get("toolCallId").and_then(Value::as_str) {
                            let title = update.get("title").and_then(Value::as_str).unwrap_or("").to_string();
                            let raw_input = update.get("rawInput").cloned();
                            open_tool_calls.insert(call_id.to_string(), (title, raw_input));
                        }
                    }
                    if update.get("sessionUpdate").and_then(Value::as_str) == Some("tool_call_update") {
                        crate::hermes_reports::normalize(&mut update, &context.session_cwd, context.media_root.as_deref());
                        crate::hermes_result_media::normalize(&mut update, context.media_root.as_deref());
                        if self.is_companion {
                            if let Some(call_id) = update.get("toolCallId").and_then(Value::as_str) {
                                let tracked = open_tool_calls.get(call_id).cloned();
                                let title = update
                                    .get("title")
                                    .and_then(Value::as_str)
                                    .map(str::to_string)
                                    .or_else(|| tracked.as_ref().map(|(t, _)| t.clone()))
                                    .unwrap_or_default();
                                let raw_input = update
                                    .get("rawInput")
                                    .or_else(|| tracked.as_ref().and_then(|(_, input)| input.as_ref()));
                                let dispatches = parse_bot_mode_dm_dispatch(
                                    session_id,
                                    request_id,
                                    &title,
                                    raw_input,
                                    &update,
                                );
                                for dispatch in dispatches {
                                    (context.emit)(bot_mode_background_turn_event(&dispatch, "offered", None, None));
                                    if let Ok(mut tracker) = self.bot_wakeback.lock() {
                                        tracker.record_dispatch(dispatch);
                                    }
                                }
                                if matches!(update.get("status").and_then(Value::as_str), Some("completed" | "failed")) {
                                    open_tool_calls.remove(call_id);
                                }
                                if update.pointer("/rawOutput/avatarBotDeliveries").is_some() {
                                    if let Some(object) = update.as_object_mut() { object.remove("rawOutput"); }
                                }
                            }
                        }
                    }
                    let text = update_text(&update).map(str::to_string);
                    if first_output_at.is_none() && update_has_output(&update) {
                        first_output_at = Some(Instant::now());
                    }
                    if std::mem::take(&mut first_update) { span.mark("first_update"); }
                    if text.as_deref().is_some_and(|text| !text.is_empty()) && update_kind(&update) == "agent_message_chunk"
                        && std::mem::take(&mut first_text) { span.mark("first_text"); }
                    if let Some(text) = &text {
                        // Live text only. A retried or superseded attempt streams here too, and the ACP
                        // client appends a settled final it did not recognise, so this is not the reply
                        // to store: `prompt_session` replaces it with Hermes' stored final.
                        reply.push_str(text);
                    }
                    (context.emit)(HermesHarnessEvent {
                        request_id: request_id.into(),
                        session_id: session_id.into(),
                        kind: update_kind(&update),
                        text,
                        payload: update,
                    });
                }
                Some("session/request_permission") => {
                    let permission_id = message
                        .get("id")
                        .and_then(Value::as_i64)
                        .ok_or_else(|| "Hermes permission request missing id.".to_string())?;
                    if cancellation.load(Ordering::Acquire) || !acp_message_belongs_to_prompt(&message, session_id, request_id, self.qualified_callbacks) {
                        // Unowned or cancelled approvals must not be presented or left waiting
                        // for a decision against a different conversation.
                        self.write(json!({
                            "jsonrpc": "2.0", "id": permission_id,
                            "result": { "outcome": { "outcome": "cancelled" } }
                        }))?;
                        continue;
                    }
                    permission_decisions.lock().map_err(|error| error.to_string())?
                        .register(request_id, permission_id, &message)?;
                    pending_permissions.insert(permission_id);
                    (context.emit)(HermesHarnessEvent {
                        request_id: request_id.into(),
                        session_id: session_id.into(),
                        kind: "permission_request".into(),
                        text: None,
                        payload: message,
                    });
                }
                _ if message.get("id").and_then(Value::as_i64) == Some(rpc_id) => {
                    for permission_id in pending_permissions.drain() {
                        self.write(json!({ "jsonrpc": "2.0", "id": permission_id,
                            "result": { "outcome": { "outcome": "cancelled" } } }))?;
                    }
                    if let Some(error) = message.get("error") {
                        let error = error.to_string();
                        if discarded || cancel_sent_at.is_some() || !refused_for_lost_turn(&error) {
                            return Err(error.into());
                        }
                        // Nothing was submitted: clear the lost turn and ask once more.
                        self.discard_lost_turn(session_id)?;
                        discarded = true;
                        rpc_id = self.next_rpc_id();
                        submission["id"] = json!(rpc_id);
                        self.write(submission.clone())?;
                        prompt_started_at = Instant::now();
                        first_output_at = None;
                        continue;
                    }
                    if cancel_sent_at.is_some()
                        || message.pointer("/result/stopReason").and_then(Value::as_str) == Some("cancelled")
                    {
                        // The matching prompt response settles cancellation. The
                        // ACP process and its loaded sessions remain reusable.
                        return Err(AcpPromptError::Cancelled);
                    }
                    let duration_ms = prompt_started_at.elapsed().as_millis().min(u64::MAX as u128) as u64;
                    let decode_duration_ms = first_output_at.map(|t| t.elapsed().as_millis().min(u64::MAX as u128) as u64);
                    if let Some(metrics) = acp_prompt_metrics(&message, duration_ms, decode_duration_ms) {
                        (context.emit)(HermesHarnessEvent {
                            request_id: request_id.into(),
                            session_id: session_id.into(),
                            kind: "metrics".into(),
                            text: None,
                            payload: metrics,
                        });
                    }
                    return Ok(reply.trim().to_string());
                }
                _ => {}
            }
        }
    }

    fn flush_permission_decisions(
        &mut self,
        decisions: &Mutex<PermissionMailbox>,
        prompt_request_id: &str,
        pending: &mut HashSet<i64>,
    ) -> Result<(), String> {
        let mut decisions = decisions.lock().map_err(|error| error.to_string())?;
        let ready = pending
            .iter()
            .filter_map(|id| decisions.take(prompt_request_id, *id).map(|decision| (*id, decision)))
            .collect::<Vec<_>>();
        drop(decisions);
        for (id, decision) in ready {
            let outcome = if decision.outcome == "selected" {
                let option_id = decision
                    .option_id
                    .ok_or_else(|| "Selected permission decision requires optionId.".to_string())?;
                json!({ "outcome": "selected", "optionId": option_id })
            } else {
                json!({ "outcome": "cancelled" })
            };
            self.write(json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": { "outcome": outcome }
            }))?;
            pending.remove(&id);
        }
        Ok(())
    }

    fn request(&mut self, method: &str, params: Value) -> Result<Value, String> {
        let id = self.next_rpc_id();
        self.write(json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }))?;
        loop {
            let message = self
                .messages
                .recv()
                .map_err(|_| "Hermes ACP closed stdout.".to_string())??;
            if message.get("id").and_then(Value::as_i64) == Some(id) {
                if let Some(error) = message.get("error") {
                    return Err(error.to_string());
                }
                return Ok(message);
            }
        }
    }

    fn next_rpc_id(&mut self) -> i64 {
        let id = self.next_id;
        self.next_id += 1;
        id
    }

    fn write(&mut self, message: Value) -> Result<(), String> {
        write_rpc(&self.stdin, message)
    }
}

fn write_rpc(stdin: &Mutex<ChildStdin>, message: Value) -> Result<(), String> {
    let mut stdin = stdin.lock().map_err(|error| error.to_string())?;
    writeln!(stdin, "{message}").map_err(|error| error.to_string())?;
    stdin.flush().map_err(|error| error.to_string())
}

fn session_params(
    session_id: Option<&str>,
    cwd: &Path,
    fabric_command: &str,
    fabric_mcp_args: &[String],
    fabric_secret_dir: &Path,
) -> Value {
    let mut params = json!({
        "cwd": cwd.display().to_string(),
        "mcpServers": fabric_mcp_servers(fabric_command, fabric_mcp_args, fabric_secret_dir)
    });
    if let Some(session_id) = session_id {
        params["sessionId"] = json!(session_id);
    }
    params
}

fn hermes_session_cwd(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let home = app
        .path()
        .home_dir()
        .map_err(|error| format!("resolve Hermes home working directory: {error}"))?;
    resolve_hermes_session_cwd(
        env::var_os("ASSISTANT_HERMES_WORKSPACE_DIR")
            .as_deref()
            .map(Path::new),
        &home,
    )
}

fn resolve_hermes_session_cwd(configured: Option<&Path>, home: &Path) -> Result<PathBuf, String> {
    let selected = configured.unwrap_or(home);
    if !selected.is_absolute() || !selected.is_dir() {
        return Err("Hermes workspace must be an existing absolute directory.".to_string());
    }
    fs::canonicalize(selected)
        .map_err(|error| format!("resolve Hermes workspace directory: {error}"))
}

fn fabric_mcp_servers(command: &str, args: &[String], secret_dir: &Path) -> Value {
    if args.is_empty() {
        return json!([]);
    }
    // Hermes intentionally filters inherited environment variables for MCP
    // children. Pass only the app-owned credential location and the scoped
    // Windows service name through ACP's explicit MCP environment contract.
    json!([{
        "name": "fabric",
        "command": command,
        "args": args,
        "env": [
            {"name": "FABRIC_MANAGED_SECRET_DIR", "value": secret_dir.display().to_string()},
            {"name": "FABRIC_DAEMON_TOKEN_SERVICE", "value": product_identity().fabric_token_service.as_str()}
        ]
    }])
}

struct FabricDaemon {
    child: Option<Child>,
    _presentation: Option<crate::avatar_presentation::NativePresentationEndpoint>,
}

fn fabric_daemon_args() -> Vec<&'static str> {
    let identity = product_identity();
    let mut args = vec!["daemon", "--bind", identity.fabric_http_address.as_str()];
    if !identity.is_baseline() {
        args.extend(["--proxy-bind", identity.fabric_proxy_address.as_str()]);
    }
    args
}

fn ensure_fabric_daemon(
    paths: &HermesPaths,
    contract: &FabricCliContract,
    caller: Option<&crate::hermes_presentation::NativeFabricCaller>,
    presentation: Option<crate::avatar_presentation::NativePresentationHandler>,
) -> Result<FabricDaemon, String> {
    if std::net::TcpStream::connect(contract.daemon_ready_address).is_ok() {
        return Ok(FabricDaemon { child: None, _presentation: None });
    }
    if let Some(directory) = paths.fabric_database.parent() {
        fs::create_dir_all(directory)
            .map_err(|error| format!("create Fabric data directory: {error}"))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(directory, fs::Permissions::from_mode(0o700))
                .map_err(|error| format!("protect Fabric data directory: {error}"))?;
        }
    }
    let mut command = crate::hidden_process::command(&paths.fabric_path);
    command.args(fabric_daemon_args());
    command.env_remove("FABRIC_MCP_CALLER_PUBLIC_KEY");
    if let Some(caller) = caller { command.env("FABRIC_MCP_CALLER_PUBLIC_KEY", caller.rotate()?); }
    let presentation = match (caller, presentation) {
        (Some(_), Some(handler)) => Some(prepare_presentation_provider(paths, handler)?),
        _ => None,
    };
    // Fabric still owns discovery, leases and policy for every provider. Naming
    // one here hides an operator's own, so that one is passed along.
    let files = paths.fabric_database.parent().ok_or_else(|| "Fabric has no data directory.".to_string())
        .and_then(crate::file_search::provider_config)
        .map_err(|error| eprintln!("[assistant-fabric] {error}")).ok();
    let providers: Vec<PathBuf> = files.into_iter().chain(presentation.as_ref().map(|provider| provider.config_path())).collect();
    if !providers.is_empty() {
        if let Some(existing) = env::var_os("FABRIC_UPSTREAM_CONFIG").filter(|value| !value.is_empty()) {
            command.arg("--upstream-config").arg(existing);
        }
    }
    for provider in providers { command.arg("--upstream-config").arg(provider); }
    let mut child = command
        .env("FABRIC_SIGNING_KEY_REF", product_identity().fabric_signing_key_ref.as_str())
        .env("FABRIC_DAEMON_TOKEN_SERVICE", product_identity().fabric_token_service.as_str())
        .env("FABRIC_MANAGED_SECRET_DIR", &paths.fabric_secret_dir)
        .env("FABRIC_DATABASE", &paths.fabric_database)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::inherit())
        .spawn()
        .map_err(|error| format!("start persistent Fabric daemon: {error}"))?;
    // The managed daemon only reads owner-only app data, so startup should
    // never wait for a Keychain authorization dialog.
    let deadline = Instant::now() + StdDuration::from_secs(10);
    while Instant::now() < deadline {
        if std::net::TcpStream::connect(contract.daemon_ready_address).is_ok() {
            return Ok(FabricDaemon { child: Some(child), _presentation: presentation });
        }
        if let Some(status) = child.try_wait().map_err(|error| error.to_string())? {
            return Err(format!("Fabric daemon exited during startup with {status}"));
        }
        thread::sleep(StdDuration::from_millis(50));
    }
    terminate_child(&mut child);
    Err("Fabric daemon did not become ready within 10 seconds.".into())
}

fn prepare_presentation_provider(paths: &HermesPaths, handler: crate::avatar_presentation::NativePresentationHandler)
    -> Result<crate::avatar_presentation::NativePresentationEndpoint, String> {
    let endpoint=crate::avatar_presentation::NativePresentationEndpoint::start(handler)?;
    let reference=format!("{}.presentation-token", product_identity().bundle_identifier);
    let mut credential=crate::hidden_process::command(&paths.fabric_path)
        .args(["secrets","set",&reference])
        .env("FABRIC_MANAGED_SECRET_DIR", &paths.fabric_secret_dir)
        .env("FABRIC_DATABASE", &paths.fabric_database)
        .stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::null()).spawn()
        .map_err(|_|"Fabric presentation credential storage is unavailable.".to_string())?;
    let written=credential.stdin.take().map(|mut input| input.write_all(endpoint.token().as_bytes()));
    if !matches!(written, Some(Ok(()))) {terminate_child(&mut credential);return Err("Fabric credential storage failed.".into());}
    let status=match credential.wait_timeout(StdDuration::from_secs(5)) {
        Ok(status) => status,
        Err(_) => { terminate_child(&mut credential); return Err("Fabric credential storage failed.".into()); }
    };
    if !status.is_some_and(|status|status.success()) {terminate_child(&mut credential);return Err("Fabric credential storage failed.".into());}
    let config=json!({"providerId":"avatar-native-presentation","executable":hermes_python_path(paths),
        "args":["-I","-c",include_str!("avatar_presentation_mcp.py"),endpoint.socket_path()],
        "envSecretRefs":{"AVATAR_PRESENTATION_TOKEN":reference},"callTimeoutSecs":8});
    let mut options=fs::OpenOptions::new();options.write(true).create_new(true);
    #[cfg(unix)] {use std::os::unix::fs::OpenOptionsExt;options.mode(0o600);}
    let mut file=options.open(endpoint.config_path()).map_err(|_|"Presentation provider configuration unavailable.")?;
    file.write_all(serde_json::to_vec(&config).map_err(|_|"Invalid presentation provider configuration.")?.as_slice())
        .map_err(|_|"Presentation provider configuration unavailable.")?;
    Ok(endpoint)
}

fn acp_message_belongs_to_session(message: &Value, session_id: &str) -> bool {
    !session_id.is_empty()
        && message.pointer("/params/sessionId").and_then(Value::as_str) == Some(session_id)
}

fn acp_message_belongs_to_prompt(message: &Value, session_id: &str, request_id: &str, require_tag: bool) -> bool {
    if !acp_message_belongs_to_session(message, session_id) { return false; }
    let tag = message.pointer("/params/update/_meta/assistantPromptRequestId")
        .or_else(|| message.pointer("/params/_meta/assistantPromptRequestId"));
    match tag {
        Some(tag) => tag.as_str() == Some(request_id),
        None => !require_tag,
    }
}

fn native_completion_event(message: &Value, completion: &Value, sessions: &Mutex<HashSet<String>>) -> Option<HermesHarnessEvent> {
    if message.get("method")?.as_str()? != "session/update" { return None; }
    let session_id = message.pointer("/params/sessionId")?.as_str()?;
    if !sessions.lock().ok()?.contains(session_id)
        || completion.get("version")?.as_u64()? != 1
        || completion.get("sessionId")?.as_str()? != session_id
        || completion.get("rowId")?.as_u64()? == 0 { return None; }
    let delivery_id = completion.get("deliveryId")?.as_str()?;
    let target = completion.get("targetSessionId")?.as_str()?;
    let text = completion.get("text")?.as_str()?;
    if delivery_id.is_empty() || delivery_id.len() > 1024 || target.is_empty()
        || target.len() > 512 || text.len() > 64 * 1024 { return None; }
    Some(HermesHarnessEvent {
        request_id: String::new(), session_id: session_id.into(),
        kind: "background_completion".into(), text: Some(text.into()), payload: completion.clone(),
    })
}

fn update_has_output(update: &Value) -> bool {
    matches!(
        update.get("sessionUpdate").and_then(Value::as_str),
        Some("agent_message_chunk" | "agent_thought_chunk")
    ) && update
        .pointer("/content/text")
        .and_then(Value::as_str)
        .is_some_and(|text| !text.is_empty())
}

fn acp_prompt_metrics(
    message: &Value,
    duration_ms: u64,
    decode_duration_ms: Option<u64>,
) -> Option<Value> {
    let usage = message.pointer("/result/usage");
    let output_tokens = usage.and_then(|u| {
        u.get("outputTokens")
            .or_else(|| u.get("output_tokens"))
            .or_else(|| u.get("completion_tokens"))
            .and_then(Value::as_u64)
    });
    let input_tokens = usage.and_then(|u| {
        u.get("inputTokens")
            .or_else(|| u.get("input_tokens"))
            .or_else(|| u.get("prompt_tokens"))
            .and_then(Value::as_u64)
    });
    if duration_ms == 0 && output_tokens.is_none() {
        return None;
    }
    let tokens_per_second = output_tokens.filter(|&tokens| tokens > 0).and_then(|tokens| {
        let elapsed_secs = decode_duration_ms
            .filter(|&ms| ms > 0)
            .or((duration_ms > 0).then_some(duration_ms))
            .map(|ms| ms as f64 / 1000.0)?;
        if elapsed_secs.is_finite() && elapsed_secs > 0.0 {
            let speed = ((tokens as f64 / elapsed_secs) * 10.0).round() / 10.0;
            speed.is_finite().then_some(speed)
        } else {
            None
        }
    });
    let mut payload = serde_json::Map::new();
    if let Some(tokens) = output_tokens {
        payload.insert("outputTokens".into(), json!(tokens));
    }
    if let Some(tokens) = input_tokens {
        payload.insert("inputTokens".into(), json!(tokens));
    }
    payload.insert("durationMs".into(), json!(duration_ms));
    if let Some(ms) = decode_duration_ms {
        payload.insert("decodeDurationMs".into(), json!(ms));
    }
    if let Some(speed) = tokens_per_second {
        payload.insert("tokensPerSecond".into(), json!(speed));
    }
    Some(Value::Object(payload))
}

fn update_text(update: &Value) -> Option<&str> {
    // ACP uses the same text shape for private thoughts and visible messages.
    // Only message chunks belong in the final reply, transcript and speech.
    if update.get("sessionUpdate").and_then(Value::as_str) != Some("agent_message_chunk") {
        return None;
    }
    update
        .get("content")
        .and_then(|content| content.get("text"))
        .and_then(Value::as_str)
}

fn update_kind(update: &Value) -> String {
    update
        .get("sessionUpdate")
        .or_else(|| update.get("type"))
        .and_then(Value::as_str)
        .unwrap_or("session_update")
        .to_string()
}

fn read_rpc_stream(stdout: std::process::ChildStdout, sender: mpsc::Sender<Result<Value, String>>, route: impl Fn(&Value) -> bool) {
    let mut reader = BufReader::new(stdout);
    loop {
        match read_rpc_message(&mut reader, 48 * 1024 * 1024) {
            Ok(Some(message)) => if !route(&message) && sender.send(Ok(message)).is_err() { return; },
            Ok(None) => break,
            Err(error) => { let _ = sender.send(Err(error)); return; }
        }
    }
    let _ = sender.send(Err("Hermes ACP closed stdout.".into()));
}

fn read_rpc_message(reader: &mut impl BufRead, limit: usize) -> Result<Option<Value>, String> {
    let mut line = Vec::new();
    let read = (&mut *reader).take((limit + 1) as u64).read_until(b'\n', &mut line)
        .map_err(|_| "Hermes ACP could not be read.")?;
    if read == 0 { return Ok(None); }
    if read > limit { return Err("Hermes ACP message exceeds the allowed size.".into()); }
    serde_json::from_slice(line.trim_ascii()).map(Some).map_err(|_| "Hermes ACP message is invalid.".into())
}

fn terminate_child(child: &mut Child) {
    let _ = child.kill();
    let _ = child.wait();
}

fn emit_progress(app: &tauri::AppHandle, step: &str, status: &str, message: &str) {
    let _ = app.emit(
        "assistant://hermes-progress",
        HermesProgressEvent {
            step: step.to_string(),
            status: status.to_string(),
            message: message.to_string(),
        },
    );
}

fn hermes_paths(app: &tauri::AppHandle) -> HermesPaths {
    let app_data = e2e_real_hermes_root().unwrap_or_else(|| app
        .path()
        .app_data_dir()
        .unwrap_or_else(|_| {
            let identity = product_identity();
            env::temp_dir().join(if identity.is_baseline() {
                "openrtc-avatar"
            } else {
                &identity.bundle_identifier
            })
        }));
    let hermes_home = app_data.join("hermes").join("home");
    let managed_bin = read_managed_release_home(&hermes_home)
        .and_then(|release| managed_release_source(&hermes_home, &release))
        .map(|source| source.join("venv").join(bin_directory()))
        .unwrap_or_else(|| app_data.join("hermes").join("bin"));
    let tool_bin_dir = match crate::runtime_installations::read(app, crate::runtime_installations::Runtime::Hermes) {
        Ok(Some(crate::runtime_installations::Selection::Existing { executable })) => executable.parent().map(Path::to_path_buf).unwrap_or_else(|| app_data.join("invalid-runtime-selection")),
        Ok(Some(crate::runtime_installations::Selection::Managed)) => managed_bin,
        Ok(None) if managed_bin.join(executable_name("hermes")).is_file() => managed_bin,
        Ok(None) => existing_hermes_bins().into_iter().next().unwrap_or(managed_bin),
        Err(_) => app_data.join("invalid-runtime-selection"),
    };
    let app_bin_dir = app_data.join("bin");
    let app_data_uv_path = app_bin_dir.join(executable_name("uv"));
    let uv_path = choose_uv_path(
        env::var("ASSISTANT_HERMES_UV_PATH").ok().as_deref(),
        app_data_uv_path,
        &bundled_uv_candidates(app),
    );
    let fabric_path = env::var("ASSISTANT_FABRIC_PATH")
        .ok()
        .and_then(|value| non_empty(&value).map(PathBuf::from))
        .or_else(|| {
            bundled_sidecar_candidates(app, "fabric")
                .into_iter()
                .find(|path| path.exists())
        })
        .unwrap_or_else(|| PathBuf::from(executable_name("fabric")));
    HermesPaths {
        uv_path,
        rg_path: app_bin_dir.join(executable_name("rg")),
        fabric_path,
        fabric_secret_dir: app_data.join("fabric").join("managed-secrets"),
        fabric_database: app_data.join("fabric").join("catalog.sqlite"),
        app_bin_dir,
        python_install_dir: app_data.join("hermes").join("python"),
        tool_dir: app_data.join("hermes").join("tools"),
        tool_bin_dir: tool_bin_dir.clone(),
        cache_dir: app_data.join("hermes").join("cache"),
        hermes_home,
        hermes_path: tool_bin_dir.join(executable_name("hermes")),
        hermes_acp_path: tool_bin_dir.join(executable_name("hermes-acp")),
        bundled_rg_candidates: bundled_rg_candidates(app),
    }
}

fn existing_hermes_bins() -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    if let Some(path) = env::var_os("ASSISTANT_HERMES_EXECUTABLE") { candidates.push(PathBuf::from(path)); }
    if let Some(home) = env::var_os("HOME") {
        let home = PathBuf::from(home);
        candidates.extend([home.join(".local/bin/hermes"), home.join(".hermes/bin/hermes"), home.join(".hermes/hermes-agent/.hermes/bin/hermes"), home.join(".hermes/hermes-agent/venv/bin/hermes"), home.join(".hermes/venv/bin/hermes")]);
    }
    if let Some(path) = env::var_os("PATH") { candidates.extend(env::split_paths(&path).map(|p| p.join(executable_name("hermes")))); }
    let mut found = Vec::new();
    for bin in candidates.into_iter().filter_map(|p| fs::canonicalize(p).ok()).filter_map(|p| p.parent().map(Path::to_path_buf))
        .filter(|bin| bin.join(executable_name("hermes-acp")).is_file()
            && (bin.join(executable_name("python")).is_file() || native_hermes_command(&bin.join(executable_name("hermes"))).is_some())) {
        if !found.contains(&bin) { found.push(bin); }
    }
    found
}

pub(crate) fn installations(app: &tauri::AppHandle) -> Result<(Vec<crate::runtime_installations::Selection>, String), String> {
    use crate::runtime_installations::Selection;
    let paths = hermes_paths(app);
    let mut found: Vec<_> = existing_hermes_bins().into_iter().map(|bin| Selection::Existing { executable: bin.join(executable_name("hermes")) }).collect();
    let managed = read_managed_release(&paths).and_then(|release| managed_release_source(&paths.hermes_home, &release))
        .map(|source| source.join("venv").join(bin_directory()).join(executable_name("hermes")))
        .unwrap_or_else(|| paths.app_bin_dir.parent().unwrap().join("hermes/bin").join(executable_name("hermes")));
    if managed.is_file() { found.insert(0, Selection::Managed); }
    Ok((found, paths.hermes_home.display().to_string()))
}

fn remember_installation(app: &tauri::AppHandle, paths: &HermesPaths) -> Result<(), String> {
    use crate::runtime_installations::{Runtime, Selection};
    let managed_root = paths.hermes_home.parent().ok_or("Hermes data location is invalid.")?;
    let selection = if paths.hermes_path.starts_with(managed_root) { Selection::Managed }
        else { Selection::Existing { executable: fs::canonicalize(&paths.hermes_path).map_err(|e| e.to_string())? } };
    crate::runtime_installations::remember(app, Runtime::Hermes, &selection)
}

/// Reuse the same native admission fence as qualified release activation.
/// Settings cannot switch an executable while ACP or native Hermes work owns it.
pub(crate) fn select_installation(app: &tauri::AppHandle, selection: crate::runtime_installations::Selection) -> Result<(), String> {
    use crate::runtime_installations::{Runtime, Selection};
    let (candidates, _) = installations(app)?;
    if !candidates.contains(&selection) { return Err("That Hermes installation is no longer available. Refresh Settings and retry.".into()); }
    let _startup = runtime_startup_slot().lock().map_err(|e| e.to_string())?;
    let previous = hermes_paths(app);
    let mut candidate = previous.clone();
    match &selection {
        Selection::Existing { executable } => {
            candidate.tool_bin_dir = executable.parent().ok_or("Invalid Hermes installation.")?.to_path_buf();
            candidate.hermes_path = executable.clone();
            candidate.hermes_acp_path = candidate.tool_bin_dir.join(executable_name("hermes-acp"));
        },
        Selection::Managed => {
            candidate.tool_bin_dir = read_managed_release(&previous).and_then(|release| managed_release_source(&previous.hermes_home, &release))
                .map(|source| source.join("venv").join(bin_directory()))
                .unwrap_or_else(|| previous.app_bin_dir.parent().unwrap().join("hermes/bin"));
            candidate.hermes_path = candidate.tool_bin_dir.join(executable_name("hermes"));
            candidate.hermes_acp_path = candidate.tool_bin_dir.join(executable_name("hermes-acp"));
        },
    }
    let mut qualified = candidate.clone();
    let isolated = tempfile::tempdir().map_err(|_| "Prepare Hermes compatibility qualification.")?;
    if !candidate.tool_bin_dir.join(executable_name("python")).is_file() {
        qualified.hermes_home = isolated.path().to_path_buf();
        create_scoped_dirs(&qualified)?;
        prepare_external_runtime(&qualified)?;
    }
    if status_from_paths(&qualified).status != "ready" { return Err("That Hermes installation is incompatible or incomplete. The current installation and data have been kept.".into()); }
    if candidate.tool_bin_dir.join(executable_name("python")).is_file() {
        verify_managed_release_capabilities(candidate.tool_bin_dir.parent().ok_or("Invalid Hermes environment.")?)?;
    } else {
        let environment = scoped_env(&qualified);
        if !probe_hermes_script(&qualified, &hermes_capability_source()?, &[], StdDuration::from_secs(30), &environment, None)
            .is_some_and(|(ok, _)| ok) {
            return Err("That Hermes installation is missing required capabilities. The current installation and data were kept.".into());
        }
    }
    remember_installation(app, &previous)?;
    let old = crate::runtime_installations::read(app, Runtime::Hermes)?.ok_or("The current runtime selection could not be saved.")?;
    if old == selection { return Ok(()); }
    let Some(restart) = retire_runtime_consumers(&previous)? else { return Err("Hermes is working or owns an active voice session. Finish that work before switching installations.".into()); };
    let outcome = prepare_external_runtime(&candidate).and_then(|()| crate::runtime_installations::write(app, Runtime::Hermes, &selection)).and_then(|()| {
        if restart { ensure_management_server(&candidate)?; }
        Ok(())
    });
    if let Err(error) = outcome {
        crate::runtime_installations::write(app, Runtime::Hermes, &old)?;
        if restart { ensure_management_server(&previous)?; }
        return Err(error);
    }
    Ok(())
}

pub(crate) fn select_ollama_installation(app: &tauri::AppHandle, selection: crate::runtime_installations::Selection) -> Result<(), String> {
    let _startup = runtime_startup_slot().lock().map_err(|e| e.to_string())?;
    let paths = hermes_paths(app);
    let Some(restart) = retire_runtime_consumers(&paths)? else { return Err("Hermes is working. Finish that work before switching Ollama installations.".into()); };
    let result = tauri::async_runtime::block_on(crate::managed_ollama::select_installation(app, selection));
    if restart { ensure_management_server(&paths)?; }
    result
}

pub(crate) fn activate_ollama_update(app: &tauri::AppHandle, executable: &Path) -> Result<String, String> {
    let _startup = runtime_startup_slot().lock().map_err(|e| e.to_string())?;
    let paths = hermes_paths(app);
    let Some(restart) = retire_runtime_consumers(&paths)? else {
        return Ok("Ollama update downloaded. Finish the active Hermes work, then retry the update.".into());
    };
    let result = tauri::async_runtime::block_on(crate::managed_ollama::activate_managed_update(app, executable));
    if restart { ensure_management_server(&paths)?; }
    result
}

/// Fast-path check for launches where Hermes is already installed and ready.
pub(crate) fn is_installed_and_current(app: &tauri::AppHandle) -> Result<bool, String> {
    if e2e_enabled() {
        return Ok(true);
    }
    let paths = hermes_paths(app);
    let installed_status = status_from_paths(&paths);
    let needs_native_upgrade = std::env::var("ASSISTANT_HERMES_NATIVE_CONVERSATION_VERSION").as_deref() == Ok("1")
        && !installation_is_external(&paths)?
        && read_managed_release(&paths).is_some_and(|release|
            compare_semver(&release.version, HERMES_NATIVE_QUALIFIED_VERSION).is_some_and(|order| order.is_lt()));
    Ok(installed_status.status == "ready" && !needs_native_upgrade)
}

/// Pre-warm the local Hermes management server in the background after launch
/// readiness so Settings and first-turn route checks do not pay a cold start.
pub(crate) fn warm_management_server(app: tauri::AppHandle) {
    if e2e_enabled() {
        return;
    }
    std::thread::Builder::new()
        .name("assistant-hermes-warm".into())
        .spawn(move || {
            let paths = hermes_paths(&app);
            if paths.hermes_path.is_file() {
                let _ = ensure_management_server(&paths);
            }
        })
        .ok();
}

const SETUP_POLICY_STAMP_FILE: &str = "runtime/setup-policy-stamp-v1.json";

fn setup_policy_fingerprint(paths: &HermesPaths, avatar_mode: bool) -> Option<String> {
    let companion_bytes = fs::read(paths.hermes_home.join("runtime/assistant-companion.json")).ok()?;
    let release = read_managed_release(paths);
    let mut hasher = Sha256::new();
    hasher.update(b"setup-policy-v1\0");
    hasher.update(HERMES_COMPANION_SOURCE.as_bytes());
    hasher.update(b"\0");
    hasher.update(HERMES_DELEGATION_SOURCE.as_bytes());
    hasher.update(b"\0");
    if let Some(release) = release {
        hasher.update(release.version.as_bytes());
        hasher.update(b"\0");
        if let Some(install_id) = release.install_id {
            hasher.update(install_id.as_bytes());
        }
    }
    hasher.update(b"\0");
    hasher.update(&companion_bytes);
    hasher.update(if avatar_mode { b"\x01" } else { b"\x00" });
    Some(format!("{:x}", hasher.finalize()))
}

fn setup_policy_stamp_is_current(paths: &HermesPaths, avatar_mode: bool) -> bool {
    let Some(expected) = setup_policy_fingerprint(paths, avatar_mode) else {
        return false;
    };
    let Ok(bytes) = fs::read(paths.hermes_home.join(SETUP_POLICY_STAMP_FILE)) else {
        return false;
    };
    serde_json::from_slice::<Value>(&bytes)
        .ok()
        .and_then(|v| v.get("fingerprint").and_then(Value::as_str).map(str::to_string))
        .is_some_and(|actual| actual == expected)
}

fn write_setup_policy_stamp(paths: &HermesPaths, avatar_mode: bool) {
    let Some(fingerprint) = setup_policy_fingerprint(paths, avatar_mode) else {
        return;
    };
    let path = paths.hermes_home.join(SETUP_POLICY_STAMP_FILE);
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let payload = json!({ "version": 1, "fingerprint": fingerprint });
    let _ = fs::write(path, payload.to_string());
}

/// Refresh existing profiles, or provision them when first-run setup supplies a model.
pub(crate) fn setup_profiles(app: &tauri::AppHandle, model: Option<&str>) -> Result<bool, String> {
    let _startup = runtime_startup_slot().lock().map_err(|e| e.to_string())?;
    let paths = hermes_paths(app);
    let provisioned = paths.hermes_home.join("runtime/assistant-companion.json").exists();
    if !provisioned && model.is_none() { return Ok(false); }
    let avatar_mode = crate::avatar_mode::enabled(app);
    if provisioned
        && setup_policy_stamp_is_current(&paths, avatar_mode)
        && !configure_assistant_skills(&paths.hermes_home, false)?
        && management_adapter_is_current(&paths) { return Ok(true); }
    if provisioned
        && !setup_profile_policy_at(&paths, false)?
        && management_adapter_is_current(&paths) {
        write_setup_policy_stamp(&paths, avatar_mode);
        return Ok(true);
    }
    // Reuse the native admission/retirement fence; never rewrite a profile while
    // its ACP, goal, scheduler or microphone owner can still admit work.
    let Some(restart) = retire_runtime_consumers(&paths)? else {
        return Err("Hermes is working. Setup will preserve that work; retry when it is idle.".into());
    };
    let result = match model {
        Some(model) => setup_profiles_at(&paths, model, avatar_mode),
        None => setup_profile_policy_at(&paths, true).map(|_| ()),
    }
    .and_then(|()| {
        // Refresh packaged plugins while runtime consumers are already retired
        // so restarting the management server below does not retire twice.
        if !management_adapter_is_current(&paths) {
            prepare_management_profile(&paths)?;
        }
        Ok(())
    });
    if result.is_ok() {
        write_setup_policy_stamp(&paths, avatar_mode);
    }
    if restart { ensure_management_server(&paths)?; }
    result.map(|_| true)
}

fn management_adapter_is_current(paths: &HermesPaths) -> bool {
    let dashboard = paths.hermes_home.join("plugins/assistant-native-conversation/dashboard");
    let native = std::env::var("ASSISTANT_HERMES_NATIVE_CONVERSATION_VERSION").as_deref() == Ok("1");
    // Compare packaged adapters whenever native conversation is enabled or a
    // dashboard plugin is already on disk. Do not treat an unset env var as
    // "current" — that left rebuilt binaries serving pre-rebuild OAuth UI.
    if !native && !dashboard.join("hermes_models.py").is_file() {
        return true;
    }
    // A surviving native service still has its old modules loaded. Reuse the
    // native idle-retirement fence before installing changed packaged adapters.
    management_adapter_sources().iter().all(|(name, expected)| {
        fs::read_to_string(paths.hermes_home.join("plugins").join(name)).is_ok_and(|actual| installed_adapter_matches(&actual, expected))
    })
}

/// Hermes installs adapters with its text writer, which emits CRLF on Windows.
/// Compare content, not platform line endings, or Windows never sees a current
/// adapter and every management request retires Hermes and then fails.
fn installed_adapter_matches(actual: &str, expected: &str) -> bool {
    actual == expected || actual.replace("\r\n", "\n") == expected.replace("\r\n", "\n")
}

const COMPANION_PROFILE: &str = "assistant-companion";
fn setup_profile_policy_at(paths: &HermesPaths, apply: bool) -> Result<bool, String> {
    // Existing team bindings bypass provider seeding. Refresh their managed
    // skills under this same idle-retirement fence, not during live attachment.
    let skills_required = configure_assistant_skills(&paths.hermes_home, false)?;
    let companion = serde_json::to_string(HERMES_COMPANION_SOURCE).map_err(|e| e.to_string())?;
    let delegation = serde_json::to_string(HERMES_DELEGATION_SOURCE).map_err(|e| e.to_string())?;
    let source = format!("import types,sys\ndelegation=types.ModuleType('hermes_delegation');sys.modules['hermes_delegation']=delegation;exec({delegation},delegation.__dict__)\ncompanion=types.ModuleType('hermes_companion');sys.modules['hermes_companion']=companion;exec({companion},companion.__dict__)\nvalue=companion.read_configuration()\nrequired=companion.configure_setup_policy(verify_only=sys.argv[1]!='apply') if value['enabled'] else False\nprint('AVATAR_POLICY_REQUIRED' if required else 'AVATAR_POLICY_CURRENT')");
    let mut environment = scoped_env(paths);
    environment.push(("ASSISTANT_HERMES_ROOT".into(), paths.hermes_home.display().to_string()));
    // Keep why it failed: the elapsed time separates a timeout from an exit, and Hermes' stderr is saved.
    let started = Instant::now();
    let diagnostics = paths.hermes_home.join("runtime/setup-policy.log");
    let outcome = probe_hermes_script(paths, &source, &[if apply { "apply" } else { "check" }], StdDuration::from_secs(30), &environment, Some(&diagnostics));
    let Some(output) = outcome.as_ref().filter(|(ok, _)| *ok).map(|(_, text)| text.clone()) else {
        eprintln!("[hermes] profile setup policy {} failed after {} ms ({}); see {}", if apply { "apply" } else { "check" },
            started.elapsed().as_millis(), if outcome.is_none() { "no answer" } else { "unsuccessful" }, diagnostics.display());
        return Err(setup_policy_reason(&diagnostics).unwrap_or_else(|| "Hermes could not qualify configuration and recovery for the assistant profiles. Inspect setup diagnostics before retrying; existing profiles were retained.".into()));
    };
    if output.lines().any(|line| line == "AVATAR_POLICY_CURRENT") {
        if apply { configure_assistant_skills(&paths.hermes_home, true)?; }
        return Ok(!apply && skills_required);
    }
    if !apply && output.lines().any(|line| line == "AVATAR_POLICY_REQUIRED") { return Ok(true); }
    Err("Hermes did not verify the assistant profiles' native setup policy.".into())
}

/// The owner-facing reason the companion gave, if it raised one. Only its own
/// `SetupPolicyError` text is shown; other native output stays in the log.
fn setup_policy_reason(diagnostics: &Path) -> Option<String> {
    let text = fs::read_to_string(diagnostics).ok()?;
    let line = text.lines().rev().find_map(|line| line.split_once("SetupPolicyError: ").map(|(_, reason)| reason.trim()))?;
    (!line.is_empty()).then(|| format!("{}.", line.trim_end_matches('.')))
}

/// One background profile's job on this desktop, as the window's materializer hands it over.
#[derive(Debug, Clone, PartialEq, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct BackgroundProfileJob {
    pub profile_id: String,
    pub active: bool,
    pub idle_seconds: u64,
    pub interval_minutes: u64,
}

fn check_background_jobs(jobs: &[BackgroundProfileJob]) -> Result<(), String> {
    let mut seen = std::collections::HashSet::new();
    for job in jobs {
        if !matches!(job.profile_id.as_str(), "curiosity" | "personality") || !seen.insert(job.profile_id.as_str()) {
            return Err(format!("{} is not a background profile, or is listed twice.", job.profile_id));
        }
        if !(60..=3600).contains(&job.idle_seconds) || !(30..=1440).contains(&job.interval_minutes) {
            return Err(format!("The {} profile's idle time or interval is out of range.", job.profile_id));
        }
    }
    Ok(())
}

/// Reconciles the background profiles' Hermes plugin, gate script and cron job
/// (create, edit, pause), and retires the old in-conversation curiosity job.
/// Returns each profile's Hermes job ID so a running job can be cancelled.
fn apply_background_profiles_at(paths: &HermesPaths, jobs: &[BackgroundProfileJob]) -> Result<std::collections::HashMap<String, String>, String> {
    check_background_jobs(jobs)?;
    configure_assistant_skills(&paths.hermes_home, true)?;
    let companion = serde_json::to_string(HERMES_COMPANION_SOURCE).map_err(|e| e.to_string())?;
    let source = format!("import types,sys,json\ncompanion=types.ModuleType('hermes_companion');sys.modules['hermes_companion']=companion;exec({companion},companion.__dict__)\nprint('AVATAR_BACKGROUND '+json.dumps(companion.configure_background_profiles(json.loads(sys.argv[1]))))");
    let argument = serde_json::to_string(jobs).map_err(|e| e.to_string())?;
    let mut environment = scoped_env(paths);
    environment.push(("ASSISTANT_HERMES_ROOT".into(), paths.hermes_home.display().to_string()));
    let diagnostics = paths.hermes_home.join("runtime/background-profiles.log");
    let output = probe_hermes_script(paths, &source, &[&argument], StdDuration::from_secs(45), &environment, Some(&diagnostics))
        .and_then(|(ok, text)| ok.then_some(text))
        .ok_or_else(|| format!("Hermes could not set up the background profiles; see {}.", diagnostics.display()))?;
    let line = output.lines().rev().find_map(|line| line.strip_prefix("AVATAR_BACKGROUND ")).ok_or("Hermes did not confirm the background profiles.")?;
    let ids: std::collections::HashMap<String, String> = serde_json::from_str(line).map_err(|_| "Hermes returned unreadable background job IDs.")?;
    if jobs.iter().any(|job| !ids.contains_key(&job.profile_id)) {
        return Err("Hermes did not return a job for every background profile.".into());
    }
    Ok(ids)
}

/// The background jobs last applied by this run of the app.
static BACKGROUND_JOBS: std::sync::Mutex<Option<Vec<BackgroundProfileJob>>> = std::sync::Mutex::new(None);

/// Whether an optional extra (personality or curiosity) runs on this desktop.
pub(crate) fn background_extras_on() -> bool {
    BACKGROUND_JOBS.lock().unwrap_or_else(|e| e.into_inner()).as_ref().is_some_and(|jobs| jobs.iter().any(|job| job.active))
}

/// Whether her hobbies (the `curiosity` extra) run on this desktop.
pub(crate) fn hobbies_on() -> bool {
    BACKGROUND_JOBS.lock().unwrap_or_else(|e| e.into_inner()).as_ref().is_some_and(|jobs| jobs.iter().any(|job| job.active && job.profile_id == "curiosity"))
}

/// Applies the background profiles once per change; the materializer calls this on every reconcile.
#[tauri::command]
pub(crate) async fn assistant_desktop_background_profiles_apply(app: tauri::AppHandle, jobs: Vec<BackgroundProfileJob>) -> Result<Value, String> {
    check_background_jobs(&jobs)?;
    if BACKGROUND_JOBS.lock().unwrap_or_else(|e| e.into_inner()).as_ref() == Some(&jobs) {
        return Ok(json!({ "changed": false }));
    }
    // Switched off means off, also for what is running.
    for job in jobs.iter().filter(|job| !job.active) {
        crate::avatar_activity::stop(&app, &job.profile_id);
    }
    let paths = hermes_paths(&app);
    let applied = jobs.clone();
    let ids = tauri::async_runtime::spawn_blocking(move || apply_background_profiles_at(&paths, &applied))
        .await.map_err(|e| e.to_string())??;
    crate::avatar_activity::set_jobs(ids.clone());
    // What the owner erased while Hermes was away goes now.
    let _ = crate::avatar_mind::erase_sessions(&app).await;
    *BACKGROUND_JOBS.lock().unwrap_or_else(|e| e.into_inner()) = Some(jobs);
    Ok(json!({ "changed": true, "jobs": ids }))
}

/// The companion's own folder, where it plays and makes things.
pub(crate) fn free_time_folder(app: &tauri::AppHandle) -> PathBuf {
    crate::avatar_free_time::folder(&hermes_paths(app).hermes_home)
}

/// Deletes the Hermes session a background run left, through the management server that is already
/// running (`GET` and `DELETE /api/sessions/{id}`). Hermes only deletes the state of a session the
/// caller has seen, so its revision is read first.
pub(crate) async fn delete_background_session(profile: &str, session: &str) -> Result<(), String> {
    fn failed(error: reqwest::Error) -> String { format!("Hermes did not delete the session: {}", error.without_url()) }
    let (base_url, token, _lease) = {
        let slot = management_server_slot().lock().map_err(|e| e.to_string())?;
        let server = slot.as_ref().ok_or("Hermes is not running.")?;
        (server.base_url.clone(), server.token.clone(), ManagementLease::new(&server.active_calls))
    };
    let mut url = reqwest::Url::parse(&base_url).map_err(|e| e.to_string())?;
    url.path_segments_mut().map_err(|_| "Hermes has no address.")?.extend(["api", "sessions", session]);
    url.query_pairs_mut().append_pair("profile", profile);
    let client = reqwest::Client::builder().timeout(StdDuration::from_secs(10)).build().map_err(failed)?;
    let found = client.get(url.clone()).bearer_auth(&token).send().await.map_err(failed)?;
    if found.status() == reqwest::StatusCode::NOT_FOUND {
        return Ok(());
    }
    let row: Value = found.error_for_status().map_err(failed)?.json().await.map_err(failed)?;
    url.query_pairs_mut().append_pair("request_id", &uuid::Uuid::new_v4().to_string())
        .append_pair("expected_revision", &row["runtime_revision"].to_string())
        .append_pair("expected_generation", &row["runtime_generation"].to_string());
    client.delete(url).bearer_auth(&token).send().await.map_err(failed)?.error_for_status().map_err(failed)?;
    Ok(())
}

/// Stops a background profile's running cron job through Hermes' own operator cancel. The running
/// management server answers at once; the command needs seconds to start, so it is only the way
/// out when that server is starting or busy with setup.
pub(crate) async fn cancel_cron_run(app: &tauri::AppHandle, profile: &str, job: &str) -> Result<bool, String> {
    let path = format!("/api/cron/jobs/{job}/cancel");
    if let Ok(answer) = management_request(app, "POST".into(), path, Some(profile.into()), None, None).await {
        if let Some(cancelled) = answer["cancelled"].as_bool() {
            return Ok(cancelled);
        }
    }
    let (app, profile, job) = (app.clone(), profile.to_string(), job.to_string());
    tauri::async_runtime::spawn_blocking(move || cancel_cron_run_by_command(&app, &profile, &job)).await.map_err(|e| e.to_string())?
}

fn cancel_cron_run_by_command(app: &tauri::AppHandle, profile: &str, job: &str) -> Result<bool, String> {
    let paths = hermes_paths(app);
    let mut command = crate::hidden_process::command(&paths.hermes_path);
    command.args(["--profile", profile, "cron", "cancel", job]);
    match probe_command_output(command, StdDuration::from_secs(20), &scoped_env(&paths), None) {
        Some((true, text)) => Ok(text.contains("Cancel requested for")),
        Some((false, text)) => Err(format!("Hermes did not cancel the {profile} run: {}", text.trim())),
        None => Err(format!("Hermes did not answer the cancel for the {profile} run.")),
    }
}

fn setup_profiles_at(paths: &HermesPaths, model: &str, avatar_mode: bool) -> Result<(), String> {
    // Only provision missing product bindings. Existing profiles receive a narrow
    // native schema/guidance migration, never a replacement model/personality/history.
    if paths.hermes_home.join("runtime/assistant-companion.json").exists() {
        return setup_profile_policy_at(paths, true).map(|_| ());
    }
    let companion = serde_json::to_string(HERMES_COMPANION_SOURCE).map_err(|e| e.to_string())?;
    let models = serde_json::to_string(HERMES_MODELS_SOURCE).map_err(|e| e.to_string())?;
    let source = format!("import types,sys\nmodels=types.ModuleType('hermes_models');sys.modules['hermes_models']=models;exec({models},models.__dict__)\ncompanion=types.ModuleType('hermes_companion');sys.modules['hermes_companion']=companion;exec({companion},companion.__dict__)\nvalue={{'version':1,'enabled':True,'managerMode':companion.qualified(),'companionModel':sys.argv[1],'workerModel':sys.argv[1],'checkIns':{{'enabled':False}}}}\nresult=companion.configure_profiles(value,companion.builtin_persona(sys.argv[2]=='1'))\nassert result['status']=='ok'\nprint('AVATAR_PROFILES_CONFIGURED')");
    let mut environment = scoped_env(paths);
    environment.push(("ASSISTANT_HERMES_ROOT".into(), paths.hermes_home.display().to_string()));
    let result = probe_hermes_script(paths, &source, &[model, if avatar_mode { "1" } else { "0" }], StdDuration::from_secs(30), &environment, None).and_then(|(ok, text)| ok.then_some(text))
        .ok_or("The installed Hermes version could not prepare the assistant profiles. Existing settings were kept.")?;
    if !result.contains("AVATAR_PROFILES_CONFIGURED") { return Err("The assistant profiles were not verified.".into()); }
    setup_profile_policy_at(paths, true).map(|_| ())
}

/// Read model identity through native profile config; no credentials enter the setup projection.
pub(crate) fn setup_binding(app: &tauri::AppHandle) -> Result<Option<Value>, String> {
    profile_binding(app, "default")
}

pub(crate) fn avatar_ollama_model(app: &tauri::AppHandle) -> Result<Option<String>, String> {
    Ok(profile_binding(app, COMPANION_PROFILE)?.filter(|binding| binding["ollama"] == true)
        .and_then(|binding| binding["model"].as_str().map(str::to_owned)))
}

fn profile_binding(app: &tauri::AppHandle, profile: &str) -> Result<Option<Value>, String> {
    let paths = hermes_paths(app);
    let source = r#"
import json,sys
from urllib.parse import urlsplit
from hermes_cli.web_server_profiles import _config_profile_scope
from hermes_cli.config import load_config_readonly, split_model_config_default
with _config_profile_scope(sys.argv[2]):
    config = load_config_readonly()
    binding = config.get('model') or {}
    model, provider = split_model_config_default(binding.get('default')) if isinstance(binding,dict) else (str(binding),'')
    provider = provider or (binding.get('provider') if isinstance(binding,dict) else '') or ''
    base = urlsplit(binding.get('base_url') or '') if isinstance(binding,dict) else urlsplit('')
    endpoint = urlsplit(sys.argv[1])
    if not base.geturl() and provider in {'ollama','local','custom:ollama'}:
        configured = (config.get('providers') or {}).get('ollama') or {}
        base = urlsplit(configured.get('base_url') or '')
    same_endpoint = base.scheme == endpoint.scheme and base.hostname == endpoint.hostname and base.port == endpoint.port and base.path.rstrip('/') in {'','/v1'}
    local = (provider in {'ollama','local','custom:ollama'} and not base.geturl()) or (provider in {'ollama','local','custom:ollama','custom'} and same_endpoint)
    managed = False
    if provider in {'llamacpp','llama-cpp','llama.cpp'} and not base.geturl():
        from hermes_cli.runtime_provider import _get_named_custom_provider
        managed = not _get_named_custom_provider(provider)
    print('AVATAR_BINDING '+json.dumps({'model':model,'provider':provider,'ollama':local,'managedLocal':managed} if model else None))
"#;
    let mut environment = scoped_env(&paths);
    environment.push(("ASSISTANT_HERMES_ROOT".into(), paths.hermes_home.display().to_string()));
    let output = probe_hermes_script(&paths, source, &[&crate::llm_backend::ollama_endpoint(), profile], StdDuration::from_secs(30), &environment, None).and_then(|(ok, text)| ok.then_some(text))
        .ok_or("Hermes could not read the existing model configuration. It has been kept; inspect AI models before retrying setup.")?;
    let value = output.lines().find_map(|line| line.strip_prefix("AVATAR_BINDING ")).ok_or("Hermes did not confirm its model configuration.")?;
    serde_json::from_str(value).map_err(|_| "Hermes returned an invalid model binding.".into())
}

pub(crate) fn ensure_setup_local_runtime(app: &tauri::AppHandle) -> Result<(), String> {
    let _startup = runtime_startup_slot().lock().map_err(|error| error.to_string())?;
    let paths = prepare_runtime_paths_locked(hermes_paths(app))?;
    ensure_management_server(&paths)
}

/// Loopback llama.cpp router origin and advertised model ids for the Developer API.
pub(crate) fn developer_api_llamacpp_targets(app: &tauri::AppHandle) -> (Option<String>, Vec<String>) {
    let paths = match prepare_runtime_paths(hermes_paths(app)) {
        Ok(paths) => paths,
        Err(_) => return (None, Vec::new()),
    };
    let source = r#"
import json
from hermes_local_runtime import managed_endpoint, snapshot
endpoint = managed_endpoint() or {}
origin = endpoint.get('base_url') or ''
catalog = snapshot(True).get('catalog') or {}
models = [row.get('id') for row in catalog.get('models', []) if row.get('id')]
print('AVATAR_LLAMACPP '+json.dumps({'origin': origin, 'models': models}))
"#;
    let mut environment = scoped_env(&paths);
    environment.push((
        "ASSISTANT_HERMES_ROOT".into(),
        paths.hermes_home.display().to_string(),
    ));
    let Some((true, output)) = probe_hermes_script(
        &paths,
        source,
        &[],
        StdDuration::from_secs(8),
        &environment,
        None,
    ) else {
        return (None, Vec::new());
    };
    let Some(payload) = output
        .lines()
        .find_map(|line| line.strip_prefix("AVATAR_LLAMACPP "))
        .and_then(|json| serde_json::from_str::<Value>(json).ok()) else {
        return (None, Vec::new());
    };
    let models = payload
        .get("models")
        .and_then(Value::as_array)
        .map(|rows| {
            rows.iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    let origin = payload
        .get("origin")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(|value| {
            let trimmed = value.trim_end_matches('/');
            if trimmed.ends_with("/v1") {
                format!("{}/", trimmed.strip_suffix("/v1").unwrap_or(trimmed))
            } else {
                format!("{trimmed}/")
            }
        });
    (origin, models)
}

/// Builder uses OpenCode ACP when a CLI that works with it is installed; otherwise Hermes ACP.
pub(crate) fn sync_builder_opencode_acp(app: &tauri::AppHandle) -> Result<(), String> {
    let paths = prepare_runtime_paths(hermes_paths(app))?;
    let config_path = paths.hermes_home.join("profiles/builder/config.yaml");
    if !config_path.is_file() {
        return Ok(());
    }
    let use_opencode = crate::managed_opencode::find_executable(app)
        .and_then(|executable| crate::managed_opencode::installed_version(&executable).ok())
        .is_some_and(|version| crate::managed_opencode::works_with_builder(&version));
    let acp = if use_opencode {
        json!(["opencode-acp", "computer_use", "cronjob", "image_gen", "tts"])
    } else {
        json!(ASSISTANT_ACP_TOOLSETS)
    };
    let contents = fs::read_to_string(&config_path).map_err(|e| e.to_string())?;
    let mut parsed: Value = serde_yaml::from_str(&contents)
        .map_err(|_| "Builder profile config is invalid.".to_string())?;
    if !parsed.is_object() {
        return Err("Builder profile config must be a mapping.".into());
    }
    parsed["platform_toolsets"]["acp"] = acp;
    if use_opencode {
        if let Some(executable) = crate::managed_opencode::find_executable(app) {
            parsed["agent"]["opencode_bin"] = json!(executable.display().to_string());
        }
    } else if let Some(agent) = parsed.get_mut("agent").and_then(Value::as_object_mut) {
        agent.remove("opencode_bin");
    }
    fs::write(&config_path, serde_yaml::to_string(&parsed).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;
    Ok(())
}

/// Native doctor findings are advisory; readiness also requires a real bounded agent turn.
pub(crate) fn setup_readiness(app: &tauri::AppHandle) -> Result<Vec<String>, String> {
    let paths = hermes_paths(app);
    let mut findings = refresh_setup_doctor_reports(&paths)?;
    for profile in ["default", "assistant-companion"] {
        if profile != "default" && !paths.hermes_home.join("profiles").join(profile).is_dir() {
            continue;
        }
        let proof = verify_profile_turn_at(&paths, profile)?;
        findings.push(format!(
            "Verified {} conversation with {}.",
            profile,
            proof["model"].as_str().unwrap_or("the configured model")
        ));
    }
    Ok(findings)
}

fn refresh_setup_doctor_reports(paths: &HermesPaths) -> Result<Vec<String>, String> {
    let mut findings = Vec::new();
    let mut reports = Vec::new();
    for profile in [None, Some("assistant-companion")] {
        if profile.is_some() && !paths.hermes_home.join("profiles/assistant-companion").exists() {
            continue;
        }
        let name = profile.unwrap_or("default");
        let mut environment = scoped_env(paths);
        if profile.is_some() {
            environment.push((
                "HERMES_HOME".into(),
                paths
                    .hermes_home
                    .join("profiles")
                    .join(name)
                    .display()
                    .to_string(),
            ));
            environment.push(("HERMES_PROFILE".into(), name.into()));
        }
        let output = probe_hermes_script(paths, HERMES_SETUP_DOCTOR_SOURCE, &[],
            StdDuration::from_secs(30), &environment, None);
        let report = output
            .as_ref()
            .filter(|(success, _)| *success)
            .and_then(|(_, text)| {
                text.lines()
                    .find_map(|line| line.strip_prefix("AVATAR_DOCTOR "))
                    .and_then(|line| serde_json::from_str::<Value>(line).ok())
            });
        let projected = project_setup_doctor_report(report.as_ref(), name);
        if projected["status"] != "healthy" {
            findings.push(format!("Hermes {name} doctor: {}. Optional integrations may need setup; ordinary chat is checked separately.", projected["status"].as_str().unwrap_or("unavailable")));
        }
        reports.push(projected);
        // Commit before inference. A failed assistant turn must not discard
        // the native findings that explain an unavailable feature.
        write_setup_doctor_reports(&paths.hermes_home, &reports)?;
    }
    Ok(findings)
}

fn project_setup_doctor_report(report: Option<&Value>, profile: &str) -> Value {
    let unavailable = || json!({"profile":profile,"status":"unavailable","checks":[]});
    let Some(report) = report else { return unavailable(); };
    if report["version"] != 1 { return unavailable(); }
    let Some(status) = report["status"].as_str().filter(|s| ["healthy", "advisory", "error"].contains(s)) else { return unavailable(); };
    let Some(rows) = report["checks"].as_array().filter(|rows| !rows.is_empty() && rows.len() <= 128) else { return unavailable(); };
    let mut checks = Vec::new();
    for (index, row) in rows.iter().enumerate() {
        if row["index"].as_u64() != Some(index as u64) { return unavailable(); }
        let Some(state) = row["status"].as_str().filter(|s| ["completed", "error"].contains(s)) else { return unavailable(); };
        let mut safe = json!({"index":index,"status":state});
        // Check identifiers are native doctor contracts, not diagnostic text.
        // Unknown names and caller-supplied labels stay private on export.
        if let Some(id) = row["checkId"].as_str().filter(|id| matches!(*id,
            "security_advisories" | "mcp_security" | "python_environment" | "certificates"
            | "required_packages" | "env_file" | "config_file" | "config_drift"
            | "xai_retirement" | "plugin_compat" | "auth_providers" | "directory_structure"
            | "state_db" | "checkpoint_store" | "gateway_supervision" | "command_installation"
            | "git_and_rg" | "terminal_backend" | "node_and_browser" | "npm_audit"
            | "api_connectivity" | "tool_availability" | "skills_hub" | "memory_provider" | "profiles")) {
            let label = id.replace('_', " ");
            let mut chars = label.chars();
            safe["checkId"] = json!(id);
            safe["label"] = json!(format!("{}{}", chars.next().unwrap().to_ascii_uppercase(), chars.as_str()));
        }
        for field in ["issues", "manualIssues", "warnings", "failures"] {
            let Some(count) = row[field].as_u64().filter(|count| *count <= 100_000) else { return unavailable(); };
            safe[field] = json!(count);
        }
        checks.push(safe);
    }
    let exit = report["nativeExitCode"].as_u64().filter(|code| *code <= 255);
    if status == "healthy" && (exit != Some(0) || checks.iter().any(|row| row["status"] != "completed" || ["issues", "manualIssues", "warnings", "failures"].iter().any(|field| row[*field] != 0))) { return unavailable(); }
    json!({"profile":profile,"status":status,"nativeExitCode":exit,
        "hermesVersion":report["hermesVersion"].as_str().and_then(parse_version),"checks":checks})
}

fn write_setup_doctor_reports(home: &Path, reports: &[Value]) -> Result<(), String> {
    let directory = home.join("runtime");
    fs::create_dir_all(&directory).map_err(|_| "Could not save setup diagnostics.".to_string())?;
    let mut file = tempfile::NamedTempFile::new_in(&directory).map_err(|_| "Could not save setup diagnostics.".to_string())?;
    #[cfg(unix)] { use std::os::unix::fs::PermissionsExt; file.as_file().set_permissions(fs::Permissions::from_mode(0o600)).map_err(|_| "Could not protect setup diagnostics.".to_string())?; }
    let report = json!({"version":1,"profiles":reports,"checkedAt":SystemTime::now().duration_since(UNIX_EPOCH).map_err(|_| "Setup clock is unavailable.".to_string())?.as_secs()});
    file.write_all(report.to_string().as_bytes()).and_then(|_| file.as_file().sync_all()).map_err(|_| "Could not save setup diagnostics.".to_string())?;
    file.persist(directory.join("setup-doctor-v1.json")).map_err(|_| "Could not save setup diagnostics.".to_string())?;
    Ok(())
}

pub(crate) fn setup_doctor_diagnostics(app: &tauri::AppHandle) -> Option<Value> {
    read_setup_doctor_reports(&hermes_paths(app).hermes_home.join("runtime/setup-doctor-v1.json"))
}

fn read_setup_doctor_reports(path: &Path) -> Option<Value> {
    // The native migration may stop before doctor runs. Export its incomplete
    // outcome as a boolean, never native warnings, config or credential text.
    let migration_incomplete = path.with_file_name("assistant-config-migration-pending.json").exists();
    if !path.exists() && migration_incomplete {
        return Some(json!({"version":1,"profiles":[],"configurationMigrationIncomplete":true}));
    }
    if fs::metadata(&path).ok()?.len() > 64 * 1024 { return None; }
    let report: Value = serde_json::from_slice(&fs::read(path).ok()?).ok()?;
    if report["version"] != 1 { return None; }
    let mut profiles = Vec::new();
    for profile in report["profiles"].as_array()?.iter().take(2) {
        let name = profile["profile"].as_str().filter(|s| ["default", "assistant-companion"].contains(s))?;
        let mut native = profile.clone(); native["version"] = json!(1);
        profiles.push(project_setup_doctor_report(Some(&native), name));
    }
    Some(json!({"version":1,"checkedAt":report["checkedAt"].as_u64(),"profiles":profiles,
        "configurationMigrationIncomplete":migration_incomplete}))
}

fn verify_profile_turn_at(paths: &HermesPaths, profile: &str) -> Result<Value, String> {
    let checks = r#"
import json,sys
from hermes_cli.web_server_profiles import _config_profile_scope
from run_agent import AIAgent
from hermes_cli.config import load_config_readonly, split_model_config_default
from hermes_cli.runtime_provider import resolve_runtime_provider
from hermes_constants import resolve_reasoning_config
with _config_profile_scope(sys.argv[1]):
    config = load_config_readonly()
    binding = config.get('model') or {}
    model, provider = split_model_config_default(binding.get('default')) if isinstance(binding, dict) else (str(binding), '')
    provider = provider or (binding.get('provider') if isinstance(binding, dict) else None)
    if not model: raise SystemExit(4)
    print('AVATAR_READINESS stage=runtime-resolution', file=sys.stderr, flush=True)
    globals()['_stage'] = 'runtime-resolution'
    managed = provider in {'llamacpp','llama-cpp','llama.cpp'} and not (binding.get('base_url') if isinstance(binding, dict) else None)
    if managed:
        from hermes_cli.runtime_provider import _get_named_custom_provider
        managed = not _get_named_custom_provider(provider)
    endpoint = None
    runtime = resolve_runtime_provider(requested=provider, target_model=model)
    if managed:
        # Hermes' built-in llamacpp provider names its own managed router endpoint.
        from hermes_local_runtime import loopback_base_url, qualified
        if not qualified() or runtime.get('source') != 'local-runtime' or not loopback_base_url(runtime.get('base_url')):
            raise SystemExit(5)
        endpoint = {'base_url': runtime['base_url'], 'api_key': runtime.get('api_key')}
    print('AVATAR_READINESS stage=agent-initialization', file=sys.stderr, flush=True)
    globals()['_stage'] = 'agent-initialization'
    agent = AIAgent(model=model, provider=runtime.get('provider'), api_mode=runtime.get('api_mode'),
        base_url=runtime.get('base_url'), api_key=runtime.get('api_key'), credential_pool=runtime.get('credential_pool'),
        command=runtime.get('command'), args=runtime.get('args'), enabled_toolsets=[], disabled_toolsets=['all'], max_iterations=1, max_tokens=2048,
        reasoning_config=resolve_reasoning_config(config, model), quiet_mode=True, skip_memory=True,
        skip_context_files=True, skip_background_review=True, run_budget_seconds=90,
        ephemeral_system_prompt='Reply with exactly AVATAR_READY to the readiness request. No tools or other actions.')
    from agent.model_metadata import detect_local_server_type
    local_ollama = detect_local_server_type(agent.base_url, api_key='ollama') == 'ollama'
    from hermes_models import probe_model_inference
    compatibility = probe_model_inference(sys.argv[1], 'custom' if managed else provider, model, 'conversation', endpoint=endpoint)
    if managed:
        from hermes_local_runtime import verify_managed_context
        compatibility['effectiveContext'] = verify_managed_context(endpoint, model)
    print('AVATAR_READINESS stage=assistant-turn', file=sys.stderr, flush=True)
    globals()['_stage'] = 'assistant-turn'
    result = agent.run_conversation('Readiness check: reply AVATAR_READY.')
    # Hermes' completion result owns health. The response wording is not a wire
    # protocol: personality or small-model formatting must not make setup fail.
    # Model quality is qualified separately. Partial/failed turns never pass.
    reply = result.get('final_response')
    if (result.get('completed') is not True or any(result.get(flag) for flag in ('error', 'failed', 'partial', 'interrupted'))
        or not isinstance(reply, str) or not reply.strip() or len(reply.encode()) > 4096):
        raise SystemExit(2)
    proof = {'profile':sys.argv[1], 'model':agent.model, 'provider':agent.provider, 'assistantTurnCompleted':True, **compatibility}
    if local_ollama:
        import httpx
        base = agent.base_url.rstrip('/').removesuffix('/v1')
        loaded = httpx.get(base+'/api/ps', timeout=5).json().get('models', [])
        served = next((value for value in loaded if value.get('model') == agent.model or value.get('name') == agent.model), {})
        if served.get('context_length', 0) < 65536: raise SystemExit(3)
        proof['effectiveContext'] = served['context_length']
    # Hermes may wrap or redirect conversational console output. Readiness is
    # an adapter result, so emit it on the original process stream.
    print('AVATAR_PROFILE_READY '+json.dumps(proof), file=sys.__stdout__, flush=True)
"#;
    let models = serde_json::to_string(HERMES_MODELS_SOURCE).map_err(|e| e.to_string())?;
    let local = serde_json::to_string(HERMES_LOCAL_RUNTIME_SOURCE).map_err(|e| e.to_string())?;
    let companion = serde_json::to_string(HERMES_COMPANION_SOURCE).map_err(|e| e.to_string())?;
    let checks = serde_json::to_string(checks).map_err(|e| e.to_string())?;
    let guarded_checks = format!(r#"
try:
    exec({checks})
except Exception as error:
    status = getattr(error, 'status_code', None)
    body = getattr(error, 'body', None)
    kind = 'unknown'
    if status == 429:
        body = body if isinstance(body, dict) else {{}}
        errors = body.get('errors')
        if isinstance(errors, list) and any(isinstance(item, dict) and item.get('code') == 2045 for item in errors):
            kind = 'spend_limit'
        elif 'temporarily at capacity upstream' in str(body.get('message', '')).lower():
            kind = 'upstream_capacity'
        else:
            kind = 'rate_limit'
    elif status in (401, 403):
        kind = 'authentication'
    elif status == 404:
        kind = 'model_not_found'
    elif isinstance(status, int) and status >= 500:
        kind = 'provider_unavailable'
    elif isinstance(status, int):
        kind = 'provider_rejected'
    elif isinstance(error, (TimeoutError, ConnectionError)) or type(error).__name__ in ('APIConnectionError', 'APITimeoutError', 'ConnectError', 'ReadTimeout'):
        kind = 'connection'
    print('AVATAR_PROFILE_ERROR ' + json.dumps({{'kind': kind, 'stage': globals().get('_stage', '')}}), file=sys.__stdout__, flush=True)
    raise
except SystemExit as exit_request:
    kind = {{4: 'no_model', 2: 'turn_incomplete', 3: 'small_context'}}.get(exit_request.code)
    if kind:
        print('AVATAR_PROFILE_ERROR ' + json.dumps({{'kind': kind, 'stage': globals().get('_stage', '')}}), file=sys.__stdout__, flush=True)
    raise
"#);
    let source = format!("import types,sys,json\nmodels=types.ModuleType('hermes_models');sys.modules['hermes_models']=models;exec({models},models.__dict__)\ncompanion=types.ModuleType('hermes_companion');sys.modules['hermes_companion']=companion;exec({companion},companion.__dict__)\nlocal=types.ModuleType('hermes_local_runtime');sys.modules['hermes_local_runtime']=local;exec({local},local.__dict__)\n{guarded_checks}");
    let mut environment = scoped_env(paths);
    environment.push(("ASSISTANT_HERMES_ROOT".into(), paths.hermes_home.display().to_string()));
    let diagnostics = paths.hermes_home.join("runtime/setup-readiness.log");
    let (ok, output) = probe_hermes_script(paths, &source, &[profile], StdDuration::from_secs(120), &environment, Some(&diagnostics))
        .ok_or_else(|| profile_readiness_error(""))?;
    if !ok { return Err(profile_readiness_error(&output)); }
    let proof = output.lines().find_map(|line| line.strip_prefix("AVATAR_PROFILE_READY "))
        .ok_or("Hermes did not confirm the profile readiness check.")?;
    serde_json::from_str(proof).map_err(|_| "Hermes returned an invalid readiness result.".into())
}

// Only native status classifications enter the UI, never provider payloads,
// account identifiers, exception text or credentials from the private log.
fn profile_readiness_error(output: &str) -> String {
    let kind = output.lines().find_map(|line| line.strip_prefix("AVATAR_PROFILE_ERROR "))
        .and_then(|line| serde_json::from_str::<Value>(line).ok());
    let reason = match kind.as_ref().and_then(|value| value["kind"].as_str()) {
        Some("spend_limit") => "The model provider's configured spending limit has been reached. Choose another connected model in AI models, or review the provider budget.",
        Some("upstream_capacity") => "The selected cloud model is temporarily at capacity upstream. Retry setup later, or choose another connected model in AI models. This is not a laptop memory failure.",
        Some("rate_limit") => "The model provider is limiting requests (HTTP 429). Retry setup later or choose another connected model in AI models.",
        Some("authentication") => "The model provider rejected authentication. Reconnect it in Accounts, then retry setup.",
        Some("model_not_found") => "The provider does not recognize the selected model (HTTP 404), so the readiness test message could not be sent. Choose another model in AI models.",
        Some("provider_unavailable") => "The model provider returned a server error during the readiness test message. Retry setup later or choose another connected model in AI models.",
        Some("provider_rejected") => "The model provider rejected the readiness test message. Check the selected model and connection in AI models.",
        Some("connection") => "The model provider could not be reached during the readiness check. Check your network and connection in AI models, then retry setup.",
        Some("no_model") => "No model is selected for this profile. Choose one in AI models.",
        Some("turn_incomplete") => "The model received the readiness test message but did not finish a reply. Try another model in AI models.",
        Some("small_context") => "The local model is serving less than the required 64K context window. Choose a model with a larger context in AI models.",
        _ => match kind.as_ref().and_then(|value| value["stage"].as_str()) {
            Some("runtime-resolution") => "Readiness failed while resolving the provider connection for this profile. Check its sign-in in AI models; existing selections were kept.",
            Some("agent-initialization") => "Readiness failed while starting the assistant for this profile. Check its connection and model in AI models; existing selections were kept.",
            Some("assistant-turn") => "Readiness failed while sending the test message to the model. Check the model and its connection in AI models; existing selections were kept.",
            _ if output.trim().is_empty() => "The readiness check timed out or could not start. Retry setup; existing selections were kept.",
            _ => "The configured assistant profile did not pass readiness. Check its connection and served model context in AI models; existing selections were kept.",
        },
    };
    reason.into()
}

fn bundled_uv_candidates(app: &tauri::AppHandle) -> Vec<PathBuf> {
    bundled_sidecar_candidates(app, "uv")
}

fn bundled_rg_candidates(app: &tauri::AppHandle) -> Vec<PathBuf> {
    bundled_sidecar_candidates(app, "rg")
}

fn bundled_sidecar_candidates(app: &tauri::AppHandle, name: &str) -> Vec<PathBuf> {
    let mut candidates = exe_dir_sidecar_candidates(name);
    for relative in [
        sidecar_file_name(&format!("binaries/{name}"), target_triple()),
        format!("binaries/{name}"),
    ] {
        if let Ok(path) = app.path().resolve(&relative, BaseDirectory::Resource) {
            candidates.push(path);
        }
    }
    if let Ok(resource_dir) = app.path().resource_dir() {
        candidates.push(resource_dir.join(sidecar_file_name(
            &format!("binaries/{name}"),
            target_triple(),
        )));
        candidates.push(resource_dir.join("binaries").join(executable_name(name)));
    }
    candidates
}

// Tauri places externalBin sidecars next to the app executable: unsuffixed in
// dev (target/debug) and macOS bundles (Contents/MacOS), triple-suffixed in
// other bundler layouts. The resource-dir binaries/ paths never contain them.
fn exe_dir_sidecar_candidates(name: &str) -> Vec<PathBuf> {
    let Some(exe_dir) = env::current_exe()
        .ok()
        .and_then(|path| path.parent().map(PathBuf::from))
    else {
        return Vec::new();
    };
    vec![
        exe_dir.join(executable_name(name)),
        exe_dir.join(sidecar_file_name(name, target_triple())),
    ]
}

fn choose_uv_path(
    env_override: Option<&str>,
    app_data_uv_path: PathBuf,
    bundled_candidates: &[PathBuf],
) -> PathBuf {
    if let Some(path) = env_override
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
    {
        return path;
    }
    if app_data_uv_path.exists() {
        return app_data_uv_path;
    }
    // Tauri packages externalBin entries with a target-triple suffix; the
    // unsuffixed candidate keeps dev resources and future bundler changes
    // recoverable without falling back to a user-installed uv on PATH.
    bundled_candidates
        .iter()
        .find(|path| path.exists())
        .cloned()
        .unwrap_or(app_data_uv_path)
}

fn create_scoped_dirs(paths: &HermesPaths) -> Result<(), String> {
    for path in [
        &paths.app_bin_dir,
        &paths.python_install_dir,
        &paths.tool_dir,
        &paths.tool_bin_dir,
        &paths.cache_dir,
        &paths.hermes_home,
    ] {
        fs::create_dir_all(path).map_err(|error| error.to_string())?;
    }
    install_bundled_rg(paths)?;
    Ok(())
}

/// Puts the bundled ripgrep where Hermes looks for it, replacing the copy an
/// earlier app version left there.
fn install_bundled_rg(paths: &HermesPaths) -> Result<(), String> {
    let Some(candidate) = paths
        .bundled_rg_candidates
        .iter()
        .find(|path| path.exists())
    else {
        return Ok(());
    };
    let installed = paths.rg_path.exists();
    if installed && same_file_contents(candidate, &paths.rg_path) {
        return Ok(());
    }
    // Rename into place: overwriting a signed executable breaks it on macOS.
    let staged = paths
        .rg_path
        .with_file_name(format!(".rg-{}", uuid::Uuid::new_v4()));
    let result = fs::copy(candidate, &staged).and_then(|_| {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&staged, fs::Permissions::from_mode(0o755))?;
        }
        fs::rename(&staged, &paths.rg_path)
    });
    if let Err(error) = result {
        let _ = fs::remove_file(&staged);
        // A search may be running the old copy; it works until the next start.
        if !installed {
            return Err(error.to_string());
        }
    }
    Ok(())
}

fn same_file_contents(left: &Path, right: &Path) -> bool {
    let size = |path: &Path| fs::metadata(path).map(|data| data.len()).ok();
    size(left) == size(right)
        && matches!((fs::read(left), fs::read(right)), (Ok(a), Ok(b)) if a == b)
}

fn has_managed_profile_models(paths: &HermesPaths) -> bool {
    ["runtime/assistant-profile-models.json", "runtime/assistant-team.json"]
        .iter()
        .any(|path| paths.hermes_home.join(path).is_file())
}

fn write_provider_config(paths: &HermesPaths, selected_model: Option<&str>) -> Result<(), String> {
    if has_managed_profile_models(paths) { return Ok(()); }
    let model = selected_model
        .and_then(non_empty)
        .map(str::to_string)
        .or_else(|| env_key("HERMES_MODEL"));
    let provider = normalized_provider(
        env::var("HERMES_INFERENCE_PROVIDER")
            .ok()
            .as_deref()
            .unwrap_or("ollama"),
    );
    let base_url = hermes_base_url();
    let inference_provider = env::var("HERMES_INFERENCE_PROVIDER")
        .unwrap_or_else(|_| "ollama".to_string());

    let mut model_config = serde_json::Map::new();
    if let Some(model) = model {
        model_config.insert("default".to_string(), json!(model));
    }
    model_config.insert("provider".to_string(), json!(provider));
    model_config.insert("base_url".to_string(), json!(base_url));
    insert_env_string(&mut model_config, "api_mode", "HERMES_API_MODE");
    insert_env_u64(&mut model_config, "context_length", "HERMES_CONTEXT_LENGTH");
    insert_env_u64(&mut model_config, "ollama_num_ctx", "HERMES_OLLAMA_NUM_CTX");
    insert_env_u64(&mut model_config, "max_tokens", "HERMES_MAX_TOKENS");
    for key in ["context_length", "ollama_num_ctx"] {
        model_config
            .entry(key.to_string())
            .or_insert_with(|| json!(HERMES_MIN_CONTEXT_LENGTH));
    }

    let mut config = json!({
        "model": Value::Object(model_config),
        // The ACP composite keeps Hermes' built-in skills, file, terminal,
        // browser and coding tools. The extra toolsets make computer use,
        // scheduling, image generation, and speech eligible when Hermes' own
        // runtime and provider requirements allow each tool.
        "platform_toolsets": { "acp": ASSISTANT_ACP_TOOLSETS },
        // Hermes renders auto-loaded skills in the system prompt for each
        // ACP session. The presentation contract is needed for the agent to
        // choose Assistant's real structured views; preserve an explicit
        // skills.auto_load selection in an existing user config.
        "skills": { "auto_load": ["assistant-rich-presentation", "assistant-hermes-scheduled-work"] },
        "memory": {
            "provider": "holographic"
        },
        "plugins": {
            "hermes-memory-store": {
                "db_path": "$HERMES_HOME/memory_store.db",
                // Explicit fact_store writes remain provider-owned. The
                // upstream regex auto-extractor is intentionally disabled
                // because it cannot attach Assistant timeline provenance.
                "auto_extract": false,
                "default_trust": 0.5,
                "min_trust_threshold": 0.3,
                "hrr_dim": 1024
            }
        },
        // Assistant owns the durable, deterministic conversation title.
        // Hermes session titles are not projected into the product and would
        // otherwise spend another local-model request after the first turn.
        "auxiliary": {
            "title_generation": {
                "enabled": false
            }
        }
    });
    fs::create_dir_all(&paths.hermes_home).map_err(|error| error.to_string())?;
    let config_path = paths.hermes_home.join("config.yaml");
    let mut merged = match fs::read_to_string(&config_path) {
        Ok(contents) => {
            let mut parsed: Value = serde_yaml::from_str(&contents).map_err(|error| {
                format!("Hermes config.yaml is invalid; keeping it unchanged: {error}")
            })?;
            if !parsed.is_object() {
                return Err("Hermes config.yaml must be a mapping; keeping it unchanged.".into());
            }
            configure_managed_computer_use_visibility(Some(&contents), &mut parsed);
            configure_managed_local_vision(Some(&contents), &mut parsed, &inference_provider, &base_url);
            migrate_assistant_acp_toolsets(&contents, &mut parsed);
            migrate_assistant_auto_loaded_skills(&contents, &mut parsed);
            parsed
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            let mut fresh = json!({});
            // A new local execution profile thinks hard (Avatar alone uses low;
            // see reasoning_effort_for in hermes_companion.py). Store it in
            // Hermes so health checks and actual turns use the same setting;
            // never insert it into an existing or cloud profile.
            if matches!(inference_provider.trim().to_ascii_lowercase().as_str(), "ollama" | "local")
                && url::Url::parse(&base_url).is_ok_and(|endpoint| endpoint.scheme() == "http"
                    && matches!(endpoint.host_str(), Some("127.0.0.1" | "localhost" | "::1" | "[::1]")))
            {
                fresh["agent"] = json!({"reasoning_effort":"high"});
            }
            configure_managed_computer_use_visibility(None, &mut fresh);
            configure_managed_local_vision(None, &mut fresh, &inference_provider, &base_url);
            fresh
        }
        Err(error) => return Err(error.to_string()),
    };
    if merged.get("model").is_some_and(|model| !model.is_object()) {
        return Err("Hermes model config must be a mapping; keeping config.yaml unchanged.".into());
    }
    // Hermes owns a managed llama.cpp binding. Assistant never seeds that
    // provider name, and the Ollama bootstrap values would shadow the managed
    // endpoint and clamp its context window.
    let managed_binding = matches!(
        merged.pointer("/model/provider").and_then(Value::as_str),
        Some("llamacpp" | "llama-cpp" | "llama.cpp")
    );
    if managed_binding {
        config["model"] = json!({});
    }
    merge_missing_config(&mut merged, &config);
    if let Some(selected_model) = selected_model.and_then(non_empty).filter(|_| !managed_binding) {
        merged["model"]["default"] = json!(selected_model);
    }
    // Hermes reads config.yaml through PyYAML; JSON is valid YAML. These
    // defaults add no API keys. Keep a failed parse from destroying a user's
    // skills, MCP servers, or explicit toolset choices.
    let contents = format!(
        "{}\n",
        serde_json::to_string_pretty(&merged).map_err(|error| error.to_string())?
    );
    configure_assistant_skills(&paths.hermes_home, true)?;
    if fs::read_to_string(&config_path).ok().is_some_and(|existing|
        serde_yaml::from_str::<Value>(&existing).is_ok_and(|parsed| parsed == merged)) {
        return Ok(());
    }
    fs::write(config_path, contents).map_err(|error| error.to_string())
}

fn configure_managed_local_vision(
    contents: Option<&str>,
    config: &mut Value,
    inference_provider: &str,
    default_base_url: &str,
) {
    // Hermes owns multimodal routing. Its auto route cannot use a text-only
    // main model without another provider. Standard Assistant setup installs
    // Qwen 0.8B; use that small local vision model without changing the chat
    // selection, downloading a model, or introducing another agent loop.
    if !matches!(inference_provider.trim().to_ascii_lowercase().as_str(), "ollama" | "local") {
        return;
    }
    if let Some(auxiliary) = config.get("auxiliary") {
        if !auxiliary.is_object() || auxiliary.get("vision").is_some() {
            return;
        }
    }
    if let Some(contents) = contents {
        if serde_json::from_str::<Value>(contents).is_err()
            || config["memory"]["provider"] != "holographic"
            || config["plugins"]["hermes-memory-store"]["db_path"] != "$HERMES_HOME/memory_store.db"
            || !(config["platform_toolsets"]["acp"] == json!(["hermes-acp", "computer_use"])
                || config["platform_toolsets"]["acp"] == json!(ASSISTANT_ACP_TOOLSETS))
            || config["model"]["provider"] != "custom"
        {
            return;
        }
    }
    let base_url = match config.get("model").and_then(|model| model.get("base_url")) {
        Some(Value::String(value)) => value.as_str(),
        Some(_) => return,
        None if contents.is_none() => default_base_url,
        None => return,
    };
    let Ok(endpoint) = url::Url::parse(base_url) else { return };
    if endpoint.scheme() != "http"
        || !matches!(endpoint.host_str(), Some("127.0.0.1" | "localhost" | "::1" | "[::1]"))
        || endpoint.port_or_known_default() != Some(11434)
        || !matches!(endpoint.path(), "/v1" | "/v1/")
        || !endpoint.username().is_empty()
        || endpoint.password().is_some()
        || endpoint.query().is_some()
        || endpoint.fragment().is_some()
    {
        return;
    }
    let vision = json!({
        "provider": "ollama",
        "model": "qwen3.5:0.8b",
        "base_url": base_url,
        "api_key": "",
        "reasoning_effort": "none"
    });
    config["auxiliary"]["vision"] = vision;
}

fn configure_managed_computer_use_visibility(contents: Option<&str>, config: &mut Value) {
    if !config["tools"]["tool_search"].is_null() {
        return;
    }
    if let Some(contents) = contents {
        let assistant_generated = serde_json::from_str::<Value>(contents).is_ok()
            && config["memory"]["provider"] == "holographic"
            && config["plugins"]["hermes-memory-store"]["db_path"]
                == "$HERMES_HOME/memory_store.db"
            && (config["platform_toolsets"]["acp"] == json!(["hermes-acp", "computer_use"])
                || config["platform_toolsets"]["acp"] == json!(ASSISTANT_ACP_TOOLSETS));
        if !assistant_generated {
            return;
        }
    }
    config["tools"]["tool_search"]["defer"] = json!(ASSISTANT_HERMES_DEFERRED_TOOLS);
}

fn migrate_assistant_acp_toolsets(contents: &str, config: &mut Value) {
    // Assistant writes JSON YAML. Only upgrade its own old default; leave
    // hand-edited YAML and every explicit toolset selection untouched.
    if serde_json::from_str::<Value>(contents).is_err()
        || config["platform_toolsets"]["acp"] != json!(["hermes-acp", "computer_use"])
        || config["memory"]["provider"] != "holographic"
        || config["plugins"]["hermes-memory-store"]["db_path"] != "$HERMES_HOME/memory_store.db"
    {
        return;
    }
    config["platform_toolsets"]["acp"] = json!(ASSISTANT_ACP_TOOLSETS);
}

fn migrate_assistant_auto_loaded_skills(contents: &str, config: &mut Value) {
    // The original one-skill list was written by Assistant as JSON. Expand
    // only that exact managed default; an edited YAML file or another skill
    // selection belongs to the user and remains authoritative.
    if serde_json::from_str::<Value>(contents).is_err()
        || config["skills"]["auto_load"] != json!(["assistant-rich-presentation"])
        || config["memory"]["provider"] != "holographic"
        || config["plugins"]["hermes-memory-store"]["db_path"] != "$HERMES_HOME/memory_store.db"
        || config["auxiliary"]["title_generation"]["enabled"] != false
    {
        return;
    }
    config["skills"]["auto_load"] = json!([
        "assistant-rich-presentation",
        "assistant-hermes-scheduled-work"
    ]);
}

/// A skill Avatar installs into every Hermes home. `releases` lists every text
/// Avatar has shipped, as (version, SHA-256 of the LF-normalized text); a test
/// keeps the current source in it, so changing a skill means bumping its version.
struct ManagedAssistantSkill<'a> {
    name: &'a str,
    source: &'a str,
    releases: &'a [(&'a str, &'a str)],
}

const MANAGED_ASSISTANT_SKILLS: &[ManagedAssistantSkill<'static>] = &[
    ManagedAssistantSkill {
        name: "assistant-avatar-motion",
        source: ASSISTANT_AVATAR_MOTION_SKILL,
        releases: &[
            ("1.7.0", "32a10f0d0e0b37c4215e2209dbb9f45b063089a90fa78d243717666ded98c8de"),
            ("1.6.0", "ebc2b410f89b066b42158e800d03e223b1bed1a48a2aebf7dff7abe67f72d9b2"),
            ("1.4.0", "b7adb0ff4c8d6ded8f861c544f51e55a51d3ec60570ec2cd42a218a1ae4a5908"),
            ("1.3.0", "b70c61257576d3dd30f7ffa50ed631b6bd7565b33da780f79d0f68547bcb1d22"),
            ("1.1.0", "5f4aa71c651a71e1150293bcb5eefdaf0233c6532c66b3eee04cdf9a3c6b4493"),
            ("1.0.0", "71d9dd4454644df9d0dec7845ca5028ad63fa6791ca2c2ca43b8112a1bace95b"),
        ],
    },
    ManagedAssistantSkill {
        name: "assistant-curiosity",
        source: ASSISTANT_CURIOSITY_SKILL,
        releases: &[
            ("3.1.0", "8a6800ce33d2367b0d90b695312471bd6ad8d826c0345eb7b0404dfaac8dff31"),
            ("3.0.0", "519d8b5352220203a3de5f71d8ceb64ac1c5dc65d106fc16d966e0afb8a50194"),
            ("2.1.0", "ed7832453e34cce3ba7a715d7ec5bd232f3d9dc0b47ca9de28f13cb925e4abdc"),
            ("2.0.0", "ca02ab88f04ccbd88db47d8fb350556281eeb82b8d575f208a67a418080f18bb"),
            ("1.0.0", "afd09ee462afa4cb04351ccc4a95907984ba4eb768c4c7b30877534efd94c690"),
        ],
    },
    ManagedAssistantSkill {
        name: "assistant-personality",
        source: ASSISTANT_PERSONALITY_SKILL,
        releases: &[
            ("1.1.0", "1d44159c8450dd32ccbc3af55ab292990eb76b80383f3ad5ae0ff9e9722cda48"),
            ("1.0.0", "3428b08628fe52103147b722ad2cab40bba222fe362f4c89ce293600d7325e80"),
        ],
    },
    ManagedAssistantSkill {
        name: "assistant-rich-presentation",
        source: ASSISTANT_PRESENTATION_SKILL,
        releases: &[
            ("0.9.2", "1b6ebd31cba957bb09b4ff431a24098b76ec2d959c6b48458550d536d0f3d57b"),
            ("0.9.1", "09483aef140fa7fea43a227c375cc0a487c2e05fe81398393253096532da0a6d"),
            ("0.9.0", "3db05c7f18090d16f8b504d18df2c617076be1fa3c60e45feb7a98f5931b751a"),
            ("0.9.0", "f2d938256a50dba5b09fbb5ed92eb989ec3e3b4ae44562ea7ddd64a411dff032"),
            ("0.8.0", "358ed2c7ae9a54ff4e0cebea9289d8f7d3a001f296dbceed05419b50fec12270"),
            ("0.8.0", "c19373e8ac3180ca95d9eef9c516123aedebc319f94d861227a39b0fa842ae5b"),
            ("0.1.0", "1efe83b5591a8a26e8e44794cf8b618a817de01e19a8c5a1379d8192c27ec142"),
        ],
    },
    ManagedAssistantSkill {
        name: "assistant-hermes-scheduled-work",
        source: ASSISTANT_SCHEDULED_WORK_SKILL,
        releases: &[
            ("1.1.0", "8334a776e3ef8f7f4562c3894280f7058987ffcea148d5d70cebc0ae2ec223b6"),
            ("1.0.0", "93b4a30cd22aedd94b5011ee0a47c90f4749e60659afc15ff84073c008dce507"),
            ("0", "6114ad71a8c69aa98519edcb0a21d2e1adf69b100f5cac5fd0c2f04d39a3efad"),
            ("0", "fc07702bf3435e8006cf46d0181f17eeab95906e28535b615cf106b2f2416d79"),
        ],
    },
    ManagedAssistantSkill {
        name: "assistant-discord-setup",
        source: ASSISTANT_DISCORD_SETUP_SKILL,
        releases: &[
            ("1.1.0", "058e89ad89dfc8e30f52df412cd70f18090ee0165d24195957fe83ae6382eb40"),
            ("1.0.0", "5cb68201d93ccd04c3d59e7b2a770157382292dc87fdef5d40ade15bc95dd126"),
            ("0", "41ee71dd1afe5f610cbbe03f9cb6ff5ef260de2151175daea6ac16409cebf73e"),
            ("0", "a489d82b2fe0a3019a655af097dff557fc1ba286de22fd73756050be24387b47"),
        ],
    },
    ManagedAssistantSkill {
        name: "assistant-self-config",
        source: ASSISTANT_SELF_CONFIG_SKILL,
        releases: &[
            ("0.8.3", "d475c244668f7c087ee691e5c75aee2c2132bdee9c1b1e47057fa963f5e3a567"),
            // A build on 2026-12-29 installed the 0.8.3 text while it still said 0.8.2.
            ("0.8.2", "f93ac9a75bcdfa4c6f6d803e30ce7b958f1c4d27a8b42d6640a82275302ad2a3"),
            ("0.8.2", "a468fd0c23419ea7561970dfae7221e7e4b73d4ea2a132fdc2299fd5aa9e9887"),
            ("0.8.1", "e705364586ba32b0e936e787ddcf3aae44dbaf84026f5032bc9065f8e8ed3d6a"),
            ("0.8.0", "b93270626ee0277c096ef8d7afbfd0642e1e7a7eec4b06c4d75af9fb6fd3491d"),
            ("0.7.1", "7ee92d2b8bb26282f7126f612a974a5e96f74f5b9606e2006d92c2d2c5c3c396"),
            ("0.7.0", "aa534303b401a9b79daeb96dc9eb47a177bb9220de83e7ff1f77c841a232425e"),
            ("0.6.0", "a0707b94b4949cc31e3e1f7c237db022a0070e965af8d0f3acb8ae3522329f76"),
            ("0.5.2", "6cedcef38bbf7d8a805e67b4435a950ad695585e7fd69aa940d0d636427661dd"),
            ("0.5.1", "935818a426746db9a1e17d0bc729c08c38ead75b3b87a81836fe1a19e5c21b7c"),
            // A build on 2026-12-08 installed an uncommitted 0.5.1 draft.
            ("0.5.1", "cead193eccae57c9e30037e1db3c49dae49a74cb891bbe087d177ef2b1361db5"),
            ("0.5.0", "347338142dd37f21cfaab2db1b57530e9757447633f1ce3c56ca0b30c1067972"),
            ("0.4.0", "a2979910ef0e3892135d85d594a42338983b3b59d6a66e5f8f3661fb9fa501ed"),
            ("0.3.0", "435335e610fef92954fea21be9f61668f9bd83ae1b5b6b674614b875f900f2d6"),
            ("0.3.0", "51ca7d618752a0c376d4ece051a944ba9d8011ce96c6a7d92e042cc8d66ea0dc"),
            ("0.2.1", "006a61bff7bb2557e4115edd648cc7a208ded13b49ca06e9cae4248973f4cfcc"),
            ("0.2.0", "f5fac64d3282beba5a8d4c1e030e3378f5b321d9feace4694d6ef9db17f65c7f"),
            ("0.1.0", "3706dbcf453f8a8e410d252b4326df22682bebce2991058d9917d1c95995f750"),
            ("0.1.0", "4321067ab19524566b88453efea10e8df9e8e3b53433db18f4966a214d325240"),
            ("0.1.0", "83f5b147c7abb1294a8e521d49e2de6859fae533441cc302c303992dfe3b5938"),
        ],
    },
    ManagedAssistantSkill {
        name: "opencode",
        source: ASSISTANT_OPENCODE_SKILL,
        releases: &[
            ("1.0.0", "cea5b8cb60305233660a7d799a41a50f82e60424299a0f376684755ce5de68a1"),
            ("0", "d7db54027423570d8599cd575795564e10e88471631670cb25f6c22173e9c070"),
        ],
    },
];

fn normalized_skill_sha256(content: &str) -> String {
    let normalized = content.replace("\r\n", "\n");
    format!("{:x}", Sha256::digest(normalized.as_bytes()))
}

/// The `version:` in a skill's front matter, compared numerically. No version
/// sorts before every version.
fn skill_version(content: &str) -> Option<Vec<u64>> {
    let content = content.replace("\r\n", "\n");
    let front = content.strip_prefix("---\n")?.split("\n---").next()?;
    let value = front.lines().find_map(|line| line.strip_prefix("version:"))?;
    value.trim().trim_matches(|c| c == '"' || c == '\'').split('.').map(|part| part.parse().ok()).collect()
}

fn skill_version_text(content: &str) -> Option<String> {
    skill_version(content).map(|parts| parts.iter().map(u64::to_string).collect::<Vec<_>>().join("."))
}

/// What one installed copy of a managed skill is, against this build's source.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SkillCopy {
    /// Byte-for-byte this build's source.
    Current,
    /// Never installed here.
    Missing,
    /// Removed after Avatar installed it: the owner opted out.
    Deleted,
    /// A text Avatar shipped or last wrote, newer or older: replace it.
    Managed,
    /// Changed locally from an older or unversioned text: replace it and keep the copy beside it.
    StaleEdit,
    /// Changed locally at this version or a newer one: keep it.
    LocalEdit,
}

impl SkillCopy {
    fn needs_install(self) -> bool {
        matches!(self, Self::Missing | Self::Managed | Self::StaleEdit)
    }
    fn label(self) -> &'static str {
        match self {
            Self::Current => "current",
            Self::Missing => "missing",
            Self::Deleted => "deleted",
            Self::Managed => "outdated",
            Self::StaleEdit => "outdated-local-edit",
            Self::LocalEdit => "local-edit",
        }
    }
}

fn classify_skill_copy(existing: Option<&str>, marker: Option<&str>, skill: &ManagedAssistantSkill<'_>) -> SkillCopy {
    let Some(existing) = existing else {
        return if marker.is_some() { SkillCopy::Deleted } else { SkillCopy::Missing };
    };
    if installed_adapter_matches(existing, skill.source) {
        return SkillCopy::Current;
    }
    let digest = normalized_skill_sha256(existing);
    if marker.is_some_and(|marker| installed_adapter_matches(existing, marker))
        || skill.releases.iter().any(|(_, sha)| *sha == digest)
    {
        return SkillCopy::Managed;
    }
    if skill_version(existing) < skill_version(skill.source) {
        SkillCopy::StaleEdit
    } else {
        SkillCopy::LocalEdit
    }
}

fn assistant_skill_homes(hermes_home: &Path) -> Result<Vec<PathBuf>, String> {
    let mut homes = vec![hermes_home.to_path_buf()];
    let profiles_dir = hermes_home.join("profiles");
    let entries = match fs::read_dir(&profiles_dir) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(homes),
        Err(error) => return Err(error.to_string()),
    };
    let mut profile_homes = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|error| error.to_string())?;
        if entry.file_name().to_string_lossy().starts_with('.') {
            continue;
        }
        let file_type = entry.file_type().map_err(|error| error.to_string())?;
        // Skip symlinks and non-directories under profiles/.
        if file_type.is_dir() {
            profile_homes.push(entry.path());
        }
    }
    profile_homes.sort();
    homes.extend(profile_homes);
    Ok(homes)
}

fn read_optional(path: &Path) -> Result<Option<String>, String> {
    match fs::read_to_string(path) {
        Ok(text) => Ok(Some(text)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.to_string()),
    }
}

fn skill_copy_at(home: &Path, skill: &ManagedAssistantSkill<'_>) -> Result<(SkillCopy, Option<String>), String> {
    let directory = home.join("skills").join(skill.name);
    let existing = read_optional(&directory.join("SKILL.md"))?;
    let marker = read_optional(&directory.join(".assistant-managed-source"))?;
    Ok((classify_skill_copy(existing.as_deref(), marker.as_deref(), skill), existing))
}

fn configure_assistant_skills(hermes_home: &Path, apply: bool) -> Result<bool, String> {
    let mut required = false;
    for home in assistant_skill_homes(hermes_home)? {
        for skill in MANAGED_ASSISTANT_SKILLS {
            if skill_copy_at(&home, skill)?.0.needs_install() {
                if apply {
                    install_assistant_skill(&home, skill)?;
                } else {
                    required = true;
                }
            }
        }
    }
    Ok(required)
}

/// Keep a locally changed copy beside the skill before Avatar replaces it.
/// Hermes loads only `SKILL.md`, so the copy is never offered to an agent.
fn keep_local_skill_copy(directory: &Path, existing: &str) -> Result<PathBuf, String> {
    let version = skill_version_text(existing).unwrap_or_else(|| "unversioned".into());
    let stamp = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or_default();
    let path = directory.join(format!("SKILL.md.local-{version}-{stamp}.bak"));
    fs::write(&path, existing).map_err(|error| error.to_string())?;
    Ok(path)
}

fn write_managed_skill(directory: &Path, source: &str) -> Result<(), String> {
    fs::create_dir_all(directory).map_err(|error| error.to_string())?;
    let temporary = directory.join(format!(".SKILL.md.{}.tmp", uuid::Uuid::new_v4()));
    fs::write(&temporary, source).map_err(|error| error.to_string())?;
    if let Err(error) = fs::rename(&temporary, directory.join("SKILL.md")) {
        let _ = fs::remove_file(&temporary);
        return Err(error.to_string());
    }
    fs::write(directory.join(".assistant-managed-source"), source).map_err(|error| error.to_string())
}

/// Bring one home's copy to this build's source, unless the owner removed it
/// or changed it at the current version.
fn install_assistant_skill(hermes_home: &Path, skill: &ManagedAssistantSkill<'_>) -> Result<(), String> {
    let directory = hermes_home.join("skills").join(skill.name);
    let (copy, existing) = skill_copy_at(hermes_home, skill)?;
    match copy {
        SkillCopy::Current => {
            let marker = directory.join(".assistant-managed-source");
            if read_optional(&marker)?.is_none_or(|stored| !installed_adapter_matches(&stored, skill.source)) {
                fs::write(marker, skill.source).map_err(|error| error.to_string())?;
            }
            Ok(())
        }
        SkillCopy::Deleted | SkillCopy::LocalEdit => Ok(()),
        SkillCopy::StaleEdit => {
            keep_local_skill_copy(&directory, existing.as_deref().unwrap_or_default())?;
            write_managed_skill(&directory, skill.source)
        }
        SkillCopy::Missing | SkillCopy::Managed => write_managed_skill(&directory, skill.source),
    }
}

fn skill_home_label(hermes_home: &Path, home: &Path) -> String {
    if home == hermes_home {
        "default".into()
    } else {
        home.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default()
    }
}

/// Every managed skill in every Hermes home, for `avatar skills status`.
fn managed_skills_report(hermes_home: &Path) -> Result<Vec<Value>, String> {
    let mut report = Vec::new();
    for home in assistant_skill_homes(hermes_home)? {
        for skill in MANAGED_ASSISTANT_SKILLS {
            let (copy, existing) = skill_copy_at(&home, skill)?;
            report.push(json!({
                "profile": skill_home_label(hermes_home, &home),
                "skill": skill.name,
                "state": copy.label(),
                "installedVersion": existing.as_deref().and_then(skill_version_text),
                "bundledVersion": skill_version_text(skill.source),
            }));
        }
    }
    Ok(report)
}

/// Reinstall this build's source everywhere, including deleted and locally
/// changed copies. A changed copy is kept beside the skill first.
fn reset_managed_skills(hermes_home: &Path, name: Option<&str>) -> Result<Vec<Value>, String> {
    if let Some(name) = name {
        if !MANAGED_ASSISTANT_SKILLS.iter().any(|skill| skill.name == name) {
            let names = MANAGED_ASSISTANT_SKILLS.iter().map(|skill| skill.name).collect::<Vec<_>>().join(", ");
            return Err(format!("{name} is not a skill Avatar manages. Managed skills: {names}."));
        }
    }
    let mut changed = Vec::new();
    for home in assistant_skill_homes(hermes_home)? {
        for skill in MANAGED_ASSISTANT_SKILLS.iter().filter(|skill| name.is_none_or(|name| name == skill.name)) {
            let directory = home.join("skills").join(skill.name);
            let (copy, existing) = skill_copy_at(&home, skill)?;
            if copy == SkillCopy::Current {
                continue;
            }
            let kept = match (copy, existing.as_deref()) {
                (SkillCopy::StaleEdit | SkillCopy::LocalEdit, Some(existing)) => Some(keep_local_skill_copy(&directory, existing)?),
                _ => None,
            };
            write_managed_skill(&directory, skill.source)?;
            changed.push(json!({
                "profile": skill_home_label(hermes_home, &home),
                "skill": skill.name,
                "was": copy.label(),
                "keptCopy": kept.map(|path| path.to_string_lossy().into_owned()),
            }));
        }
    }
    Ok(changed)
}

pub(crate) fn skills_status(app: &tauri::AppHandle) -> Result<Value, String> {
    Ok(json!({ "skills": managed_skills_report(&hermes_paths(app).hermes_home)? }))
}

pub(crate) fn skills_reset(app: &tauri::AppHandle, name: Option<&str>) -> Result<Value, String> {
    Ok(json!({ "reset": reset_managed_skills(&hermes_paths(app).hermes_home, name)? }))
}

fn merge_missing_config(target: &mut Value, defaults: &Value) {
    let (Some(target), Some(defaults)) = (target.as_object_mut(), defaults.as_object()) else {
        return;
    };
    for (key, value) in defaults {
        match target.get_mut(key) {
            Some(existing) => merge_missing_config(existing, value),
            None => {
                target.insert(key.clone(), value.clone());
            }
        }
    }
}

/// A source launcher's dependency ledger is scoped to its data home. Ask
/// native PM to prepare this new home; do not copy the external installation
/// or acquire its update ownership. Called only by setup or an idle switch.
fn prepare_external_runtime(paths: &HermesPaths) -> Result<(), String> {
    if paths.tool_bin_dir.join(executable_name("python")).is_file() { return Ok(()); }
    if native_hermes_command(&paths.hermes_path).is_none() {
        return Err("The existing Hermes installation cannot resolve its native runtime. Repair it with Hermes; its files were kept.".into());
    }
    let environment = scoped_env(paths);
    if probe_stdout_with_env(&paths.hermes_path, &["--version"], HERMES_STARTUP_PROBE_TIMEOUT, &environment).is_some() { return Ok(()); }
    let diagnostics = paths.hermes_home.join("runtime/external-runtime-setup.log");
    if !probe_output_with_diagnostics(&paths.hermes_path, &["pm", "install", "--extra", "acp", "--extra", "web"],
        StdDuration::from_secs(1200), &environment, Some(&diagnostics)).is_some_and(|(ok, _)| ok) {
        let log_text = fs::read_to_string(&diagnostics).unwrap_or_default();
        if let Some(message) = format_transient_windows_pm_staging_rename_error(&log_text) {
            return Err(format!("{message} Its external installation was kept."));
        }
        return Err("Hermes could not prepare this application's dependency environment. Its external installation was kept; inspect setup details before retrying.".into());
    }
    if probe_stdout_with_env(&paths.hermes_path, &["--version"], HERMES_STARTUP_PROBE_TIMEOUT, &environment).is_none() {
        return Err("The existing Hermes runtime did not confirm readiness after preparation.".into());
    }
    Ok(())
}

fn native_hermes_command(executable: &Path) -> Option<Vec<String>> {
    let output = probe_stdout(executable, &["--print-runtime-command", "--module", "types"], HERMES_STARTUP_PROBE_TIMEOUT)?;
    let arguments: Vec<String> = serde_json::from_str(output.trim()).ok()?;
    if arguments.len() != 4 || arguments[1] != "-I" || arguments[2] != "-c" || arguments.iter().any(|s| s.len() > 64 * 1024) {
        return None;
    }
    let python = Path::new(&arguments[0]);
    (python.is_absolute() && python.is_file()).then_some(arguments)
}

/// Largest adapter source passed directly as a `-c` argument.
const PYTHON_INLINE_SOURCE_LIMIT: usize = 8 * 1024;

/// Windows rejects command lines over 32,767 UTF-16 units (os error 206), and
/// the embedded adapters are several hundred KB. Larger sources are stored as a
/// content-addressed file and `-c` carries only a loader. It execs the source in
/// `__main__`, so `sys.argv` and the globals match a direct `-c` run.
fn python_inline_source(directory: &Path, source: &str) -> Result<String, String> {
    if source.len() <= PYTHON_INLINE_SOURCE_LIMIT {
        return Ok(source.to_string());
    }
    let path = python_source_file(directory, source)?;
    let literal = serde_json::to_string(&path.to_string_lossy()).map_err(|error| error.to_string())?;
    Ok(format!("exec(compile(open({literal},encoding='utf-8').read(),'<string>','exec'))"))
}

fn adapter_scripts_dir(paths: &HermesPaths) -> PathBuf {
    paths.cache_dir.join("adapter-scripts")
}

/// The single store for adapter sources too large to pass inline: one
/// content-addressed file per source, committed atomically and reused.
fn python_source_file(directory: &Path, source: &str) -> Result<PathBuf, String> {
    let path = directory.join(format!("{:x}.py", Sha256::digest(source.as_bytes())));
    if fs::read(&path).ok().as_deref() != Some(source.as_bytes()) {
        fs::create_dir_all(directory).map_err(|error| format!("Prepare Hermes adapter scripts: {error}"))?;
        let mut staged = tempfile::NamedTempFile::new_in(directory)
            .map_err(|error| format!("Stage Hermes adapter script: {error}"))?;
        staged.write_all(source.as_bytes()).map_err(|error| format!("Write Hermes adapter script: {error}"))?;
        // A concurrent launch may have committed the same content first.
        if let Err(error) = staged.persist(&path) {
            if fs::read(&path).ok().as_deref() != Some(source.as_bytes()) {
                return Err(format!("Commit Hermes adapter script: {}", error.error));
            }
        }
    }
    Ok(path)
}

/// Run adapter code through the selected installation's native bootstrap. Older
/// virtualenv installs retain their direct interpreter contract. No generation
/// path or dependency selection is inferred or cached by Assistant.
fn hermes_script_command(paths: &HermesPaths, source: &str) -> Result<Command, String> {
    let source = python_inline_source(&adapter_scripts_dir(paths), source)?;
    let source = source.as_str();
    if paths.tool_bin_dir.join(executable_name("python")).is_file() {
        let mut command = crate::hidden_process::command(hermes_python_path(paths));
        command.args(["-I", "-c", source]);
        return Ok(command);
    }
    let mut arguments = native_hermes_command(&paths.hermes_path)
        .ok_or("The selected Hermes installation could not resolve its native runtime. Repair it with Hermes; existing data was kept.")?;
    // Extend the published isolated Python command after its native bootstrap.
    // The no-op stdlib module leaves argv and stdio available to the adapter;
    // Hermes still resolves and leases its dependency generation at child start.
    arguments[3].push('\n');
    arguments[3].push_str(source);
    let mut command = crate::hidden_process::command(&arguments[0]);
    command.args(&arguments[1..]);
    Ok(command)
}

fn probe_hermes_script(paths: &HermesPaths, source: &str, args: &[&str], timeout: StdDuration,
    environment: &[(String, String)], diagnostics: Option<&Path>) -> Option<(bool, String)> {
    // Profile probes compose several embedded adapters; hermes_script_command
    // keeps them within Windows' command-line limit.
    let mut command = hermes_script_command(paths, source).ok()?;
    command.args(args);
    probe_command_output(command, timeout, environment, diagnostics)
}

fn hermes_source_root(paths: &HermesPaths) -> Result<PathBuf, String> {
    let script = "import hermes_cli,json;from pathlib import Path;print(json.dumps(str(Path(hermes_cli.__file__).resolve().parent.parent)))";
    let (ok, output) = probe_hermes_script(paths, script, &[], StdDuration::from_secs(10), &scoped_env(paths), None)
        .ok_or("Hermes did not resolve its source installation.")?;
    if !ok { return Err("Hermes source resolution failed.".into()); }
    let source: PathBuf = serde_json::from_str(output.trim()).map_err(|_| "Hermes returned an invalid source location.")?;
    if !source.is_absolute() || !source.join("hermes_cli/__init__.py").is_file() { return Err("Hermes source location is unavailable.".into()); }
    Ok(source)
}

fn hermes_python_path(paths: &HermesPaths) -> PathBuf {
    let managed = paths.tool_bin_dir.join(executable_name("python"));
    if managed.is_file() {
        return managed;
    }
    if let Some(arguments) = native_hermes_command(&paths.hermes_path) { return PathBuf::from(&arguments[0]); }
    let environment = paths.tool_dir.join("hermes-agent");
    if cfg!(target_os = "windows") {
        environment.join("Scripts").join("python.exe")
    } else {
        environment.join("bin").join("python")
    }
}

fn scoped_env(paths: &HermesPaths) -> Vec<(String, String)> {
    let mut envs = vec![
        (
            "HERMES_HOME".to_string(),
            paths.hermes_home.display().to_string(),
        ),
        (
            "UV_PYTHON_PREFERENCE".to_string(),
            "only-managed".to_string(),
        ),
        (
            "UV_PYTHON_INSTALL_DIR".to_string(),
            paths.python_install_dir.display().to_string(),
        ),
        (
            "UV_TOOL_DIR".to_string(),
            paths.tool_dir.display().to_string(),
        ),
        (
            "UV_TOOL_BIN_DIR".to_string(),
            paths.tool_bin_dir.display().to_string(),
        ),
        (
            "UV_CACHE_DIR".to_string(),
            paths.cache_dir.display().to_string(),
        ),
    ];
    if let Some(data) = paths.app_bin_dir.parent() {
        envs.push(("ASSISTANT_OLLAMA_RESIDENCY".into(), data.join(crate::ollama_residency::SETTINGS_FILE).display().to_string()));
        envs.push(("ASSISTANT_OLLAMA_LOCAL_ENDPOINT".into(), crate::llm_backend::ollama_endpoint()));
        envs.push(("ASSISTANT_OLLAMA_IDLE_SECONDS".into(), crate::ollama_residency::idle_seconds().to_string()));
    }
    let speech_models = paths
        .hermes_home
        .parent()
        .and_then(|home| home.parent())
        .map(|app_data| app_data.join("speech-models"));
    if let Some(root) = speech_models.filter(|path| !path.as_os_str().is_empty()) {
        envs.push((
            "ASSISTANT_SPEECH_MODELS_ROOT".into(),
            root.display().to_string(),
        ));
    }
    if std::env::var("ASSISTANT_HERMES_NATIVE_CONVERSATION_VERSION").as_deref() == Ok("1") {
        envs.push(("ASSISTANT_HERMES_NATIVE_CONVERSATION_VERSION".into(), "1".into()));
        if std::env::var("ASSISTANT_HERMES_NATIVE_HANDOFF_VERSION").as_deref() == Ok("1") {
            envs.push(("ASSISTANT_HERMES_NATIVE_HANDOFF_VERSION".into(), "1".into()));
            if std::env::var("ASSISTANT_HERMES_NATIVE_GOALS_VERSION").as_deref() == Ok("1") {
                envs.push(("ASSISTANT_HERMES_NATIVE_GOALS_VERSION".into(), "1".into()));
            }
        }
    }
    // Every Hermes entrypoint sees the same source. A later CLI sync must not
    // discard supplemental manifest entries and resurrect user-deleted skills.
    let source = bundled_skill_source(paths);
    if source.is_dir() {
        envs.push((
            "HERMES_BUNDLED_SKILLS".to_string(),
            source.display().to_string(),
        ));
    }
    // Anything Hermes runs, including its terminal tool, is an agent to
    // `avatar`: it asks the owner before changing configuration.
    envs.push((
        crate::agent_ctl::CALLER_ENV.to_string(),
        crate::agent_ctl::CALLER_AGENT.to_string(),
    ));
    if let Ok(socket) = env::var("ASSISTANT_CTL_SOCKET") {
        if !socket.trim().is_empty() {
            envs.push(("ASSISTANT_CTL_SOCKET".to_string(), socket));
        }
    }
    let priority_bins = avatar_cli_dir_for_exe(env::current_exe().ok().as_deref());
    // Finder-launched apps do not inherit the shell's Codex bundle directory.
    // Expose an already installed CLI to Hermes' own terminal/delegation tools;
    // never install it or take precedence over the user's CLI on PATH.
    #[cfg(target_os = "macos")]
    let fallback_bins = macos_codex_executable()
        .and_then(|path| path.parent().map(Path::to_path_buf));
    #[cfg(not(target_os = "macos"))]
    let fallback_bins: Option<PathBuf> = None;
    envs.push((
        "PATH".to_string(),
        hermes_tool_path(
            paths,
            priority_bins,
            &env::var("PATH").unwrap_or_default(),
            fallback_bins,
        ),
    ));
    // Hermes' browser readiness probe checks this override and executables on
    // PATH, but macOS app bundles in /Applications are not on PATH. Point its
    // own agent-browser process at an installed Chromium without adding a
    // browser implementation or changing the user's explicit override.
    #[cfg(target_os = "macos")]
    if env::var_os("AGENT_BROWSER_EXECUTABLE_PATH").is_none() {
        if let Some(browser) = macos_chromium_executable() {
            envs.push((
                "AGENT_BROWSER_EXECUTABLE_PATH".to_string(),
                browser.display().to_string(),
            ));
        }
    }
    envs
}

fn avatar_cli_dir_for_exe(exe_path: Option<&Path>) -> Option<PathBuf> {
    let exe_path = exe_path?;
    let binary = executable_name("avatar");
    if let Some(dir) = exe_path.parent().filter(|dir| dir.join(&binary).is_file()) {
        return Some(dir.to_path_buf());
    }
    fs::canonicalize(exe_path)
        .ok()
        .and_then(|resolved| resolved.parent().map(Path::to_path_buf))
        .filter(|dir| dir.join(&binary).is_file())
}

fn hermes_tool_path(
    paths: &HermesPaths,
    priority_bins: impl IntoIterator<Item = PathBuf>,
    inherited: &str,
    fallback_bins: impl IntoIterator<Item = PathBuf>,
) -> String {
    let mut entries = vec![
        paths.tool_bin_dir.display().to_string(),
        paths.app_bin_dir.display().to_string(),
    ];
    for entry in priority_bins
        .into_iter()
        .map(|path| path.display().to_string())
        .chain(
            inherited
                .split(path_delimiter())
                .filter(|entry| !entry.is_empty())
                .map(str::to_owned),
        )
        .chain(fallback_bins.into_iter().map(|path| path.display().to_string()))
    {
        if !entry.is_empty() && !entries.contains(&entry) {
            entries.push(entry);
        }
    }
    entries.join(path_delimiter())
}

#[cfg(target_os = "macos")]
fn macos_codex_executable() -> Option<PathBuf> {
    let relative = "ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex";
    let mut candidates = vec![PathBuf::from("/Applications").join(relative)];
    if let Some(home) = env::var_os("HOME") {
        candidates.push(PathBuf::from(home).join("Applications").join(relative));
    }
    first_executable(candidates)
}

#[cfg(target_os = "macos")]
fn macos_chromium_executable() -> Option<PathBuf> {
    let mut candidates = vec![PathBuf::from(
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    )];
    if let Some(home) = env::var_os("HOME") {
        candidates.push(
            PathBuf::from(home).join("Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
        );
    }
    first_executable(candidates)
}

#[cfg(target_os = "macos")]
fn first_executable(candidates: impl IntoIterator<Item = PathBuf>) -> Option<PathBuf> {
    use std::os::unix::fs::PermissionsExt;
    candidates.into_iter().find(|path| {
        fs::metadata(path)
            .is_ok_and(|metadata| metadata.is_file() && metadata.permissions().mode() & 0o111 != 0)
    })
}

fn provider_env() -> Vec<(String, String)> {
    let provider = normalized_provider(
        env::var("HERMES_INFERENCE_PROVIDER")
            .ok()
            .as_deref()
            .unwrap_or("ollama"),
    );
    let base_url = hermes_base_url();
    let mut envs = vec![(
        "HERMES_INFERENCE_PROVIDER".to_string(),
        provider.to_string(),
    )];
    let api_key = env::var("HERMES_API_KEY_ENV")
        .ok()
        .as_deref()
        .and_then(non_empty)
        .and_then(|key| env::var(key).ok())
        .and_then(|value| non_empty(&value).map(str::to_string))
        .or_else(|| provider_api_key(provider, &base_url));

    if let Some(api_key) = api_key {
        envs.push(("OPENAI_API_KEY".to_string(), api_key));
    } else if provider == "custom" && is_local_endpoint(&base_url) {
        envs.push(("OPENAI_API_KEY".to_string(), "no-key-required".to_string()));
    }
    envs
}

fn hermes_base_url() -> String {
    let endpoint = env::var("HERMES_BASE_URL")
        .ok()
        .and_then(|value| non_empty(&value).map(str::to_string))
        .or_else(|| env::var("OLLAMA_HOST").ok())
        .and_then(|value| non_empty(&value).map(str::to_string))
        .unwrap_or_else(|| "http://127.0.0.1:11434".to_string());
    openai_compatible_base_url(&endpoint)
}

fn normalized_provider(provider: &str) -> &'static str {
    match provider.trim().to_ascii_lowercase().as_str() {
        "ollama" | "local" | "lmstudio" | "vllm" | "llamacpp" | "llama.cpp" | "llama-cpp" => {
            "custom"
        }
        "openrouter" => "openrouter",
        "anthropic" => "anthropic",
        "openai" => "openai",
        _ => "custom",
    }
}

fn openai_compatible_base_url(endpoint: &str) -> String {
    let normalized = endpoint.trim().trim_end_matches('/').to_string();
    if normalized.ends_with("/v1") {
        normalized
    } else {
        format!("{normalized}/v1")
    }
}

fn non_empty(value: &str) -> Option<&str> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed)
    }
}

fn provider_api_key(provider: &str, base_url: &str) -> Option<String> {
    if provider == "openrouter" || host_matches(base_url, "openrouter.ai") {
        return env_key("OPENROUTER_API_KEY").or_else(|| env_key("OPENAI_API_KEY"));
    }
    if provider == "custom" {
        if host_matches(base_url, "ollama.com") {
            return env_key("OLLAMA_API_KEY");
        }
        if host_matches(base_url, "openai.com") || host_matches(base_url, "openai.azure.com") {
            return env_key("OPENAI_API_KEY");
        }
        return None;
    }
    env_key("OPENAI_API_KEY")
}

fn env_key(name: &str) -> Option<String> {
    env::var(name)
        .ok()
        .and_then(|value| non_empty(&value).map(str::to_string))
}

fn host_matches(base_url: &str, domain: &str) -> bool {
    let host = url_host(base_url);
    host.as_deref() == Some(domain)
        || host
            .as_deref()
            .is_some_and(|value| value.ends_with(&format!(".{domain}")))
}

fn is_local_endpoint(base_url: &str) -> bool {
    matches!(
        url_host(base_url).as_deref(),
        Some("localhost" | "127.0.0.1" | "::1" | "0.0.0.0")
    )
}

fn url_host(base_url: &str) -> Option<String> {
    let after_scheme = base_url
        .split_once("://")
        .map(|(_, rest)| rest)
        .unwrap_or(base_url);
    let authority = after_scheme.split('/').next()?.trim();
    if authority.is_empty() {
        return None;
    }
    if authority.starts_with('[') {
        return authority
            .split(']')
            .next()
            .map(|value| value.trim_start_matches('[').to_ascii_lowercase());
    }
    authority
        .split('@')
        .next_back()
        .and_then(|value| value.split(':').next())
        .map(|value| value.to_ascii_lowercase())
}

fn insert_env_string(config: &mut serde_json::Map<String, Value>, key: &str, env_key: &str) {
    if let Ok(value) = env::var(env_key) {
        if let Some(value) = non_empty(&value) {
            config.insert(key.to_string(), json!(value));
        }
    }
}

fn insert_env_u64(config: &mut serde_json::Map<String, Value>, key: &str, env_key: &str) {
    if let Ok(value) = env::var(env_key) {
        if let Ok(parsed) = value.trim().parse::<u64>() {
            if parsed > 0 {
                config.insert(key.to_string(), json!(parsed));
            }
        }
    }
}

fn command_stdout(command: &PathBuf, args: &[&str]) -> Option<String> {
    probe_stdout(command, args, HERMES_STARTUP_PROBE_TIMEOUT)
}

fn probe_stdout(command: &Path, args: &[&str], timeout: StdDuration) -> Option<String> {
    probe_stdout_with_env(command, args, timeout, &[])
}

fn probe_stdout_with_env(command: &Path, args: &[&str], timeout: StdDuration, environment: &[(String, String)]) -> Option<String> {
    let (successful, report) = probe_output_with_env(command, args, timeout, environment)?;
    successful.then_some(report)
}

fn probe_output_with_env(command: &Path, args: &[&str], timeout: StdDuration, environment: &[(String, String)]) -> Option<(bool, String)> {
    probe_output_with_diagnostics(command, args, timeout, environment, None)
}

fn probe_output_with_diagnostics(command: &Path, args: &[&str], timeout: StdDuration, environment: &[(String, String)], diagnostics: Option<&Path>) -> Option<(bool, String)> {
    let mut process = crate::hidden_process::command(command);
    process.args(args);
    probe_command_output(process, timeout, environment, diagnostics)
}

fn probe_command_output(mut command: Command, timeout: StdDuration, environment: &[(String, String)], diagnostics: Option<&Path>) -> Option<(bool, String)> {
    // A temporary file avoids pipe backpressure and orphaned reader threads
    // if a misbehaving probe leaves stdout open. Drop removes the file.
    const MAX_PROBE_BYTES: u64 = 64 * 1024;
    let mut output = tempfile::tempfile().ok()?;
    let mut errors = tempfile::tempfile().ok()?;
    let mut child = command
        .envs(environment.iter().cloned())
        .stdin(Stdio::null())
        .stdout(Stdio::from(output.try_clone().ok()?))
        .stderr(if diagnostics.is_some() { Stdio::from(errors.try_clone().ok()?) } else { Stdio::null() })
        .spawn()
        .ok()?;
    let completed = child.wait_timeout(timeout).ok().flatten();
    let successful = completed.as_ref().is_some_and(|status| status.success());
    if completed.is_none() { terminate_child(&mut child); }
    if !successful {
        if let Some(path) = diagnostics {
            errors.rewind().ok()?;
            let mut contents = Vec::new(); errors.take(MAX_PROBE_BYTES).read_to_end(&mut contents).ok()?;
            if let Some(parent) = path.parent() {
                fs::create_dir_all(parent).ok()?;
                let mut file = tempfile::NamedTempFile::new_in(parent).ok()?;
                #[cfg(unix)] { use std::os::unix::fs::PermissionsExt; file.as_file().set_permissions(fs::Permissions::from_mode(0o600)).ok()?; }
                file.write_all(&contents).ok()?;
                file.persist(path).ok()?;
            }
        }
    }
    if completed.is_none() { return None; }
    if output.metadata().ok()?.len() > MAX_PROBE_BYTES {
        return None;
    }
    output.rewind().ok()?;
    let mut bytes = Vec::new();
    output.take(MAX_PROBE_BYTES + 1).read_to_end(&mut bytes).ok()?;
    if bytes.len() as u64 > MAX_PROBE_BYTES {
        return None;
    }
    Some((successful, String::from_utf8_lossy(&bytes).into_owned()))
}

fn parse_version(output: &str) -> Option<String> {
    output
        .split(|character: char| !character.is_ascii_digit() && character != '.')
        .find(|part| {
            let pieces = part.split('.').collect::<Vec<_>>();
            pieces.len() == 3
                && pieces
                    .iter()
                    .all(|piece| !piece.is_empty() && piece.chars().all(|c| c.is_ascii_digit()))
        })
        .map(str::to_string)
}

fn executable_name(name: &str) -> String {
    if cfg!(target_os = "windows") {
        format!("{name}.exe")
    } else {
        name.to_string()
    }
}

fn sidecar_file_name(base: &str, target: &str) -> String {
    if cfg!(target_os = "windows") {
        format!("{base}-{target}.exe")
    } else {
        format!("{base}-{target}")
    }
}

fn target_triple() -> &'static str {
    if cfg!(all(target_arch = "aarch64", target_os = "macos")) {
        "aarch64-apple-darwin"
    } else if cfg!(all(target_arch = "x86_64", target_os = "macos")) {
        "x86_64-apple-darwin"
    } else if cfg!(all(target_arch = "x86_64", target_os = "windows")) {
        "x86_64-pc-windows-msvc"
    } else if cfg!(all(target_arch = "x86_64", target_os = "linux")) {
        "x86_64-unknown-linux-gnu"
    } else {
        "unsupported-target"
    }
}

fn path_delimiter() -> &'static str {
    if cfg!(target_os = "windows") {
        ";"
    } else {
        ":"
    }
}

#[derive(Clone, Debug, Default)]
struct E2eHermesState {
    installed: bool,
    memory_seeded: bool,
    memories: HashMap<String, String>,
    profiles: HashMap<String, Value>,
    jobs: HashMap<String, Value>,
    job_profiles: HashMap<String, String>,
    next_job_id: u64,
    job_idempotency: HashMap<String, String>,
}

static E2E_HERMES_STATE: OnceLock<Mutex<E2eHermesState>> = OnceLock::new();

/// Deterministic Hermes stubs. A native E2E host bound to a real Hermes root
/// keeps the harness's credential, conversation and transport isolation.
fn e2e_enabled() -> bool {
    env::var("VITE_ASSISTANT_E2E").ok().as_deref() == Some("1") && e2e_real_hermes_root().is_none()
}

/// Opt-in native E2E host that runs the real Hermes, already provisioned with
/// a selected model under `ASSISTANT_E2E_HARNESS_DIR/hermes/home`. Anything
/// else keeps the stubs, so this never falls back to the owner's app data.
pub(crate) fn e2e_real_hermes_root() -> Option<PathBuf> {
    real_hermes_e2e_root(
        env::var("VITE_ASSISTANT_E2E").ok().as_deref(),
        env::var("ASSISTANT_E2E_REAL_HERMES").ok().as_deref(),
        env::var_os("ASSISTANT_E2E_HARNESS_DIR").map(PathBuf::from),
    )
}

fn real_hermes_e2e_root(e2e: Option<&str>, real: Option<&str>, root: Option<PathBuf>) -> Option<PathBuf> {
    if e2e != Some("1") || real != Some("1") {
        return None;
    }
    root.filter(|root| root.is_absolute() && root.join("hermes").join("home").is_dir())
}

fn e2e_hermes_state() -> &'static Mutex<E2eHermesState> {
    E2E_HERMES_STATE.get_or_init(|| Mutex::new(E2eHermesState::default()))
}

fn deterministic_e2e_management_request(
    method: &str,
    path: &str,
    profile: Option<&str>,
    body: Option<Value>,
    idempotency_key: Option<&str>,
) -> Result<Value, String> {
    let mut state = e2e_hermes_state()
        .lock()
        .map_err(|_| "Assistant E2E Hermes management state is unavailable.".to_string())?;
    if state.profiles.is_empty() {
        state.profiles.insert(
            "default".into(),
            json!({
                "name": "default", "description": "Personal", "is_default": true,
                "gateway_running": true, "model": "qwen3.5:0.8b"
            }),
        );
        if env::var("VITE_ASSISTANT_E2E_HARNESS").ok().as_deref() == Some("1")
            && env::var("ASSISTANT_E2E_HERMES_AUTOMATION_PROFILE")
                .ok()
                .as_deref()
                != Some("0")
        {
            state.profiles.insert(
                "automation".into(),
                json!({
                    "name": "automation", "description": "Automation", "is_default": false,
                    "gateway_running": true, "model": "qwen3.5:0.8b"
                }),
            );
        }
    }
    if method == "GET" && path == "/api/profiles" {
        return Ok(json!({ "profiles": state.profiles.values().cloned().collect::<Vec<_>>() }));
    }
    if method == "POST" && path == "/api/profiles" {
        let body = body.unwrap_or_default();
        let name = body
            .get("name")
            .and_then(Value::as_str)
            .ok_or_else(|| "Profile name is required.".to_string())?;
        state.profiles.entry(name.to_string()).or_insert_with(|| json!({
            "name": name, "description": body.get("description").and_then(Value::as_str).unwrap_or(name),
            "is_default": false, "gateway_running": false, "model": "qwen3.5:0.8b"
        }));
        return Ok(json!({ "ok": true }));
    }
    if path == "/api/gateway/start" || path == "/api/gateway/stop" {
        let profile = profile.unwrap_or("default");
        let value = state
            .profiles
            .get_mut(profile)
            .ok_or_else(|| "Profile was not found.".to_string())?;
        value["gateway_running"] = json!(path.ends_with("start"));
        return Ok(json!({ "ok": true }));
    }
    if method == "GET" && path == "/api/config" {
        return Ok(json!({ "profile": profile.unwrap_or("default") }));
    }
    if method == "PUT" && path == "/api/config" {
        return Ok(json!({ "ok": true }));
    }
    if method == "GET" && path == "/api/tools/computer-use/status" {
        return Ok(json!({ "configured": true, "running": false, "permissions": "granted" }));
    }
    if method == "POST" && path == "/api/tools/computer-use/permissions/grant" {
        return Ok(json!({ "ok": true }));
    }
    let segments = path.trim_start_matches('/').split('/').collect::<Vec<_>>();
    if let ["api", "profiles", profile_id, "model"] = segments.as_slice() {
        let body = body.unwrap_or_default();
        let model = body
            .get("model")
            .and_then(Value::as_str)
            .ok_or_else(|| "Model is required.".to_string())?;
        let value = state
            .profiles
            .get_mut(*profile_id)
            .ok_or_else(|| "Profile was not found.".to_string())?;
        value["model"] = json!(model);
        return Ok(json!({ "ok": true, "provider": body.get("provider"), "model": model }));
    }
    if path == "/api/cron/jobs" && method == "GET" {
        let requested_profile = profile.unwrap_or("default");
        return Ok(Value::Array(
            state
                .jobs
                .iter()
                .filter(|(job_id, _)| {
                    state.job_profiles.get(*job_id).map(String::as_str) == Some(requested_profile)
                })
                .map(|(_, job)| job.clone())
                .collect(),
        ));
    }
    if path == "/api/cron/jobs" && method == "POST" {
        if let Some(job_id) = idempotency_key.and_then(|key| state.job_idempotency.get(key)) {
            return state
                .jobs
                .get(job_id)
                .cloned()
                .ok_or_else(|| "Idempotent Hermes job was not found.".to_string());
        }
        state.next_job_id += 1;
        let body = body.unwrap_or_default();
        let job_prefix = env::var("ASSISTANT_E2E_HERMES_JOB_PREFIX")
            .ok()
            .filter(|value| !value.trim().is_empty())
            .unwrap_or_else(|| "e2e".to_string());
        let id = format!("{job_prefix}-job-{}", state.next_job_id);
        let now = "2026-08-09T12:00:00Z";
        let enabled = body.get("enabled").and_then(Value::as_bool).unwrap_or(true);
        let job = json!({
            "id": id, "name": body.get("name"), "prompt": body.get("prompt"),
            "schedule": body.get("schedule"), "enabled": enabled,
            "created_at": now, "updated_at": now
        });
        state.jobs.insert(id.clone(), job.clone());
        state
            .job_profiles
            .insert(id.clone(), profile.unwrap_or("default").to_string());
        if let Some(key) = idempotency_key {
            state.job_idempotency.insert(key.to_string(), id.clone());
        }
        return Ok(job);
    }
    if let ["api", "cron", "jobs", job_id] = segments.as_slice() {
        let requested_profile = profile.unwrap_or("default");
        if state.job_profiles.get(*job_id).map(String::as_str) != Some(requested_profile) {
            return Err("Job was not found.".to_string());
        }
        if method == "GET" {
            return state
                .jobs
                .get(*job_id)
                .cloned()
                .ok_or_else(|| "Job was not found.".to_string());
        }
        if method == "DELETE" {
            state
                .jobs
                .remove(*job_id)
                .ok_or_else(|| "Job was not found.".to_string())?;
            state.job_profiles.remove(*job_id);
            return Ok(Value::Null);
        }
        if method == "PUT" {
            let updates = body
                .as_ref()
                .and_then(|value| value.get("updates"))
                .and_then(Value::as_object)
                .ok_or_else(|| "Job updates are required.".to_string())?;
            let job = state
                .jobs
                .get_mut(*job_id)
                .ok_or_else(|| "Job was not found.".to_string())?;
            for (key, value) in updates {
                job[key] = value.clone();
            }
            job["updated_at"] = json!("2026-08-09T12:01:00Z");
            return Ok(job.clone());
        }
    }
    if let ["api", "cron", "jobs", job_id, action] = segments.as_slice() {
        let requested_profile = profile.unwrap_or("default");
        if state.job_profiles.get(*job_id).map(String::as_str) != Some(requested_profile) {
            return Err("Job was not found.".to_string());
        }
        let job = state
            .jobs
            .get_mut(*job_id)
            .ok_or_else(|| "Job was not found.".to_string())?;
        match *action {
            "pause" => job["enabled"] = json!(false),
            "resume" => job["enabled"] = json!(true),
            "trigger" => job["last_run_at"] = json!("2026-08-09T12:02:00Z"),
            _ => return Err("Unsupported E2E job action.".to_string()),
        }
        job["updated_at"] = json!("2026-08-09T12:02:00Z");
        return Ok(job.clone());
    }
    Err("Unsupported E2E Hermes management request.".to_string())
}

fn e2e_status(app: &tauri::AppHandle) -> HermesStatus {
    let installed = e2e_hermes_state()
        .lock()
        .map(|state| state.installed)
        .unwrap_or(false);
    let home = hermes_paths(app).hermes_home.display().to_string();
    HermesStatus {
        installed,
        version: installed.then(|| HERMES_NATIVE_QUALIFIED_VERSION.to_string()),
        python: HERMES_PYTHON_VERSION.to_string(),
        status: if installed { "ready" } else { "missing" }.to_string(),
        missing_setup: if installed {
            Vec::new()
        } else {
            vec![HERMES_AGENT_SPEC.to_string()]
        },
        home,
        message: if installed {
            "Hermes ACP runtime is ready.".to_string()
        } else {
            "Hermes ACP runtime is not installed.".to_string()
        },
    }
}

fn deterministic_e2e_memory_control(request: Value) -> Result<Value, String> {
    let kind = request
        .get("kind")
        .and_then(Value::as_str)
        .ok_or_else(|| "Assistant memory request is invalid.".to_string())?;
    let mut state = e2e_hermes_state()
        .lock()
        .map_err(|_| "Assistant memory state is unavailable.".to_string())?;
    if !state.memory_seeded {
        state.memories.insert(
            "e2e-memory-1".to_string(),
            "The user's preferred deterministic test color is indigo.".to_string(),
        );
        state.memory_seeded = true;
    }
    match kind {
        "correct" => {
            let memory_id = request
                .get("memoryId")
                .and_then(Value::as_str)
                .ok_or_else(|| "Memory id is required.".to_string())?;
            let correction = request
                .get("correction")
                .and_then(Value::as_str)
                .filter(|value| !value.trim().is_empty())
                .ok_or_else(|| "Memory correction is required.".to_string())?;
            let memory = state
                .memories
                .get_mut(memory_id)
                .ok_or_else(|| "Memory was not found.".to_string())?;
            *memory = correction.to_string();
        }
        "forget" => {
            let memory_id = request
                .get("memoryId")
                .and_then(Value::as_str)
                .ok_or_else(|| "Memory id is required.".to_string())?;
            if state.memories.remove(memory_id).is_none() {
                return Err("Memory was not found.".to_string());
            }
        }
        "pin" | "export" | "restore" => {
            return Err("This memory provider does not support this operation.".to_string());
        }
        "status" | "flush" | "list" | "search" | "inspect" => {}
        _ => return Err("Unsupported memory operation.".to_string()),
    }
    let query = request
        .get("query")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_lowercase();
    let inspect_id = request.get("memoryId").and_then(Value::as_str);
    let records = if matches!(kind, "list" | "search" | "inspect") {
        state
            .memories
            .iter()
            .filter(|(memory_id, content)| {
                inspect_id.is_none_or(|expected| expected == memory_id.as_str())
                    && (query.is_empty() || content.to_lowercase().contains(&query))
            })
            .map(|(memory_id, content)| {
                json!({
                    "memoryId": memory_id,
                    "title": content,
                    "summary": content,
                    "pinned": false,
                    "superseded": false,
                    "confidence": 0.75,
                    "validFrom": "2026-01-01T00:00:00Z",
                    "validThrough": null,
                    "provenance": {
                        "sourceMessageIds": [],
                        "sourceFromCursor": null,
                        "sourceThroughCursor": null,
                        "trustClass": "assistant_inference",
                        "observedAt": "2026-01-01T00:00:00Z"
                    }
                })
            })
            .collect::<Vec<_>>()
    } else {
        Vec::new()
    };
    Ok(json!({
        "status": {
            "providerId": "hermes.holographic",
            "displayName": "Local memory",
            "version": HERMES_NATIVE_QUALIFIED_VERSION,
            "namespace": "assistant",
            "health": "ready",
            "capabilities": {
                "search": true,
                "inspect": true,
                "correct": true,
                "forget": true,
                "pin": false,
                "flush": true,
                "export": false,
                "restore": false
            },
            "lastSuccessfulSyncAt": "2026-01-01T00:00:00Z",
            "message": null,
            "updatedAt": "2026-01-01T00:00:00Z"
        },
        "records": records,
        "artifactId": null
    }))
}

fn deterministic_e2e_reply_from_env(prompt: &str) -> Option<String> {
    deterministic_e2e_reply(
        prompt,
        e2e_enabled(),
        env::var("ASSISTANT_E2E_HERMES_REPLY").ok().as_deref(),
    )
}

fn deterministic_e2e_reply(
    prompt: &str,
    e2e_enabled: bool,
    configured_reply: Option<&str>,
) -> Option<String> {
    if !e2e_enabled {
        return None;
    }
    if let Some(reply) = configured_reply
        .map(str::trim)
        .filter(|reply| !reply.is_empty())
    {
        return Some(reply.to_string());
    }
    Some(format!("E2E Hermes received: {}", prompt.trim()))
}

#[cfg(test)]
mod tests {
    #[test]
    fn the_stored_reply_is_hermes_final_when_the_stream_differs_from_it() {
        // The recorded turn behind a doubled Avatar reply: Hermes streamed a first attempt (A) that
        // it stored as `incomplete`, nudged the model, streamed the retried answer (B), and settled
        // on B. Its ACP client then re-sent B after A + B, so the live stream reads A, B, B.
        let first = "I don't have direct access to inspect your filesystem or configuration files.";
        let final_reply = "I can try `search_files` if you give me a hint about where the profiles live.";
        let streamed = format!("{first}\n\n{final_reply}\n\n{final_reply}");
        let transcript = serde_json::json!({ "messages": [
            { "role": "user", "content": "What tools do you have to check config?", "timestamp": 1000.0 },
            { "role": "assistant", "content": first, "timestamp": 1001.0 },
            { "role": "user", "content": "[System: Continue now. Execute the required tool calls and only send your final answer after completing the task.]", "timestamp": 1001.5 },
            { "role": "assistant", "content": "", "timestamp": 1002.0 },
            { "role": "tool", "content": "{\"error\": \"Tool 'terminal' is not available\"}", "timestamp": 1002.1 },
            { "role": "assistant", "content": format!("{final_reply} "), "timestamp": 1003.0 },
        ] });
        let stored = super::stored_final_reply(&transcript, 999.0);
        assert_eq!(stored.as_deref(), Some(final_reply));
        assert_ne!(stored.as_deref(), Some(streamed.as_str()));
        // A final that predates this prompt belongs to an earlier turn, and an unreadable page keeps the stream.
        assert_eq!(super::stored_final_reply(&transcript, 1010.0), None);
        assert_eq!(super::stored_final_reply(&serde_json::json!({ "messages": [] }), 0.0), None);
        assert_eq!(super::stored_final_reply(&serde_json::json!({ "error": "unavailable" }), 0.0), None);
        // A turn that ended on the user's own row has no final to read.
        let unanswered = serde_json::json!({ "messages": [
            { "role": "assistant", "content": "Earlier answer.", "timestamp": 1000.0 },
            { "role": "user", "content": "Next question", "timestamp": 1010.0 },
        ] });
        assert_eq!(super::stored_final_reply(&unanswered, 0.0), None);
    }

    #[test]
    fn listing_profiles_waits_for_a_brief_setup_owner_instead_of_failing() {
        // The app lists profiles right after launch, while Hermes' start still
        // holds the configuration owner, to create Research and Coder. Refused,
        // they are never created.
        assert!(super::management_waits_for_setup("GET", "/api/profiles", None));
        assert!(super::management_waits_for_setup("POST", "/api/plugins/assistant-native-conversation/voice", None));
        let models = "/api/plugins/assistant-native-conversation/models";
        assert!(super::management_waits_for_setup("POST", models, Some(&serde_json::json!({ "operation": "profiles_list" }))));
        // Profile writes queue behind the owner; other changes still fail fast.
        for operation in ["profile_create", "profile_save", "profile_delete", "profile_preferences", "profile_model_configure", "approvals_read", "approvals_save"] {
            assert!(super::management_waits_for_setup("POST", models, Some(&serde_json::json!({ "operation": operation }))), "{operation}");
        }
        assert!(!super::management_waits_for_setup("POST", models, Some(&serde_json::json!({ "operation": "connect" }))));
        assert!(!super::management_waits_for_setup("POST", "/api/profiles", None));
    }

    #[test]
    fn chat_route_preparation_uses_waiting_management_admission() {
        let models = "/api/plugins/assistant-native-conversation/models";
        for body in [
            serde_json::json!({ "operation": "profile_preferences", "apply": false }),
            serde_json::json!({ "operation": "profile_preferences", "apply": true }),
            serde_json::json!({ "operation": "profile_model_status" }),
            serde_json::json!({ "operation": "profile_model_configure" }),
        ] {
            assert!(super::management_waits_for_setup("POST", models, Some(&body)), "{body}");
        }
    }

    #[test]
    fn profile_readiness_error_names_the_failed_check() {
        let line = |kind: &str, stage: &str| format!("AVATAR_PROFILE_ERROR {{\"kind\":\"{kind}\",\"stage\":\"{stage}\"}}");
        assert!(super::profile_readiness_error(&line("model_not_found", "assistant-turn")).contains("does not recognize the selected model"));
        assert!(super::profile_readiness_error(&line("small_context", "assistant-turn")).contains("64K"));
        assert!(super::profile_readiness_error(&line("unknown", "runtime-resolution")).contains("resolving the provider"));
        assert!(super::profile_readiness_error("").contains("timed out"));
        assert!(super::profile_readiness_error("opaque").contains("did not pass readiness"));
    }

    // Resets must not erase another fixture's memory between separate calls.
    static E2E_FIXTURE_OWNER: std::sync::Mutex<()> = std::sync::Mutex::new(());

    #[test]
    fn hermes_version_probe_is_reused_only_while_the_executable_is_unchanged() {
        use super::*;
        let directory = tempfile::tempdir().unwrap();
        let executable = directory.path().join(executable_name("hermes"));
        fs::write(&executable, b"release one").unwrap();
        let probes = std::cell::Cell::new(0);
        let probe = |version: &str| { probes.set(probes.get() + 1); Some(version.to_string()) };
        assert_eq!(cached_hermes_version(&executable, || probe("0.21.6")).as_deref(), Some("0.21.6"));
        assert_eq!(cached_hermes_version(&executable, || probe("unused")).as_deref(), Some("0.21.6"));
        assert_eq!(probes.get(), 1, "an unchanged executable reuses its verified probe");

        // A replaced executable is probed again, even with an unchanged length.
        fs::write(&executable, b"release two").unwrap();
        let replaced = fs::File::options().write(true).open(&executable).unwrap();
        replaced.set_modified(SystemTime::now() + StdDuration::from_secs(5)).unwrap();
        drop(replaced);
        assert_eq!(cached_hermes_version(&executable, || probe("0.21.7")).as_deref(), Some("0.21.7"));
        assert_eq!(probes.get(), 2);

        // Failed probes are never cached, and a missing file never reuses a result.
        fs::write(&executable, b"broken").unwrap();
        assert_eq!(cached_hermes_version(&executable, || { probes.set(probes.get() + 1); None }), None);
        assert_eq!(cached_hermes_version(&executable, || probe("0.21.8")).as_deref(), Some("0.21.8"));
        assert_eq!(probes.get(), 4);
        fs::remove_file(&executable).unwrap();
        assert_eq!(cached_hermes_version(&executable, || probe("stale")), None);
        assert_eq!(probes.get(), 4);
    }

    #[test]
    fn composer_model_override_accepts_only_exact_nonsecret_references() {
        use super::*;
        let valid = json!({"version": 1, "provider": "ollama", "model": "qwen3.8:27b", "connectionId": "ollama"});
        assert_eq!(validate_model_override(&valid).unwrap(), valid);
        let cloud = json!({"version": 1, "provider": "assistant-cloudflare", "model": "@cf/meta/llama-3.1-8b-instruct", "connectionId": "cloudflare"});
        assert!(validate_model_override(&cloud).is_ok());
        for invalid in [
            json!("ollama:qwen3.8:27b"),
            json!({"version": 2, "provider": "ollama", "model": "qwen", "connectionId": "ollama"}),
            json!({"version": 1, "provider": "ollama", "model": "qwen 3", "connectionId": "ollama"}),
            json!({"version": 1, "provider": "ollama", "model": "", "connectionId": "ollama"}),
            json!({"version": 1, "provider": "ollama/../x", "model": "qwen", "connectionId": "ollama"}),
            json!({"version": 1, "provider": "ollama", "model": "qwen", "connectionId": "ollama", "apiKey": "secret"}),
            json!({"version": 1, "provider": "ollama", "model": "x".repeat(161), "connectionId": "ollama"}),
        ] {
            assert!(validate_model_override(&invalid).is_err(), "{invalid}");
        }
    }

    #[test]
    fn acp_adapter_sources_stay_under_windows_createprocess_limits() {
        use super::*;
        let source = hermes_acp_entry_source();
        assert!(
            HERMES_COMPANION_SOURCE.len() > 32_000,
            "Companion source must stay large enough to regress the Windows env path"
        );
        let directory = tempfile::tempdir().unwrap();
        let loader = python_inline_source(directory.path(), &source).unwrap();
        // Windows CreateProcess command-line limit is 32767; keep a wide margin.
        assert!(loader.len() < 8_000, "loader length {}", loader.len());
        if source.len() > PYTHON_INLINE_SOURCE_LIMIT {
            assert!(!loader.contains(&source[..64]));
        }
        let companion = python_source_file(directory.path(), HERMES_COMPANION_SOURCE).unwrap();
        assert!(companion.display().to_string().len() < 512);
        assert_eq!(fs::read_to_string(&companion).unwrap(), HERMES_COMPANION_SOURCE);
    }

    #[test]
    fn large_python_sources_keep_the_command_line_within_windows_limits() {
        use super::*;
        let directory = tempfile::tempdir().unwrap();
        assert_eq!(python_inline_source(directory.path(), "print(1)").unwrap(), "print(1)");
        let source = format!("import sys\n# {}\nprint(sys.argv[1:], __name__, 'Ü')", "x".repeat(PYTHON_INLINE_SOURCE_LIMIT));
        let loader = python_inline_source(directory.path(), &source).unwrap();
        assert!(loader.len() < 1024, "{loader}");
        assert_eq!(python_inline_source(directory.path(), &source).unwrap(), loader);
        let python = if cfg!(windows) { "python" } else { "python3" };
        let Ok(output) = std::process::Command::new(python).args(["-I", "-X", "utf8", "-c", &loader, "a b"]).output() else { return };
        assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
        assert_eq!(String::from_utf8_lossy(&output.stdout).trim(), "['a b'] __main__ Ü");
    }
    #[cfg(target_os="macos")]
    #[test]
    #[ignore = "Requires qualified Hermes Python and caller-capable Fabric via ASSISTANT_PRESENTATION_TEST_PYTHON / ASSISTANT_PRESENTATION_TEST_FABRIC"]
    fn registered_native_provider_uses_fabric_credentials_metadata_and_idempotency() {
        use super::*;
        let python=PathBuf::from(env::var_os("ASSISTANT_PRESENTATION_TEST_PYTHON").expect("Installed Hermes Python"));
        let fabric=PathBuf::from(env::var_os("ASSISTANT_PRESENTATION_TEST_FABRIC").expect("Qualified Fabric binary"));
        assert!(python.is_absolute() && fabric.is_absolute());
        let directory=tempfile::tempdir().unwrap();let root=directory.path();
        let paths=HermesPaths {uv_path:root.join("uv"),rg_path:root.join("rg"),fabric_path:fabric,
            fabric_secret_dir:root.join("secrets"),fabric_database:root.join("fabric.sqlite"),
            app_bin_dir:root.join("bin"),python_install_dir:root.join("python"),tool_dir:root.join("tools"),
            tool_bin_dir:python.parent().unwrap().to_path_buf(),cache_dir:root.join("cache"),hermes_home:root.join("home"),
            hermes_path:root.join("hermes"),hermes_acp_path:root.join("hermes-acp"),bundled_rg_candidates:Vec::new()};
        let calls=Arc::new(Mutex::new(Vec::new()));let observed=calls.clone();
        let endpoint=prepare_presentation_provider(&paths,Arc::new(move |caller,tool,args|{
            observed.lock().unwrap().push((caller,tool,args));
            Box::pin(async {Ok(json!({"status":"accepted","ownerEpoch":"native-fabric-epoch"}))})
        })).unwrap();
        let mut child=crate::hidden_process::command(&python).args(["-I",concat!(env!("CARGO_MANIFEST_DIR"),"/../tests/avatar-presentation-fabric.py")])
            .env_remove("PYTHONHOME").env_remove("PYTHONPATH")
            .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().unwrap();
        child.stdin.take().unwrap().write_all(serde_json::to_vec(&json!({"fabric":paths.fabric_path,
            "provider":endpoint.config_path(),"secrets":paths.fabric_secret_dir,"database":paths.fabric_database})).unwrap().as_slice()).unwrap();
        match child.wait_timeout(StdDuration::from_secs(30)).unwrap() {
            Some(status)=>{let output=child.wait_with_output().unwrap();
                assert!(status.success(),"Fabric provider transport failed: {}",String::from_utf8_lossy(&output.stderr));
                let result:Value=serde_json::from_slice(&output.stdout).unwrap();assert_eq!(result["status"],"passed");},
            None=>{terminate_child(&mut child);panic!("Fabric provider transport timed out");}
        }
        let calls=calls.lock().unwrap();assert_eq!(calls.len(),1,"Fabric must retain the result and native admission must exclude the companion");
        assert_eq!(calls[0].0.device_id,"desktop-1");assert_eq!(calls[0].0.profile_id,"default");
        assert_eq!(calls[0].0.session_id,"actual-session");assert_eq!(calls[0].0.run_id,"real-run");
        assert_eq!(calls[0].1,"avatar.inspect_placement");assert_eq!(calls[0].2,json!({}));
    }
    #[test]
    fn restored_session_model_must_follow_the_host_selection() {
        assert!(!super::session_model_matches(Some("custom:ollama:qwen3.5:4b"), "qwen3.5:0.8b"));
        assert!(super::session_model_matches(Some("custom:ollama:qwen3.5:0.8b"), "qwen3.5:0.8b"));
        assert!(super::session_model_matches(Some("qwen3.5:0.8b"), "qwen3.5:0.8b"));
        assert!(!super::session_model_matches(None, "qwen3.5:0.8b"));
    }

    #[test]
    fn existing_runtime_policy_skips_release_preparation_without_claiming_an_update() {
        assert!(disabled_automatic_update(&crate::NativeProductIdentity::default()).is_none());
        let identity = crate::NativeProductIdentity::namespaced("app.openrtc.avatar.qa-20261003", 7357, 7358)
            .unwrap().with_existing_runtime_only().unwrap();
        let outcome = disabled_automatic_update(&identity).unwrap();
        assert!(!outcome.checked && !outcome.updated && !outcome.deferred);
        assert!(outcome.current_version.is_none() && outcome.latest_version.is_none());
    }

    #[test]
    fn qualified_callbacks_keep_original_prompt_ownership_in_the_same_session() {
        let update = serde_json::json!({"params":{"sessionId":"session","update":{
            "_meta":{"assistantPromptRequestId":"old-prompt"}}}});
        assert!(super::acp_message_belongs_to_prompt(&update, "session", "old-prompt", true));
        assert!(!super::acp_message_belongs_to_prompt(&update, "session", "new-prompt", true));
        let untagged = serde_json::json!({"params":{"sessionId":"session"}});
        assert!(!super::acp_message_belongs_to_prompt(&untagged, "session", "new-prompt", true));
        assert!(super::acp_message_belongs_to_prompt(&untagged, "session", "new-prompt", false));
    }

    #[test]
    fn acp_reply_text_excludes_private_thoughts_and_non_message_updates() {
        for kind in ["agent_thought_chunk", "user_message_chunk", "tool_call", "tool_call_update"] {
            let update = serde_json::json!({"sessionUpdate": kind, "content": {"type": "text", "text": "private content"}});
            assert_eq!(super::update_text(&update), None, "{kind} must not enter a reply");
        }
        let message = serde_json::json!({"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "Your name is Morgan."}});
        assert_eq!(super::update_text(&message), Some("Your name is Morgan."));
    }

    #[test]
    fn acp_prompt_metrics_extracts_usage_and_calculates_tokens_per_second() {
        let camel = serde_json::json!({
            "jsonrpc": "2.0",
            "id": 7,
            "result": {
                "stopReason": "end_turn",
                "usage": { "outputTokens": 125, "inputTokens": 400 }
            }
        });
        assert_eq!(
            super::acp_prompt_metrics(&camel, 3_000, Some(2_500)),
            Some(serde_json::json!({
                "outputTokens": 125,
                "inputTokens": 400,
                "durationMs": 3_000,
                "decodeDurationMs": 2_500,
                "tokensPerSecond": 50.0,
            }))
        );

        let snake = serde_json::json!({
            "jsonrpc": "2.0",
            "id": 8,
            "result": {
                "usage": { "completion_tokens": 33, "prompt_tokens": 100 }
            }
        });
        assert_eq!(
            super::acp_prompt_metrics(&snake, 1_500, None),
            Some(serde_json::json!({
                "outputTokens": 33,
                "inputTokens": 100,
                "durationMs": 1_500,
                "tokensPerSecond": 22.0,
            }))
        );

        let no_usage = serde_json::json!({ "jsonrpc": "2.0", "id": 9, "result": { "stopReason": "end_turn" } });
        assert_eq!(
            super::acp_prompt_metrics(&no_usage, 850, Some(400)),
            Some(serde_json::json!({ "durationMs": 850, "decodeDurationMs": 400 }))
        );
        assert_eq!(super::acp_prompt_metrics(&no_usage, 0, None), None);

        assert!(super::update_has_output(&serde_json::json!({
            "sessionUpdate": "agent_thought_chunk",
            "content": { "type": "text", "text": "thinking" }
        })));
        assert!(!super::update_has_output(&serde_json::json!({
            "sessionUpdate": "agent_message_chunk",
            "content": { "type": "text", "text": "" }
        })));
        assert!(!super::update_has_output(&serde_json::json!({
            "sessionUpdate": "tool_call",
            "content": { "type": "text", "text": "ignored" }
        })));
    }

    #[test]
    fn completion_receipts_require_an_attached_session_and_bounded_payload() {
        let sessions = std::sync::Mutex::new(std::collections::HashSet::from(["session".into()]));
        let message = serde_json::json!({"method":"session/update","params":{"sessionId":"session"}});
        let completion = serde_json::json!({"version":1,"sessionId":"session","targetSessionId":"tip",
            "rowId":12,"deliveryId":"delegation:notice","text":"Finished child"});
        let event = super::native_completion_event(&message, &completion, &sessions).unwrap();
        assert_eq!(event.kind, "background_completion");
        assert!(event.request_id.is_empty());
        for (key, value) in [("sessionId", serde_json::json!("foreign")),
            ("rowId", serde_json::json!(0)), ("version", serde_json::json!(2)),
            ("text", serde_json::json!("x".repeat(65537)))] {
            let mut invalid = completion.clone();
            invalid[key] = value;
            assert!(super::native_completion_event(&message, &invalid, &sessions).is_none());
        }
    }

    #[test]
    fn continuous_reader_routes_completion_after_a_prompt_response() {
        // Disposable RPC fixture only: no Hermes runtime, model, account or app.
        let frames = serde_json::json!({"id":1,"result":{}}).to_string() + "\n"
            + &serde_json::json!({"method":"session/update","params":{"sessionId":"session",
                "update":{"_meta":{"assistantCompletion":{"version":1}}}}}).to_string() + "\n"
            + &serde_json::json!({"id":2,"result":{}}).to_string() + "\n";
        let mut child = crate::hidden_process::command(if cfg!(windows) { "python" } else { "python3" })
            .args(["-c", "import sys; sys.stdout.write(sys.argv[1]); sys.stdout.flush()", &frames])
            .stdout(std::process::Stdio::piped()).spawn().unwrap();
        let stdout = child.stdout.take().unwrap();
        let (sender, receiver) = std::sync::mpsc::channel();
        let routed = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let captured = routed.clone();
        let reader = std::thread::spawn(move || super::read_rpc_stream(stdout, sender, move |message| {
            if message.pointer("/params/update/_meta/assistantCompletion").is_some() {
                captured.lock().unwrap().push(message.clone());
                true
            } else { false }
        }));
        assert_eq!(receiver.recv_timeout(std::time::Duration::from_secs(5)).unwrap().unwrap()["id"], 1);
        assert_eq!(receiver.recv_timeout(std::time::Duration::from_secs(5)).unwrap().unwrap()["id"], 2);
        reader.join().unwrap();
        assert!(child.wait().unwrap().success());
        assert_eq!(routed.lock().unwrap().len(), 1);
    }

    #[test]
    fn permission_decisions_are_owned_once_by_the_prompt_and_offered_option() {
        let mut mailbox = super::PermissionMailbox::default();
        let request = serde_json::json!({ "params": { "options": [
            { "optionId": "deny_once" }, { "optionId": "allow_once" }
        ] } });
        let decision = |id: &str| super::HermesPermissionDecision {
            outcome: "selected".into(), option_id: Some(id.into()),
        };
        assert!(mailbox.decide("old-prompt", 0, decision("allow_once")).is_err());
        mailbox.register("new-prompt", 0, &request).unwrap();
        assert!(mailbox.decide("old-prompt", 0, decision("allow_once")).is_err());
        assert!(mailbox.decide("new-prompt", 0, decision("allow_always")).is_err());
        mailbox.decide("new-prompt", 0, decision("deny_once")).unwrap();
        assert!(mailbox.decide("new-prompt", 0, decision("allow_once")).is_err());
        assert_eq!(mailbox.take("new-prompt", 0).unwrap().option_id.as_deref(), Some("deny_once"));
        assert!(mailbox.take("new-prompt", 0).is_none());
        assert!(mailbox.decide("new-prompt", 0, decision("allow_once")).is_err());
        mailbox.register("next-prompt", 0, &request).unwrap();
        assert!(mailbox.decide("new-prompt", 0, decision("allow_once")).is_err());
        mailbox.finish("next-prompt");
        assert!(mailbox.decide("next-prompt", 0, decision("allow_once")).is_err());
        // Product choices are semantic; ACP option IDs belong to the harness.
        for (choice, kind, offered) in [("deny_once", "reject_once", "deny"),
                                       ("allow_once", "allow_once", "approve-this-step")] {
            let request = serde_json::json!({"params":{"options":[
                {"optionId":offered,"kind":kind}
            ]}});
            mailbox.register("native-options", 1, &request).unwrap();
            mailbox.decide("native-options", 1, decision(choice)).unwrap();
            assert_eq!(mailbox.take("native-options", 1).unwrap().option_id.as_deref(), Some(offered));
        }
    }

    #[test]
    fn acp_events_require_the_original_session_identity() {
        let update = serde_json::json!({
            "method": "session/update", "params": { "sessionId": "old-session" }
        });
        assert!(super::acp_message_belongs_to_session(&update, "old-session"));
        assert!(!super::acp_message_belongs_to_session(&update, "foreground-session"));
        for session in [serde_json::Value::Null, serde_json::json!(7), serde_json::json!("")] {
            let permission = serde_json::json!({
                "method": "session/request_permission", "params": { "sessionId": session }
            });
            assert!(!super::acp_message_belongs_to_session(&permission, "foreground-session"));
        }
        assert!(!super::acp_message_belongs_to_session(&serde_json::json!({}), "foreground-session"));
    }

    #[test]
    fn bot_gateway_retirement_state_respects_active_work_and_stops_only_idle_gateways() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().join("hermes-home");
        fs::create_dir_all(&home).unwrap();
        assert_eq!(bot_gateway_retirement_state(&home), BotGatewayState::Absent);

        let state_path = home.join("gateway_state.json");
        fs::write(&state_path, json!({
            "pid": 12345, "kind": "hermes-gateway", "gateway_state": "stopped",
            "active_agents": 0, "active_work": null
        }).to_string()).unwrap();
        assert_eq!(bot_gateway_retirement_state(&home), BotGatewayState::Absent);

        fs::write(&state_path, json!({
            "pid": 12345, "kind": "hermes-gateway", "gateway_state": "running",
            "active_agents": 1, "active_work": null
        }).to_string()).unwrap();
        assert_eq!(bot_gateway_retirement_state(&home), BotGatewayState::Busy);

        fs::write(&state_path, json!({
            "pid": 12345, "kind": "hermes-gateway", "gateway_state": "running",
            "active_agents": 0, "active_work": {"delivery_id": "abc"}
        }).to_string()).unwrap();
        assert_eq!(bot_gateway_retirement_state(&home), BotGatewayState::Busy);

        fs::write(&state_path, json!({
            "pid": 12345, "kind": "hermes-gateway", "gateway_state": "running",
            "active_agents": 0, "active_work": null
        }).to_string()).unwrap();
        assert_eq!(bot_gateway_retirement_state(&home), BotGatewayState::Idle);

        let marker = dir.path().join("stop-called.txt");
        let stub = if cfg!(windows) {
            let p = dir.path().join("hermes-stub.cmd");
            fs::write(&p, format!("@if not \"%1\"==\"--profile\" exit /b 1\r\n@echo %* > \"{}\"\r\n", marker.display())).unwrap();
            p
        } else {
            let p = dir.path().join("hermes-stub.sh");
            fs::write(&p, format!("#!/bin/sh\n[ \"$1\" = --profile ] || exit 1\necho \"$@\" > \"{}\"\n", marker.display())).unwrap();
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                fs::set_permissions(&p, fs::Permissions::from_mode(0o755)).unwrap();
            }
            p
        };
        let paths = HermesPaths {
            uv_path: dir.path().join("uv"),
            rg_path: dir.path().join("rg"),
            fabric_path: dir.path().join("fabric"),
            fabric_secret_dir: dir.path().join("secrets"),
            fabric_database: dir.path().join("fabric.sqlite"),
            app_bin_dir: dir.path().join("bin"),
            python_install_dir: dir.path().join("python"),
            tool_dir: dir.path().join("tools"),
            tool_bin_dir: dir.path().join("tool-bin"),
            cache_dir: dir.path().join("cache"),
            hermes_home: home.clone(),
            hermes_path: stub,
            hermes_acp_path: dir.path().join("hermes-acp"),
            bundled_rg_candidates: vec![],
        };

        // Busy state refuses retirement and never invokes `gateway stop`.
        fs::write(&state_path, json!({
            "pid": 12345, "kind": "hermes-gateway", "gateway_state": "running",
            "active_agents": 1, "active_work": null
        }).to_string()).unwrap();
        assert!(!retire_idle_bot_gateway(&paths));
        assert!(!marker.exists());

        // Idle state invokes Hermes' own `--profile default gateway stop`.
        fs::write(&state_path, json!({
            "pid": 12345, "kind": "hermes-gateway", "gateway_state": "running",
            "active_agents": 0, "active_work": null
        }).to_string()).unwrap();
        assert!(retire_idle_bot_gateway(&paths));
        let args = fs::read_to_string(&marker).unwrap();
        assert!(args.contains("--profile default gateway stop"), "unexpected args: {args}");

        let refusal = if cfg!(windows) { "@exit /b 1\r\n" } else { "#!/bin/sh\nexit 1\n" };
        fs::write(&paths.hermes_path, refusal).unwrap();
        assert!(!retire_idle_bot_gateway(&paths));
    }

    #[test]
    fn hermes_result_media_rpc_reader_bounds_external_messages_and_preserves_framing() {
        let mut input = std::io::Cursor::new(b"{\"id\":1}\n{\"id\":2}\n".to_vec());
        assert_eq!(super::read_rpc_message(&mut input, 32).unwrap(), Some(serde_json::json!({"id":1})));
        assert_eq!(super::read_rpc_message(&mut input, 32).unwrap(), Some(serde_json::json!({"id":2})));
        assert!(super::read_rpc_message(&mut input, 32).unwrap().is_none());
        let mut oversized = std::io::Cursor::new(vec![b' '; 100]);
        assert_eq!(super::read_rpc_message(&mut oversized, 32).unwrap_err(), "Hermes ACP message exceeds the allowed size.");
        assert_eq!(oversized.position(), 33);
    }
    use super::*;
    include!("hermes_live_update_test.rs");
    include!("hermes_setup_live_test.rs");
    include!("hermes_cua_live_test.rs");
    include!("hermes_bot_handoff_live_test.rs");

    #[cfg(target_os = "macos")]
    #[test]
    fn gateway_service_cleanup_never_installs_and_uninstalls_only_owned_managed_services() {
        use std::os::unix::fs::PermissionsExt;
        let _environment = test_env_lock().lock().unwrap();
        for (ownership, plist_kind, should_uninstall) in [
            ("existing", "owned", false),
            ("discovered", "owned", false),
            ("managed", "owned", true),
            ("managed", "other-home", false),
            ("managed", "absent", false),
            ("unreadable", "owned", false),
        ] {
            let directory = tempfile::tempdir().unwrap();
            let root = directory.path();
            let home = root.join("hermes/home");
            let bin = root.join("external/bin");
            let cache = root.join("cache");
            for path in [&home, &bin, &cache] { fs::create_dir_all(path).unwrap(); }
            let plist_path = root.join("ai.hermes.gateway.plist");
            match plist_kind {
                "owned" => fs::write(&plist_path, format!("<plist><dict><key>HERMES_HOME</key><string>{}</string></dict></plist>", home.display())).unwrap(),
                "other-home" => fs::write(&plist_path, "<plist><dict><key>HERMES_HOME</key><string>/Users/other/.hermes</string></dict></plist>").unwrap(),
                "absent" => {}
                _ => unreachable!(),
            }
            let executable = bin.join("hermes");
            fs::write(&executable, format!(r#"#!/bin/sh
set -eu
printf '%s\n' "$*" >> "$HERMES_HOME/commands"
case "$1:$2" in
  gateway:status)
    if [ -f '{plist}' ]; then
      printf '%s\n' 'Launchd plist: {plist}' 'Service definition matches the current Hermes install'
    else
      printf '%s\n' 'Gateway is not running'
    fi ;;
  gateway:uninstall)
    rm -f '{plist}' ;;
  *) exit 3 ;;
esac
"#, plist = plist_path.display())).unwrap();
            fs::set_permissions(&executable, fs::Permissions::from_mode(0o700)).unwrap();
            fs::write(home.join("config.yaml"), b"user configuration").unwrap();
            let selections = root.join("runtime-installations");
            fs::create_dir_all(&selections).unwrap();
            let record = selections.join("hermes.json");
            match ownership {
                "existing" => fs::write(&record, serde_json::to_vec(&json!({"version":1,"selection":{"ownership":"existing","executable":executable}})).unwrap()).unwrap(),
                "managed" => fs::write(&record, br#"{"version":1,"selection":{"ownership":"managed"}}"#).unwrap(),
                "unreadable" => fs::write(&record, b"interrupted selection").unwrap(),
                "discovered" => {},
                _ => unreachable!(),
            }
            let paths = HermesPaths {
                uv_path: root.join("uv"), rg_path: root.join("rg"), fabric_path: root.join("fabric"),
                fabric_secret_dir: root.join("secrets"), fabric_database: root.join("fabric.sqlite"),
                app_bin_dir: root.join("bin"), python_install_dir: root.join("python"),
                tool_dir: root.join("tools"), tool_bin_dir: bin.clone(), cache_dir: cache,
                hermes_home: home.clone(), hermes_path: executable, hermes_acp_path: bin.join("hermes-acp"),
                bundled_rg_candidates: Vec::new(),
            };
            let result = remove_installed_gateway_service(&paths);
            if ownership == "unreadable" {
                assert!(result.unwrap_err().contains("runtime selection"));
                assert!(!home.join("commands").exists(), "unreadable ownership must prevent execution");
            } else {
                result.unwrap();
            }
            assert_eq!(plist_path.exists(), plist_kind != "absent" && !should_uninstall,
                "{ownership}/{plist_kind}: only an Avatar-owned managed gateway service is uninstalled");
            assert_eq!(fs::read(home.join("config.yaml")).unwrap(), b"user configuration");
            let commands = fs::read_to_string(home.join("commands")).unwrap_or_default();
            assert!(!commands.contains("gateway install"), "Avatar must never install a launchd gateway service");
            assert_eq!(commands.lines().filter(|line| *line == "gateway uninstall").count(),
                usize::from(should_uninstall), "{ownership}/{plist_kind}: unexpected gateway uninstall count");
        }
    }

    #[test]
    fn gateway_voice_and_wake_require_the_launch_profile() {
        assert!(validate_gateway_launch_profile(&json!({})).is_ok());
        assert!(validate_gateway_launch_profile(&json!({"profile":"default"})).is_ok());
        assert!(validate_gateway_launch_profile(&json!({"profile":"coder"}))
            .unwrap_err()
            .contains("profile-bound runtime"));
    }

    #[test]
    fn gateway_probe_allows_only_read_only_voice_and_wake_status() {
        assert!(validate_gateway_probe(
            "voice.toggle",
            &json!({"action":"status","profile":"default"})
        )
        .is_ok());
        assert!(validate_gateway_probe(
            "wake.status",
            &json!({"surface":"gui","profile":"default"})
        )
        .is_ok());
        for (method, params) in [
            ("voice.toggle", json!({"action":"on"})),
            ("wake.start", json!({"surface":"gui","persist":true})),
            ("voice.toggle", json!({"action":"status","unexpected":1})),
            ("wake.status", json!({"surface":"tui"})),
            ("wake.status", json!({"surface":"gui","profile":"../other"})),
        ] {
            assert!(validate_gateway_probe(method, &params).is_err());
        }
    }

    #[test]
    fn gateway_control_allows_only_explicit_local_voice_and_wake_actions() {
        for (method, params) in [
            ("voice.toggle", json!({"action":"on","profile":"default"})),
            ("voice.toggle", json!({"action":"off","profile":"default"})),
            (
                "wake.start",
                json!({"surface":"gui","persist":true,"client_capture":false,"profile":"default"}),
            ),
            (
                "wake.start",
                json!({"surface":"gui","persist":false,"client_capture":false,"profile":"default"}),
            ),
            ("wake.stop", json!({"persist":true,"profile":"default"})),
            ("wake.resume", json!({"profile":"default"})),
            (
                "voice.record",
                json!({"action":"start","session_id":uuid::Uuid::new_v4().to_string(),"profile":"default"}),
            ),
        ] {
            assert!(
                validate_gateway_control(method, &params).is_ok(),
                "{method}"
            );
        }
        for (method, params) in [
            ("voice.toggle", json!({"action":"tts"})),
            ("voice.record", json!({"action":"start"})),
            (
                "wake.start",
                json!({"surface":"gui","persist":true,"client_capture":true}),
            ),
            (
                "wake.start",
                json!({"surface":"tui","persist":true,"client_capture":false}),
            ),
            (
                "wake.start",
                json!({"surface":"gui","client_capture":false}),
            ),
            ("wake.stop", json!({"persist":false})),
            ("wake.stop", json!({"persist":true,"profile":"../escape"})),
        ] {
            assert!(
                validate_gateway_control(method, &params).is_err(),
                "{method}"
            );
        }
    }

    #[test]
    fn hermes_acp_sessions_use_a_real_workspace_instead_of_the_app_process_directory() {
        let directory = tempfile::tempdir().unwrap();
        let home = directory.path().join("home");
        let workspace = directory.path().join("project");
        fs::create_dir(&home).unwrap();
        fs::create_dir(&workspace).unwrap();

        assert_eq!(
            resolve_hermes_session_cwd(None, &home).unwrap(),
            fs::canonicalize(&home).unwrap()
        );
        assert_eq!(
            resolve_hermes_session_cwd(Some(&workspace), &home).unwrap(),
            fs::canonicalize(&workspace).unwrap()
        );
        assert_eq!(
            session_params(
                Some("existing-session"),
                &workspace,
                "/opt/fabric",
                &[],
                directory.path(),
            )["cwd"],
            json!(workspace.display().to_string())
        );
        assert!(resolve_hermes_session_cwd(Some(Path::new("relative")), &home).is_err());
        assert!(
            resolve_hermes_session_cwd(Some(&directory.path().join("missing")), &home).is_err()
        );
    }

    fn test_env_lock() -> &'static Mutex<()> {
        static TEST_ENV_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
        TEST_ENV_LOCK.get_or_init(|| Mutex::new(()))
    }

    #[test]
    fn parses_hermes_versions_from_cli_output() {
        assert_eq!(
            parse_version("hermes-agent 0.19.0"),
            Some("0.19.0".to_string())
        );
        assert_eq!(
            parse_version("Hermes Agent v0.19.0\n"),
            Some("0.19.0".to_string())
        );
        assert_eq!(parse_version("not a version"), None);
    }

    #[test]
    fn persisted_setup_doctor_export_is_private_bounded_and_validated() {
        let directory = tempfile::tempdir().unwrap();
        let native = json!({"version":1,"hermesVersion":"0.21.5","status":"advisory","nativeExitCode":0,
            "privateProviderError":"credential-sentinel","checks":[{"index":0,"checkId":"auth_providers","label":"credential-sentinel","status":"completed","issues":0,"manualIssues":0,"warnings":2,"failures":0,"privatePath":"/private/user-home"}]});
        let safe = project_setup_doctor_report(Some(&native), "default");
        write_setup_doctor_reports(directory.path(), &[safe]).unwrap();
        let path = directory.path().join("runtime/setup-doctor-v1.json");
        #[cfg(unix)] { use std::os::unix::fs::PermissionsExt; assert_eq!(fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600); }
        let report = read_setup_doctor_reports(&path).unwrap();
        assert_eq!(report["profiles"][0]["status"], "advisory");
        assert_eq!(report["profiles"][0]["checks"][0]["warnings"], 2);
        assert_eq!(report["profiles"][0]["checks"][0]["checkId"], "auth_providers");
        assert_eq!(report["profiles"][0]["checks"][0]["label"], "Auth providers");
        assert!(!fs::read_to_string(&path).unwrap().contains("credential-sentinel"));
        // A changed local receipt is projected through the same allowlist;
        // arbitrary strings never become downloadable diagnostics.
        let mut changed = native.clone(); changed["profile"] = json!("default");
        changed["checks"][0]["checkId"] = json!("credential-sentinel");
        fs::write(&path, json!({"version":1,"checkedAt":1,"private":"credential-sentinel","profiles":[changed]}).to_string()).unwrap();
        let exported = read_setup_doctor_reports(&path).unwrap().to_string();
        assert!(!exported.contains("credential-sentinel")); assert!(!exported.contains("/private/user-home"));
        let mut false_health = native.clone(); false_health["status"] = json!("healthy");
        assert_eq!(project_setup_doctor_report(Some(&false_health), "default")["status"], "unavailable");
        let mut invalid = native; invalid["checks"][0]["issues"] = json!(-1);
        assert_eq!(project_setup_doctor_report(Some(&invalid), "default")["status"], "unavailable");
        fs::write(&path, vec![b' '; 65 * 1024]).unwrap();
        assert!(read_setup_doctor_reports(&path).is_none());
    }

    #[cfg(unix)]
    #[test]
    fn runtime_probes_are_bounded_and_require_success() {
        let shell = Path::new("/bin/sh");
        let timeout = StdDuration::from_secs(2);
        assert_eq!(probe_stdout(shell, &["-c", "printf 'Hermes Agent 0.21.5'"], timeout).as_deref(), Some("Hermes Agent 0.21.5"));
        assert!(probe_stdout(shell, &["-c", "printf misleading; exit 1"], timeout).is_none());
        let started = Instant::now();
        assert!(probe_stdout(shell, &["-c", "exec sleep 10"], StdDuration::from_millis(50)).is_none());
        assert!(started.elapsed() < StdDuration::from_secs(2));
        assert!(probe_stdout(shell, &["-c", "head -c 65537 /dev/zero"], timeout).is_none());
        assert_eq!(probe_stdout_with_env(shell, &["-c", "printf '%s' \"$ASSISTANT_PROBE_VALUE\""], timeout,
            &[("ASSISTANT_PROBE_VALUE".into(), "isolated-value".into())]).as_deref(), Some("isolated-value"));
    }

    #[test]
    fn accepts_only_stable_hermes_release_tags_and_orders_versions() {
        let release = parse_stable_release(&json!({
            "name": "Hermes Agent v0.21.3 (v2026.9.14)",
            "tag_name": "v2026.9.14",
            "draft": false,
            "prerelease": false,
        }))
        .unwrap();
        assert_eq!(release.version, "0.21.3");
        assert_eq!(release.tag, "v2026.9.14");
        assert_eq!(release.install_id, None);
        assert_eq!(
            format!("{HERMES_RELEASE_SOURCE}/{}", release.tag),
            "https://codeload.github.com/NousResearch/hermes-agent/tar.gz/refs/tags/v2026.9.14"
        );
        assert_eq!(
            compare_semver("0.21.3", HERMES_NATIVE_QUALIFIED_VERSION),
            Some(std::cmp::Ordering::Less)
        );
        assert!(parse_stable_release(&json!({
            "name": "Hermes Agent v0.21.3",
            "tag_name": "v2026.9.14; touch /tmp/unwanted",
            "draft": false,
            "prerelease": false,
        }))
        .is_err());
        assert!(parse_stable_release(&json!({
            "name": "Hermes Agent v0.21.3",
            "tag_name": "v2026.9.14",
            "draft": false,
            "prerelease": true,
        }))
        .is_err());
    }

    #[test]
    #[cfg(unix)]
    fn exited_management_process_is_reaped_and_no_longer_blocks_activation() {
        let root = tempfile::tempdir().unwrap();
        let home = root.path().join("hermes/home");
        fs::create_dir_all(&home).unwrap();
        let mut child = crate::hidden_process::command("/bin/sh").args(["-c", "exit 0"]).spawn().unwrap();
        let pid = child.id();
        child.wait_timeout(StdDuration::from_secs(2)).unwrap().expect("Fixture must exit");
        crate::hermes_management_process::register(&home, pid,
            &root.path().join("hermes/venv/bin/hermes"), 12345).unwrap();
        let mut slot = Some(HermesManagementServer {
            process: crate::hermes_host_process::HostProcess::Child(child), base_url: "http://127.0.0.1:12345".into(), token: "test".into(),
            hermes_home: home.clone(),
            active_calls: Arc::new(AtomicUsize::new(0)), retirement_committed: false,
        });
        assert_eq!(reap_finished_management_server(&mut slot).unwrap(), Some(pid));
        assert!(slot.is_none());
        assert!(!home.join("assistant-management-server.json").exists());
        assert_eq!(reap_finished_management_server(&mut slot).unwrap(), None);
    }

    #[test]
    #[cfg(unix)]
    fn live_management_process_is_preserved_for_voice_and_gateway_work() {
        let root = tempfile::tempdir().unwrap();
        let child = crate::hidden_process::command("/bin/sh").args(["-c", "read fixture"])
            .stdin(Stdio::piped()).spawn().unwrap();
        let pid = child.id();
        let mut slot = Some(HermesManagementServer {
            process: crate::hermes_host_process::HostProcess::Child(child), base_url: "http://127.0.0.1:12345".into(), token: "test".into(),
            hermes_home: root.path().to_path_buf(),
            active_calls: Arc::new(AtomicUsize::new(0)), retirement_committed: false,
        });
        let observed = reap_finished_management_server(&mut slot);
        // Reap our owned fixture even if an assertion fails below.
        slot.as_mut().unwrap().process.stop();
        assert_eq!(observed.unwrap(), None);
        assert_eq!(slot.as_ref().unwrap().process.id(), pid);
    }

    #[test]
    fn management_http_reservations_survive_until_all_requests_settle() {
        let calls = Arc::new(AtomicUsize::new(0));
        let first = ManagementLease::new(&calls);
        let second = ManagementLease::new(&calls);
        assert_eq!(calls.load(Ordering::Acquire), 2);
        drop(first);
        assert_eq!(calls.load(Ordering::Acquire), 1);
        drop(second);
        assert_eq!(calls.load(Ordering::Acquire), 0);
    }

    #[test]
    #[cfg(unix)]
    fn management_child_cannot_be_signalled_without_committed_retirement() {
        let root = tempfile::tempdir().unwrap();
        let child = crate::hidden_process::command("/bin/sh").args(["-c", "read fixture"])
            .stdin(Stdio::piped()).spawn().unwrap();
        let mut server = HermesManagementServer {
            process: crate::hermes_host_process::HostProcess::Child(child), base_url: "http://127.0.0.1:12345".into(), token: "test".into(),
            hermes_home: root.path().to_path_buf(), active_calls: Arc::new(AtomicUsize::new(0)),
            retirement_committed: false,
        };
        let result = stop_committed_management(&mut server);
        let alive = !server.process.has_exited().unwrap();
        server.process.stop();
        assert!(result.unwrap_err().contains("not committed"));
        assert!(alive);
    }

    #[test]
    #[cfg(unix)]
    fn failed_management_record_cleanup_retains_terminal_handle_for_retry() {
        let root = tempfile::tempdir().unwrap();
        let mut child = crate::hidden_process::command("/bin/sh").args(["-c", "exit 0"]).spawn().unwrap();
        let pid = child.id();
        child.wait_timeout(StdDuration::from_secs(2)).unwrap().expect("Fixture must exit");
        let record = root.path().join("assistant-management-server.json");
        fs::write(&record, b"invalid record").unwrap();
        let mut slot = Some(HermesManagementServer {
            process: crate::hermes_host_process::HostProcess::Child(child), base_url: "http://127.0.0.1:12345".into(), token: "test".into(),
            hermes_home: root.path().to_path_buf(),
            active_calls: Arc::new(AtomicUsize::new(0)), retirement_committed: false,
        });
        assert!(reap_finished_management_server(&mut slot).unwrap_err().contains("invalid"));
        assert_eq!(slot.as_ref().unwrap().process.id(), pid);
        assert_eq!(fs::read(&record).unwrap(), b"invalid record");
        fs::remove_file(record).unwrap();
        assert_eq!(reap_finished_management_server(&mut slot).unwrap(), Some(pid));
        assert!(slot.is_none());
    }

    #[test]
    fn idle_retirement_preserves_reserved_calls_and_waits_for_actor_cleanup() {
        let (commands, receiver) = mpsc::channel();
        let (_stopped_sender, stopped_receiver) = mpsc::channel();
        let handle = HarnessHandle {
            commands, cancellations: Arc::new(Mutex::new(HashMap::new())),
            permission_decisions: Arc::new(Mutex::new(PermissionMailbox::default())),
            stopped: Arc::new(Mutex::new(stopped_receiver)), selected_model: None,
            active_calls: Arc::new(AtomicUsize::new(0)),
        };
        let first = HarnessLease::new(handle.clone());
        let queued = HarnessLease::new(handle.clone());
        let mut slot = Some(handle);
        assert!(!retire_idle_harness(&mut slot).unwrap());
        assert!(matches!(receiver.try_recv(), Err(mpsc::TryRecvError::Empty)));
        drop(first);
        assert!(!retire_idle_harness(&mut slot).unwrap());
        drop(queued);
        let (stop_seen, observed) = mpsc::channel();
        let (finish_cleanup, cleanup) = mpsc::channel();
        let actor = thread::spawn(move || {
            let HarnessCommand::RetireRuntime { response } = receiver.recv().unwrap() else { panic!("Expected runtime retirement"); };
            stop_seen.send(()).unwrap();
            cleanup.recv().unwrap();
            response.send(Ok(())).unwrap();
            let HarnessCommand::CreateSession { response, .. } = receiver.recv().unwrap() else { panic!("Actor must remain usable"); };
            response.send(Ok("same-command-actor".into())).unwrap();
        });
        let (retired, completion) = mpsc::channel();
        let updater = thread::spawn(move || {
            let result = retire_idle_harness(&mut slot);
            retired.send((result, slot)).unwrap();
        });
        observed.recv_timeout(StdDuration::from_secs(2)).unwrap();
        // Stop is accepted, but manifest switching must still wait for cleanup.
        assert!(matches!(completion.try_recv(), Err(mpsc::TryRecvError::Empty)));
        finish_cleanup.send(()).unwrap();
        let (result, slot) = completion.recv_timeout(StdDuration::from_secs(2)).unwrap();
        assert!(result.unwrap());
        let next = HarnessLease::new(slot.unwrap());
        let (response, result) = mpsc::sync_channel(1);
        next.commands.send(HarnessCommand::CreateSession { cwd: None, session_id: None, response }).unwrap();
        assert_eq!(result.recv_timeout(StdDuration::from_secs(2)).unwrap().unwrap(), "same-command-actor");
        updater.join().unwrap(); actor.join().unwrap();
    }

    #[test]
    fn disconnected_actor_does_not_prove_safe_release_retirement() {
        let (commands, receiver) = mpsc::channel();
        let (sender, stopped) = mpsc::channel();
        drop(receiver); drop(sender);
        let mut slot = Some(HarnessHandle {
            commands, cancellations: Arc::new(Mutex::new(HashMap::new())),
            permission_decisions: Arc::new(Mutex::new(PermissionMailbox::default())),
            stopped: Arc::new(Mutex::new(stopped)), selected_model: None,
            active_calls: Arc::new(AtomicUsize::new(0)),
        });
        assert!(retire_idle_harness(&mut slot).unwrap_err().contains("activation was deferred"));
        assert!(slot.is_some());
    }

    #[test]
    fn failed_actor_send_releases_prompt_reservation_and_cancellation_entry() {
        let (commands, receiver) = mpsc::channel();
        let (_sender, stopped) = mpsc::channel();
        drop(receiver);
        let handle = HarnessHandle {
            commands, cancellations: Arc::new(Mutex::new(HashMap::new())),
            permission_decisions: Arc::new(Mutex::new(PermissionMailbox::default())),
            stopped: Arc::new(Mutex::new(stopped)), selected_model: None,
            active_calls: Arc::new(AtomicUsize::new(0)),
        };
        let mut lease = HarnessLease::new(handle.clone());
        let cancellation = Arc::new(AtomicBool::new(false));
        handle.cancellations.lock().unwrap().insert("failed-send".into(), cancellation.clone());
        lease.1 = Some("failed-send".into());
        let (response, _result) = mpsc::sync_channel(1);
        assert!(lease.commands.send(HarnessCommand::Prompt {
            session_id: "existing".into(), cwd: None, request_id: "failed-send".into(),
            input: "prompt".into(), conversation_persona: None, conversation_context: None, model_override: None, cancellation, response,
        }).is_err());
        drop(lease);
        assert_eq!(handle.active_calls.load(Ordering::Acquire), 0);
        assert!(handle.cancellations.lock().unwrap().is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn managed_release_check_uses_tag_when_package_version_is_unchanged() {
        let status = HermesStatus {
            installed: true,
            version: Some("0.21.5".into()),
            python: HERMES_PYTHON_VERSION.into(),
            status: "ready".into(),
            missing_setup: Vec::new(),
            home: String::new(),
            message: String::new(),
        };
        let installed = ManagedRelease {
            version: "0.21.5".into(),
            tag: "v2026.9.21".into(),
            install_id: Some(uuid::Uuid::new_v4().to_string()),
        };
        let latest = ManagedRelease {
            version: "0.21.5".into(),
            tag: "v2026.9.24".into(),
            install_id: None,
        };
        assert!(!release_is_current(&status, Some(&installed), &latest));
        assert!(release_is_current(&status, Some(&latest), &installed));
        assert!(release_is_current(&status, Some(&latest), &latest));
        assert!(release_is_current(&status, None, &latest));
        let newer_runtime = HermesStatus {
            version: Some("0.23.5".into()),
            ..status
        };
        assert!(release_is_current(
            &newer_runtime,
            Some(&installed),
            &latest
        ));
    }

    #[cfg(unix)]
    #[test]
    #[cfg(unix)] // Fixture Hermes executables are POSIX shell scripts.
    fn prepared_hermes_update_activates_without_a_network_check() {
        use std::os::unix::fs::PermissionsExt;

        let directory = tempfile::tempdir().unwrap();
        let home = directory.path().join("hermes").join("home");
        fs::create_dir_all(&home).unwrap();
        let release = ManagedRelease {
            version: HERMES_NATIVE_QUALIFIED_VERSION.into(),
            tag: HERMES_NATIVE_QUALIFIED_TAG.into(),
            install_id: Some(uuid::Uuid::new_v4().to_string()),
        };
        let source = managed_release_source(&home, &release).unwrap();
        let bin = source.join("venv").join(bin_directory());
        fs::create_dir_all(&bin).unwrap();
        let hermes = bin.join(executable_name("hermes"));
        fs::write(&hermes, format!("#!/bin/sh\necho 'hermes-agent {HERMES_NATIVE_QUALIFIED_VERSION}'\n")).unwrap();
        fs::set_permissions(&hermes, fs::Permissions::from_mode(0o755)).unwrap();
        fs::write(bin.join(executable_name("hermes-acp")), "ready").unwrap();
        let current_bin = directory.path().join("current");
        fs::create_dir_all(&current_bin).unwrap();
        let current_hermes = current_bin.join(executable_name("hermes"));
        fs::write(&current_hermes, "#!/bin/sh\necho 'hermes-agent 0.21.5'\n").unwrap();
        fs::set_permissions(&current_hermes, fs::Permissions::from_mode(0o755)).unwrap();
        let current_acp = current_bin.join(executable_name("hermes-acp"));
        fs::write(&current_acp, "ready").unwrap();
        let paths = HermesPaths {
            uv_path: directory.path().join("uv"),
            rg_path: directory.path().join("rg"),
            fabric_path: directory.path().join("fabric"),
            fabric_secret_dir: directory.path().join("fabric-secrets"),
            fabric_database: directory.path().join("fabric.sqlite"),
            app_bin_dir: directory.path().join("bin"),
            python_install_dir: directory.path().join("python"),
            tool_dir: directory.path().join("tools"),
            tool_bin_dir: bin.clone(),
            cache_dir: directory.path().join("cache"),
            hermes_home: home,
            hermes_path: current_hermes,
            hermes_acp_path: current_acp,
            bundled_rg_candidates: Vec::new(),
        };
        fs::write(&paths.uv_path, b"bundled uv").unwrap();
        // Legacy records lack a release directory and retain the installed paths.
        let legacy = ManagedRelease { install_id: None, ..release.clone() };
        write_managed_release(&paths, &legacy).unwrap();
        assert_eq!(prepare_runtime_paths(paths.clone()).unwrap().hermes_path, paths.hermes_path);
        // Dependency installation holds its own gate for minutes. Existing
        // executable selection/startup must remain available throughout it.
        let installing = update_slot().lock().unwrap();
        let startup_paths = paths.clone();
        let (selected, result) = mpsc::channel();
        let startup = thread::spawn(move || {
            selected.send(prepare_runtime_paths(startup_paths)).unwrap();
        });
        assert_eq!(result.recv_timeout(StdDuration::from_secs(2)).unwrap().unwrap().hermes_path, paths.hermes_path);
        drop(installing);
        startup.join().unwrap();
        write_release_record(&paths, HERMES_PENDING_RELEASE_RECORD, &release).unwrap();
        assert_eq!(read_pending_release(&paths).unwrap().version, HERMES_NATIVE_QUALIFIED_VERSION);
        let pinned = crate::NativeProductIdentity::namespaced("app.openrtc.avatar.qa-20261003", 7357, 7358)
            .unwrap().with_existing_runtime_only().unwrap();
        let pending_bytes = fs::read(paths.hermes_home.join(HERMES_PENDING_RELEASE_RECORD)).unwrap();
        let managed_bytes = fs::read(paths.hermes_home.join(HERMES_RELEASE_RECORD)).unwrap();
        assert!(activate_pending_release_for_identity(&paths, &pinned).unwrap().is_none());
        assert_eq!(fs::read(paths.hermes_home.join(HERMES_PENDING_RELEASE_RECORD)).unwrap(), pending_bytes);
        assert_eq!(fs::read(paths.hermes_home.join(HERMES_RELEASE_RECORD)).unwrap(), managed_bytes);
        let prepared = prepare_runtime_paths(paths.clone()).unwrap();
        assert_eq!(prepared.hermes_path, hermes);
        assert_eq!(prepared.hermes_acp_path, bin.join(executable_name("hermes-acp")));
        assert_eq!(prepared.tool_bin_dir, bin);
        assert_eq!(hermes_python_path(&prepared), paths.tool_dir.join("hermes-agent/bin/python"));
        fs::write(bin.join("python"), "managed interpreter").unwrap();
        assert_eq!(hermes_python_path(&prepared), bin.join("python"));
        assert_eq!(status_from_paths(&prepared).version.as_deref(), Some(HERMES_NATIVE_QUALIFIED_VERSION));
        fs::remove_file(&paths.uv_path).unwrap();
        let status = status_from_paths(&prepared);
        assert_eq!(status.status, "ready", "an installed release remains usable without an installer");
        assert_eq!(status.missing_setup, [format!("uv {HERMES_UV_VERSION}")]);
        fs::write(&paths.uv_path, b"bundled uv").unwrap();
        assert_eq!(prepare_runtime_paths(paths.clone()).unwrap().hermes_path, hermes);
        assert_eq!(read_managed_release(&paths).unwrap().version, HERMES_NATIVE_QUALIFIED_VERSION);
        assert!(!paths
            .hermes_home
            .join(HERMES_PENDING_RELEASE_RECORD)
            .exists());

        // A crash after writing the active manifest can leave the pending
        // record behind. The next check must discard it, not re-activate it.
        let mut activated_paths = paths.clone();
        activated_paths.hermes_path = hermes;
        activated_paths.hermes_acp_path = bin.join(executable_name("hermes-acp"));
        write_release_record(&paths, HERMES_PENDING_RELEASE_RECORD, &release).unwrap();
        assert!(activate_pending_release(&activated_paths)
            .unwrap()
            .is_none());
        assert!(!paths
            .hermes_home
            .join(HERMES_PENDING_RELEASE_RECORD)
            .exists());

        fs::remove_file(&activated_paths.hermes_acp_path).unwrap();
        write_release_record(&paths, HERMES_PENDING_RELEASE_RECORD, &release).unwrap();
        assert!(read_pending_release(&paths).is_none());
        // A user can select an external runtime while retaining managed releases for rollback.
        let external = directory.path().join("external/bin/hermes");
        fs::create_dir_all(external.parent().unwrap()).unwrap();
        fs::copy(&paths.hermes_path, &external).unwrap();
        let selections = directory.path().join("runtime-installations");
        fs::create_dir_all(&selections).unwrap();
        fs::write(selections.join("hermes.json"), json!({"version":1,"selection":{"ownership":"existing","executable":external}}).to_string()).unwrap();
        let managed = fs::read(paths.hermes_home.join(HERMES_RELEASE_RECORD)).unwrap();
        let selected = prepare_runtime_paths(paths.clone()).unwrap();
        assert_eq!(selected.hermes_path, external, "a retained managed release cannot override the user's selection");
        assert_eq!(selected.hermes_home, paths.hermes_home);
        fs::remove_file(&external).unwrap();
        assert_eq!(prepare_runtime_paths(paths.clone()).unwrap().hermes_path, external, "a removed external runtime must not silently fall back");
        assert_eq!(fs::read(paths.hermes_home.join(HERMES_RELEASE_RECORD)).unwrap(), managed);
    }

    #[tokio::test]
    #[ignore = "downloads the official stable Hermes archive into a disposable cache"]
    async fn official_hermes_archive_is_streamed_verified_and_reused_offline() {
        use std::io::Read;
        let directory = tempfile::tempdir().unwrap();
        let release = ManagedRelease {version: HERMES_NATIVE_QUALIFIED_VERSION.into(), tag: HERMES_NATIVE_QUALIFIED_TAG.into(), install_id: None};
        let events = Mutex::new(Vec::new());
        let (interrupt, interrupted) = tokio::sync::oneshot::channel();
        let interrupt = Mutex::new(Some(interrupt));
        {
            let progress = |completed, _| {
                if completed > 0 {
                    if let Some(signal) = interrupt.lock().unwrap().take() { let _ = signal.send(()); }
                }
            };
            let downloading = download_release_archive_at(directory.path(), &release, &|_, _, _| {}, &progress);
            tokio::pin!(downloading);
            tokio::select! {
                biased;
                signal = interrupted => signal.unwrap(),
                result = &mut downloading => panic!("Expected interruption during actual transfer, got {result:?}"),
            }
        } // Drop the real transfer, as process/UI shutdown can do.
        let partial = directory.path().read_dir().unwrap().filter_map(Result::ok)
            .find(|e| e.path().extension().is_some_and(|extension| extension == "part")).unwrap();
        let interrupted_bytes = partial.metadata().unwrap().len();
        assert!(interrupted_bytes > 0);
        let archive = download_release_archive_at(directory.path(), &release, &|_, _, _| {},
            &|completed, total| events.lock().unwrap().push(json!({"completed":completed,"total":total}))).await.unwrap();
        let size = fs::metadata(&archive).unwrap().len();
        assert!(size > 0 && size <= 160_000_000);
        let digest = format!("{:x}", Sha256::digest(fs::read(&archive).unwrap()));
        let mut metadata = None;
        let mut package = tar::Archive::new(flate2::read::GzDecoder::new(fs::File::open(&archive).unwrap()));
        for entry in package.entries().unwrap() {
            let mut entry = entry.unwrap();
            if entry.path().unwrap().as_ref() == Path::new(&format!("hermes-agent-{}/pyproject.toml", release.tag.trim_start_matches('v'))) {
                let mut source = String::new(); entry.read_to_string(&mut source).unwrap(); metadata = Some(source); break;
            }
        }
        assert!(metadata.unwrap().contains(&format!("version = \"{}\"", release.version)));
        let client = reqwest::Client::builder().proxy(reqwest::Proxy::all("http://127.0.0.1:9").unwrap()).timeout(StdDuration::from_secs(2)).build().unwrap();
        crate::runtime_download::fetch(&client, &archive, &format!("{HERMES_RELEASE_SOURCE}/{}", release.tag), None, 160_000_000, &|_, _| {}).await.unwrap();
        assert_eq!(format!("{:x}", Sha256::digest(fs::read(&archive).unwrap())), digest);
        let events = events.into_inner().unwrap();
        assert!(events.first().is_some_and(|e| e["completed"] == 0 || e["completed"] == interrupted_bytes));
        assert!(events.last().is_some_and(|e| e["completed"] == size && e["total"] == size));
        println!("Native release download proof: {}", json!({"version":release.version,"tag":release.tag,"size":size,"sha256":digest,"events":events,"interruptedBytesKept":interrupted_bytes,"officialServerResumed":events.first().is_some_and(|e| e["completed"] == interrupted_bytes),"offlineCacheVerified":true,"archiveMetadataVerified":true,"runtimeReadinessQualified":false}));
    }

    /// Exercise actual downloads, dependency installation, capability preflight,
    /// and an older-to-latest manifest switch in an isolated app directory.
    #[test]
    #[ignore = "downloads two official releases; requires ASSISTANT_TEST_HERMES_UV"]
    fn real_updater_downloads_and_replaces_older_release() {
        let uv = PathBuf::from(std::env::var("ASSISTANT_TEST_HERMES_UV").unwrap())
            .canonicalize().unwrap();
        assert!(uv.is_file());
        let directory = tempfile::Builder::new().prefix("assistant-native-updater-")
            .tempdir().unwrap().keep();
        println!("Native updater evidence: {}", directory.display());
        let bin = directory.join("legacy-bin");
        let paths = HermesPaths {
            uv_path: uv, rg_path: directory.join("bin/rg"),
            fabric_path: directory.join("unused-fabric"), fabric_secret_dir: directory.join("secrets"),
            fabric_database: directory.join("fabric.sqlite"), app_bin_dir: directory.join("bin"),
            python_install_dir: directory.join("python"), tool_dir: directory.join("tools"),
            tool_bin_dir: bin.clone(), cache_dir: directory.join("cache"),
            hermes_home: directory.join("hermes/home"), hermes_path: bin.join(executable_name("hermes")),
            hermes_acp_path: bin.join(executable_name("hermes-acp")), bundled_rg_candidates: Vec::new(),
        };
        create_scoped_dirs(&paths).unwrap();
        let config = b"model:\n  default: granite4:3b\n  provider: ollama\n";
        let skill = b"---\nname: personal-fixture\ndescription: User-owned test skill\n---\nPreserve this skill.\n";
        let skill_path = paths.hermes_home.join("skills/personal-fixture/SKILL.md");
        fs::create_dir_all(skill_path.parent().unwrap()).unwrap();
        fs::write(&skill_path, skill).unwrap();
        fs::write(paths.hermes_home.join("config.yaml"), config).unwrap();
        let events = Mutex::new(Vec::new());
        let progress = |step: &str, status: &str, message: &str| {
            println!("{step} {status}: {message}");
            events.lock().unwrap().push(json!({"step": step, "status": status, "message": message}));
        };
        let runtime = tokio::runtime::Runtime::new().unwrap();
        let old = runtime.block_on(async {
            let value = reqwest::Client::builder().timeout(StdDuration::from_secs(10)).build().unwrap()
                .get("https://api.github.com/repos/NousResearch/hermes-agent/releases/tags/v2026.9.21")
                .header(reqwest::header::USER_AGENT, "OpenRTC-Avatar-Hermes-Updater-Test")
                .send().await.unwrap().error_for_status().unwrap().json::<Value>().await.unwrap();
            parse_stable_release(&value).unwrap()
        });
        let latest = runtime.block_on(latest_stable_release()).unwrap();
        println!("Updating real Hermes {} ({}) to {} ({}).", old.version, old.tag, latest.version, latest.tag);
        assert_eq!(compare_semver(&old.version, &latest.version), Some(std::cmp::Ordering::Less));
        let reused_old_archive = std::env::var("ASSISTANT_TEST_HERMES_OLD_ARCHIVE").ok();
        let archive = match &reused_old_archive {
            Some(path) => PathBuf::from(path).canonicalize().unwrap(),
            None => runtime.block_on(download_release_archive_at(&paths.cache_dir, &old, &progress, &|_, _| {})).unwrap(),
        };
        let first = apply_managed_release_at(&paths, &old, &archive, &progress).unwrap();
        assert!(first.updated && !first.deferred);
        let active_old = prepare_runtime_paths(paths.clone()).unwrap();
        assert_eq!(status_from_paths(&active_old).version.as_deref(), Some(old.version.as_str()));
        let old_manifest = fs::read(paths.hermes_home.join(HERMES_RELEASE_RECORD)).unwrap();
        // Failed replacement must preserve the actual usable previous runtime.
        let invalid = paths.cache_dir.join("invalid-release.tar.gz");
        fs::write(&invalid, b"not a release archive").unwrap();
        assert!(apply_managed_release_at(&active_old, &latest, &invalid, &progress).is_err());
        assert_eq!(fs::read(paths.hermes_home.join(HERMES_RELEASE_RECORD)).unwrap(), old_manifest);
        assert_eq!(status_from_paths(&active_old).version.as_deref(), Some(old.version.as_str()));
        let archive = runtime.block_on(download_release_archive_at(&paths.cache_dir, &latest, &progress, &|_, _| {})).unwrap();
        let update = apply_managed_release_at(&active_old, &latest, &archive, &progress).unwrap();
        assert!(update.updated && !update.deferred);
        let active = prepare_runtime_paths(active_old.clone()).unwrap();
        assert_ne!(active.hermes_acp_path, active_old.hermes_acp_path);
        assert_eq!(status_from_paths(&active).version.as_deref(), Some(latest.version.as_str()));
        assert_eq!(fs::read(paths.hermes_home.join("config.yaml")).unwrap(), config);
        assert_eq!(fs::read(skill_path).unwrap(), skill);
        // Idempotent repeated update uses the installed release without extraction.
        let repeat = apply_managed_release_at(&active, &latest, &invalid, &progress).unwrap();
        assert!(!repeat.updated && !repeat.deferred);
        assert!(!active.hermes_home.join(HERMES_PENDING_RELEASE_RECORD).exists());
        let evidence = json!({"downloadTested": true, "olderReplacementTested": true,
            "failedReplacementPreservedOld": true, "userConfigAndSkillPreserved": true,
            "previousVersion": old.version, "version": latest.version, "tag": latest.tag,
            "reusedPreviousArchive": reused_old_archive,
            "hermesAcp": active.hermes_acp_path, "home": active.hermes_home,
            "tauriUiTested": false, "events": events.into_inner().unwrap()});
        fs::write(directory.join("update.json"), serde_json::to_vec_pretty(&evidence).unwrap()).unwrap();
    }

    /// Opt-in integration check: uses an already installed official release,
    /// never the user's Hermes home. Follow with hermes-acp-smoke.py using the
    /// emitted executable path to check inference after native activation.
    #[test]
    #[cfg(unix)]
    #[ignore = "requires ASSISTANT_TEST_HERMES_SOURCE and ASSISTANT_TEST_HERMES_TAG"]
    fn real_prepared_release_activates() {
        use std::os::unix::fs::symlink;
        let _test = test_env_lock().lock().unwrap();
        let source = PathBuf::from(std::env::var("ASSISTANT_TEST_HERMES_SOURCE").unwrap())
            .canonicalize().unwrap();
        let tag = std::env::var("ASSISTANT_TEST_HERMES_TAG").unwrap();
        assert!(tag.starts_with('v') && parse_semver(&tag[1..]).is_some());
        let real_bin = source.join("venv").join(bin_directory());
        let version = command_stdout(&real_bin.join(executable_name("hermes")), &["--version"])
            .and_then(|output| parse_version(&output)).expect("real Hermes version");
        assert!(real_bin.join(executable_name("hermes-acp")).is_file());
        let directory = tempfile::Builder::new().prefix("assistant-native-activation-")
            .tempdir().unwrap().keep();
        let home = directory.join("hermes/home");
        fs::create_dir_all(&home).unwrap();
        let release = ManagedRelease { version, tag, install_id: Some(uuid::Uuid::new_v4().to_string()) };
        let managed_source = managed_release_source(&home, &release).unwrap();
        fs::create_dir_all(managed_source.parent().unwrap()).unwrap();
        // Reuse immutable release assets. Only manifests in the fixture are written.
        symlink(&source, &managed_source).unwrap();
        let paths = HermesPaths {
            uv_path: directory.join("uv"), rg_path: directory.join("rg"),
            fabric_path: directory.join("fabric"), fabric_secret_dir: directory.join("secrets"),
            fabric_database: directory.join("fabric.sqlite"), app_bin_dir: directory.join("bin"),
            python_install_dir: directory.join("python"), tool_dir: directory.join("tools"),
            tool_bin_dir: directory.join("uninstalled"), cache_dir: directory.join("cache"),
            hermes_home: home, hermes_path: directory.join("uninstalled/hermes"),
            hermes_acp_path: directory.join("uninstalled/hermes-acp"), bundled_rg_candidates: Vec::new(),
        };
        fs::write(&paths.uv_path, b"fixture dependency marker").unwrap();
        // First-launch install() seeds provider configuration before there is
        // any previous Python interpreter. Preserve it through native backup.
        write_provider_config(&paths, Some("qwen3.5:0.8b")).unwrap();
        let initial_config = fs::read(paths.hermes_home.join("config.yaml")).unwrap();
        write_release_record(&paths, HERMES_PENDING_RELEASE_RECORD, &release).unwrap();
        // A real failed diagnostics commit must retain the selected generation
        // and pending recovery, without repeating the backup or starting HTTP.
        let diagnostics = paths.hermes_home.join("runtime/setup-doctor-v1.json");
        fs::create_dir_all(&diagnostics).unwrap();
        let failure = prepare_runtime_paths(paths.clone()).unwrap_err();
        assert!(failure.contains("save setup diagnostics"), "Unexpected diagnostics failure: {failure}");
        assert_eq!(read_managed_release(&paths).unwrap().install_id, release.install_id);
        assert!(paths.hermes_home.join(HERMES_PENDING_RELEASE_RECORD).exists());
        assert!(!release_activation_is_verified(&paths).unwrap());
        let snapshots_before_retry = fs::read_dir(paths.hermes_home.parent().unwrap().join("runtime-recovery")).unwrap()
            .map(|entry| entry.unwrap().path()).collect::<Vec<_>>();
        assert_eq!(snapshots_before_retry.len(), 1);
        fs::remove_dir(&diagnostics).unwrap();
        let active = prepare_runtime_paths(paths.clone()).unwrap();
        assert!(release_activation_is_verified(&active).unwrap());
        assert!(management_server_slot().lock().unwrap().is_none());
        assert_eq!(fs::read_dir(paths.hermes_home.parent().unwrap().join("runtime-recovery")).unwrap().count(), 1,
            "Retry must observe the same activation, never back up or activate again");
        let doctor = read_setup_doctor_reports(&diagnostics).unwrap();
        assert_eq!(doctor["profiles"][0]["hermesVersion"], release.version);
        assert!(!doctor["profiles"][0]["checks"].as_array().unwrap().is_empty());
        assert_eq!(active.hermes_acp_path, managed_source.join("venv").join(bin_directory()).join(executable_name("hermes-acp")));
        assert_eq!(status_from_paths(&active).version.as_deref(), Some(release.version.as_str()));
        assert_eq!(read_managed_release(&active).unwrap().install_id, release.install_id);
        assert!(!active.hermes_home.join(HERMES_PENDING_RELEASE_RECORD).exists());
        assert_eq!(fs::read(active.hermes_home.join("config.yaml")).unwrap(), initial_config);
        let recovery = fs::read_dir(active.hermes_home.parent().unwrap().join("runtime-recovery")).unwrap()
            .map(|entry| entry.unwrap().path()).find(|path| path.extension().is_some_and(|value| value == "json")).unwrap();
        let recovery: Value = serde_json::from_slice(&fs::read(recovery).unwrap()).unwrap();
        assert!(recovery["previousRelease"].is_null());
        assert_eq!(recovery["backupInterpreterSource"], "staged-first-install");
        let inspect = "import sys, zipfile\nwith zipfile.ZipFile(sys.argv[1]) as bundle:\n assert bundle.read('config.yaml') == open(sys.argv[2], 'rb').read()\n";
        assert!(crate::hidden_process::command(hermes_python_path(&active)).args(["-I", "-c", inspect])
            .arg(recovery["archive"].as_str().unwrap()).arg(active.hermes_home.join("config.yaml"))
            .envs(scoped_env(&active)).status().unwrap().success());
        assert_eq!(prepare_runtime_paths(paths.clone()).unwrap().hermes_acp_path, active.hermes_acp_path);
        // An existing managed installation whose interpreter vanished must
        // remain inspectable; it cannot use the first-install fallback.
        let next = ManagedRelease { install_id: Some(uuid::Uuid::new_v4().to_string()), ..release.clone() };
        let next_source = managed_release_source(&paths.hermes_home, &next).unwrap();
        fs::create_dir_all(next_source.parent().unwrap()).unwrap();
        symlink(&source, next_source).unwrap();
        write_release_record(&paths, HERMES_PENDING_RELEASE_RECORD, &next).unwrap();
        let previous_manifest = fs::read(paths.hermes_home.join(HERMES_RELEASE_RECORD)).unwrap();
        let pending_manifest = fs::read(paths.hermes_home.join(HERMES_PENDING_RELEASE_RECORD)).unwrap();
        fs::remove_file(&managed_source).unwrap();
        let failure = activate_pending_release(&paths).unwrap_err();
        assert!(failure.contains("recovery runtime is unavailable"), "Unexpected missing-runtime failure: {failure}");
        assert_eq!(fs::read(paths.hermes_home.join(HERMES_RELEASE_RECORD)).unwrap(), previous_manifest);
        assert_eq!(fs::read(paths.hermes_home.join(HERMES_PENDING_RELEASE_RECORD)).unwrap(), pending_manifest);
        symlink(&source, &managed_source).unwrap();
        let evidence = serde_json::json!({
            "activated": true, "version": release.version, "tag": release.tag,
            "hermesAcp": active.hermes_acp_path, "home": active.hermes_home,
            "initialProviderConfigPreserved": true, "nativeRecoveryBackup": recovery,
            "missingPreviousRuntimeRejected": true, "failedUpdateSelectionAndPendingPreserved": true,
            "diagnosticsFailureRetained": true, "sameGenerationDoctorRecovery": true,
            "noUnusedManagementServer": true, "postActivationNativeDoctor": doctor,
            "downloadTested": false, "tauriUiTested": false,
        });
        fs::write(directory.join("activation.json"), serde_json::to_vec_pretty(&evidence).unwrap()).unwrap();
        println!("Native activation evidence: {}", directory.display());
    }

    #[test]
    #[cfg(unix)]
    #[ignore = "requires installed official source at ASSISTANT_TEST_HERMES_SOURCE and its tag; isolated home only"]
    fn real_management_release_generation_replacement() {
        use std::os::unix::fs::symlink;
        let _test = test_env_lock().lock().unwrap();
        struct Cleanup;
        impl Drop for Cleanup { fn drop(&mut self) { stop(); } }
        let _cleanup = Cleanup;
        let source = PathBuf::from(env::var("ASSISTANT_TEST_HERMES_SOURCE").unwrap()).canonicalize().unwrap();
        let tag = env::var("ASSISTANT_TEST_HERMES_TAG").unwrap();
        let version = command_stdout(&source.join("venv/bin/hermes"), &["--version"])
            .and_then(|s| parse_version(&s)).unwrap();
        let old_source = env::var_os("ASSISTANT_TEST_HERMES_OLD_SOURCE")
            .map(PathBuf::from).map(|path| path.canonicalize().unwrap());
        let old_version = old_source.as_ref().map(|path|
            command_stdout(&path.join("venv/bin/hermes"), &["--version"])
                .and_then(|s| parse_version(&s)).unwrap());
        if let Some(old_version) = &old_version {
            assert_eq!(compare_semver(old_version, &version), Some(std::cmp::Ordering::Less));
        }
        let root = tempfile::Builder::new().prefix("assistant-management-retirement-").tempdir().unwrap().keep();
        let home = root.join("hermes/home");
        fs::create_dir_all(&home).unwrap();
        let first = ManagedRelease {
            version: old_version.unwrap_or_else(|| version.clone()),
            tag: if old_source.is_some() { env::var("ASSISTANT_TEST_HERMES_OLD_TAG").unwrap() } else { tag.clone() },
            install_id: Some(uuid::Uuid::new_v4().to_string()),
        };
        let next = ManagedRelease { version, tag, install_id: Some(uuid::Uuid::new_v4().to_string()) };
        for (release, release_source) in [(&first, old_source.as_ref().unwrap_or(&source)), (&next, &source)] {
            let target = managed_release_source(&home, release).unwrap();
            fs::create_dir_all(target.parent().unwrap()).unwrap();
            symlink(release_source, target).unwrap();
        }
        let paths = HermesPaths {
            uv_path: root.join("uv"), rg_path: root.join("rg"), fabric_path: root.join("fabric"),
            fabric_secret_dir: root.join("secrets"), fabric_database: root.join("fabric.sqlite"),
            app_bin_dir: root.join("bin"), python_install_dir: root.join("python"), tool_dir: root.join("tools"),
            tool_bin_dir: root.join("uninstalled"), cache_dir: root.join("cache"), hermes_home: home,
            hermes_path: root.join("uninstalled/hermes"), hermes_acp_path: root.join("uninstalled/hermes-acp"),
            bundled_rg_candidates: Vec::new(),
        };
        create_scoped_dirs(&paths).unwrap();
        fs::write(paths.hermes_home.join("SOUL.md"), "Preserve isolated retirement fixture identity.\n").unwrap();
        fs::write(&paths.uv_path, b"Verified fixture dependency marker").unwrap();
        write_managed_release(&paths, &first).unwrap();
        let active = select_managed_runtime_paths(paths.clone()).unwrap();
        ensure_management_server(&active).unwrap();
        let ready = || {
            let base = management_server_slot().lock().unwrap().as_ref().unwrap().base_url.clone();
            tokio::runtime::Runtime::new().unwrap().block_on(async {
                let client = reqwest::Client::builder().timeout(StdDuration::from_secs(1)).build().unwrap();
                for _ in 0..50 {
                    if client.get(format!("{base}/api/health")).send().await.is_ok_and(|r| r.status().is_success()) { return; }
                    tokio::time::sleep(StdDuration::from_millis(100)).await;
                }
                panic!("Real isolated management server must become ready");
            });
        };
        ready();
        // Cold native admission can still be busy after HTTP liveness. Wait
        // only in the fixture; the production updater returns deferred.
        let activate_when_idle = |paths: &HermesPaths, release: &ManagedRelease| {
            let deadline = std::time::Instant::now() + StdDuration::from_secs(5);
            loop {
                match activate_verified_release(paths, release) {
                    Ok(false) if std::time::Instant::now() < deadline => thread::sleep(StdDuration::from_millis(50)),
                    result => return result,
                }
            }
        };
        let config = fs::read(paths.hermes_home.join("config.yaml")).unwrap();
        let soul = fs::read(paths.hermes_home.join("SOUL.md")).unwrap();
        let (old_pid, lease) = {
            let slot = management_server_slot().lock().unwrap(); let server = slot.as_ref().unwrap();
            (server.process.id(), ManagementLease::new(&server.active_calls))
        };
        let _startup = runtime_startup_slot().lock().unwrap();
        assert!(!activate_verified_release(&active, &next).unwrap());
        assert_eq!(read_managed_release(&paths).unwrap().install_id, first.install_id);
        assert!(!paths.hermes_home.parent().unwrap().join("runtime-recovery").exists());
        drop(lease);
        // Installer success must not authorize a migration without recoverable
        // state. A corrupt database makes the native backup incomplete.
        let damaged = paths.hermes_home.join("memory_store.db");
        fs::write(&damaged, b"not a SQLite database").unwrap();
        assert!(activate_when_idle(&active, &next).unwrap_err().contains("backup"));
        assert_eq!(read_managed_release(&paths).unwrap().install_id, first.install_id);
        ready();
        assert!(!paths.hermes_home.parent().unwrap().join("runtime-recovery").exists());
        fs::remove_file(damaged).unwrap();
        // This writer keeps committed pages in WAL. Native backup() must retain
        // those pages, a legacy profile's identity and its private credentials.
        let legacy = paths.hermes_home.join("profiles/user-history");
        fs::create_dir_all(legacy.join("memories")).unwrap();
        fs::write(legacy.join("SOUL.md"), "Preserved legacy identity.\n").unwrap();
        fs::write(legacy.join("memories/USER.md"), "Confirmed fixture preference.\n").unwrap();
        fs::write(legacy.join(".env"), "FIXTURE_KEY=disposable-test-value\n").unwrap();
        let session_id = uuid::Uuid::new_v4().to_string();
        // Use Hermes' actual schema and transcript API, not the retained table
        // below, to prove that native conversations survive activation/retry.
        let native_history = |script: &str| {
            let selected = select_managed_runtime_paths(paths.clone()).unwrap();
            let output = crate::hidden_process::command(hermes_python_path(&selected))
                .args(["-I", "-c", script]).arg(legacy.join("state.db")).arg(&session_id)
                .envs(scoped_env(&selected)).env("HERMES_HOME", &legacy)
                .env("HERMES_PROFILE", "user-history").output().unwrap();
            assert!(output.status.success(), "Native isolated history check failed: {}", String::from_utf8_lossy(&output.stderr));
            output.stdout
        };
        native_history("import sys\nfrom pathlib import Path\nfrom hermes_state import SessionDB\ndb = SessionDB(db_path=Path(sys.argv[1]))\ntry:\n db.create_session(sys.argv[2], 'cli')\n db.append_message(sys.argv[2], 'user', 'Confirmed conversation before the update snapshot.')\nfinally:\n db.close()\n");
        let history = rusqlite::Connection::open(legacy.join("state.db")).unwrap();
        history.execute_batch("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; PRAGMA user_version=7; CREATE TABLE retained(value TEXT); INSERT INTO retained VALUES ('committed history in WAL');").unwrap();
        assert!(legacy.join("state.db-wal").is_file());
        assert!(activate_when_idle(&active, &next).unwrap());
        let recovery = paths.hermes_home.parent().unwrap().join("runtime-recovery");
        let receipts = fs::read_dir(&recovery).expect("Activation must retain a pre-migration recovery receipt")
            .map(|entry| entry.unwrap().path()).filter(|path| path.extension().is_some_and(|extension| extension == "json")).collect::<Vec<_>>();
        assert_eq!(receipts.len(), 1);
        let receipt: Value = serde_json::from_slice(&fs::read(&receipts[0]).unwrap()).unwrap();
        assert_eq!(receipt["previousRelease"]["install_id"], first.install_id.clone().unwrap());
        assert_eq!(receipt["nextRelease"]["install_id"], next.install_id.clone().unwrap());
        let archive = PathBuf::from(receipt["archive"].as_str().unwrap());
        assert!(archive.is_file());
        assert_eq!(format!("{:x}", Sha256::digest(fs::read(&archive).unwrap())), receipt["sha256"]);
        #[cfg(unix)] {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(fs::metadata(&archive).unwrap().permissions().mode() & 0o777, 0o600);
            assert_eq!(fs::metadata(&receipts[0]).unwrap().permissions().mode() & 0o777, 0o600);
        }
        assert_eq!(receipt["databaseSchemas"]["profiles/user-history/state.db"]["userVersion"], 7);
        let inspect = "import sqlite3, tempfile, zipfile, sys\nfrom pathlib import Path\nwith zipfile.ZipFile(sys.argv[1]) as bundle, tempfile.TemporaryDirectory() as temporary:\n assert bundle.read('profiles/user-history/SOUL.md') == b'Preserved legacy identity.\\n'\n assert bundle.read('profiles/user-history/memories/USER.md') == b'Confirmed fixture preference.\\n'\n assert bundle.read('profiles/user-history/.env') == b'FIXTURE_KEY=disposable-test-value\\n'\n assert 'profiles/user-history/state.db-wal' not in bundle.namelist()\n image = Path(temporary)/'state.db'\n image.write_bytes(bundle.read('profiles/user-history/state.db'))\n with sqlite3.connect(image) as db:\n  assert db.execute('SELECT value FROM retained').fetchall() == [('committed history in WAL',)]\n  assert db.execute('SELECT id, source FROM sessions WHERE id = ?', (sys.argv[2],)).fetchall() == [(sys.argv[2], 'cli')]\n  assert db.execute('SELECT role, content FROM messages WHERE session_id = ? ORDER BY id', (sys.argv[2],)).fetchall() == [('user', 'Confirmed conversation before the update snapshot.')]\n";
        assert!(crate::hidden_process::command(hermes_python_path(&active)).args(["-I", "-c", inspect]).arg(&archive)
            .arg(&session_id).stdout(Stdio::null()).status().unwrap().success());
        drop(history);
        ready();
        let new_pid = management_server_slot().lock().unwrap().as_ref().unwrap().process.id();
        assert_ne!(old_pid, new_pid);
        assert_eq!(read_managed_release(&paths).unwrap().install_id, next.install_id);
        assert_eq!(fs::read(paths.hermes_home.join("config.yaml")).unwrap(), config);
        assert_eq!(fs::read(paths.hermes_home.join("SOUL.md")).unwrap(), soul);
        let record = fs::read_to_string(paths.hermes_home.join("assistant-management-server.json")).unwrap();
        assert_eq!(serde_json::from_str::<Value>(&record).unwrap()["pid"].as_u64(), Some(new_pid as u64));
        // A successful spawn/--version probe is not a successful replacement.
        // This isolated executable dies before serving its native health API.
        let broken = ManagedRelease { install_id: Some(uuid::Uuid::new_v4().to_string()), ..next.clone() };
        let broken_source = managed_release_source(&paths.hermes_home, &broken).unwrap();
        let broken_bin = broken_source.join("venv/bin");
        fs::create_dir_all(&broken_bin).unwrap();
        for entry in fs::read_dir(&source).unwrap() {
            let entry = entry.unwrap();
            if entry.file_name() != "venv" { symlink(entry.path(), broken_source.join(entry.file_name())).unwrap(); }
        }
        for entry in fs::read_dir(source.join("venv")).unwrap() {
            let entry = entry.unwrap();
            if entry.file_name() != "bin" { symlink(entry.path(), broken_source.join("venv").join(entry.file_name())).unwrap(); }
        }
        symlink(source.join("venv/bin/python"), broken_bin.join("python")).unwrap();
        symlink(source.join("venv/bin/hermes-acp"), broken_bin.join("hermes-acp")).unwrap();
        fs::write(broken_bin.join("hermes"), format!("#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo 'Hermes {}'; exit 0; fi\nexit 78\n", broken.version)).unwrap();
        { use std::os::unix::fs::PermissionsExt; fs::set_permissions(broken_bin.join("hermes"), fs::Permissions::from_mode(0o700)).unwrap(); }
        write_release_record(&paths, HERMES_PENDING_RELEASE_RECORD, &broken).unwrap();
        let failure = activate_when_idle(&select_managed_runtime_paths(paths.clone()).unwrap(), &broken)
            .expect_err("An exited replacement cannot be announced as ready");
        assert!(failure.contains("health"), "Unexpected failure: {failure}");
        // Do not restore an old archive over possibly newer side effects.
        // Keep the failed selection and pending activation inspectable.
        assert_eq!(read_managed_release(&paths).unwrap().install_id, broken.install_id);
        assert_ne!(status_from_paths(&select_managed_runtime_paths(paths.clone()).unwrap()).status, "ready");
        assert!(paths.hermes_home.join(HERMES_PENDING_RELEASE_RECORD).exists());
        assert_eq!(fs::read(paths.hermes_home.join("SOUL.md")).unwrap(), soul);
        let failed_health: Value = serde_json::from_slice(&fs::read(paths.hermes_home.join(HERMES_RELEASE_HEALTH_RECORD)).unwrap()).unwrap();
        assert_eq!(failed_health["state"], "failed");
        let recovery_count = fs::read_dir(&recovery).unwrap().count();
        // Work written after the pre-activation archive must survive recovery.
        let newer_history = rusqlite::Connection::open(legacy.join("state.db")).unwrap();
        newer_history.execute("INSERT INTO retained VALUES ('work after the update snapshot')", []).unwrap();
        drop(newer_history);
        native_history("import sys\nfrom pathlib import Path\nfrom hermes_state import SessionDB\ndb = SessionDB(db_path=Path(sys.argv[1]))\ntry:\n db.append_message(sys.argv[2], 'assistant', 'Verified reply after the update snapshot.')\nfinally:\n db.close()\n");
        fs::write(legacy.join("memories/USER.md"), "New confirmed preference after the snapshot.\n").unwrap();
        fs::write(paths.hermes_home.join(HERMES_RELEASE_HEALTH_RECORD), b"interrupted receipt").unwrap();
        assert_ne!(status_from_paths(&select_managed_runtime_paths(paths.clone()).unwrap()).status, "ready");
        // Repair the fixture launcher, then go through the shipping pending
        // activation recovery entrypoint. It must observe the same release.
        let launcher = source.join("venv/bin/hermes").to_string_lossy().replace('\'', "'\\''");
        fs::write(broken_bin.join("hermes"), format!("#!/bin/sh\nexec '{launcher}' \"$@\"\n")).unwrap();
        let recovered = activate_pending_release_locked(&paths).unwrap().expect("Retry must verify the selected generation");
        assert_eq!(recovered.install_id, broken.install_id);
        assert_eq!(fs::read_dir(&recovery).unwrap().count(), recovery_count, "Recovery cannot take another snapshot or repeat the update");
        assert!(!paths.hermes_home.join(HERMES_PENDING_RELEASE_RECORD).exists());
        assert_eq!(status_from_paths(&select_managed_runtime_paths(paths.clone()).unwrap()).status, "ready");
        let newer_history = rusqlite::Connection::open(legacy.join("state.db")).unwrap();
        assert_eq!(newer_history.query_row("SELECT COUNT(*) FROM retained", [], |row| row.get::<_, i64>(0)).unwrap(), 2);
        assert_eq!(fs::read_to_string(legacy.join("memories/USER.md")).unwrap(), "New confirmed preference after the snapshot.\n");
        drop(newer_history);
        let native_session: Value = serde_json::from_slice(&native_history("import json, sys\nfrom pathlib import Path\nfrom hermes_state import SessionDB\ndb = SessionDB(db_path=Path(sys.argv[1]), read_only=True)\ntry:\n session = db.get_session(sys.argv[2])\n assert session is not None and session['id'] == sys.argv[2] and session['source'] == 'cli'\n messages = db.get_messages(sys.argv[2])\n assert [(m['role'], m['content']) for m in messages] == [('user', 'Confirmed conversation before the update snapshot.'), ('assistant', 'Verified reply after the update snapshot.')]\n assert session['message_count'] == 2\n print(json.dumps({'sessionId': session['id'], 'source': session['source'], 'messageCount': len(messages), 'nativeTranscriptPreserved': True}))\nfinally:\n db.close()\n")).unwrap();
        let recovered_health: Value = serde_json::from_slice(&fs::read(paths.hermes_home.join(HERMES_RELEASE_HEALTH_RECORD)).unwrap()).unwrap();
        assert_eq!(recovered_health["state"], "ready");
        let post_update_doctor = read_setup_doctor_reports(&paths.hermes_home.join("runtime/setup-doctor-v1.json"))
            .expect("Hermes native doctor must run after activation and recovery");
        assert_eq!(post_update_doctor["profiles"][0]["profile"], "default");
        assert_eq!(post_update_doctor["profiles"][0]["hermesVersion"], next.version);
        assert!(!post_update_doctor["profiles"][0]["checks"].as_array().unwrap().is_empty());
        { use std::os::unix::fs::PermissionsExt; assert_eq!(fs::metadata(paths.hermes_home.join(HERMES_RELEASE_HEALTH_RECORD)).unwrap().permissions().mode() & 0o777, 0o600); }
        stop();
        assert!(management_server_slot().lock().unwrap().is_none());
        assert!(!paths.hermes_home.join("assistant-management-server.json").exists());
        fs::write(root.join("retirement.json"), serde_json::to_vec_pretty(&json!({
            "previousVersion":first.version,"version":next.version,"tag":next.tag,"home":paths.hermes_home,
            "oldPid":old_pid,"newPid":new_pid,"requestReservationDeferred":true,
            "committedIdleRetirement":true,"managementRestarted":true,"newServerHealthReady":true,
            "configAndSoulPreserved":true,"recordClearedAfterCleanup":true,
            "nativeRecoveryBackup":receipt,"corruptBackupRejected":true,"walHistoryAndLegacyIdentityCaptured":true,
            "exitedReplacementRejected":true,"pendingHealthFailureRetained":true,"sameGenerationRecoveryVerified":true,
            "postSnapshotHistoryAndMemoryPreserved":true,"recoveryDoesNotRepeatActivation":true,
            "nativeSessionRecovery":native_session,
            "postActivationNativeDoctor":post_update_doctor,
            "actualVersionUpgrade":first.version != next.version,"tauriUiTested":false,"modelInvoked":false,
        })).unwrap()).unwrap();
        println!("Management retirement evidence: {}", root.display());
    }

    #[test]
    fn computer_use_capture_is_bounded_to_hermes_image_cache() {
        let directory = tempfile::tempdir().unwrap();
        let cache = directory.path().join("cache").join("images");
        fs::create_dir_all(&cache).unwrap();
        let id = "computer_use_0123456789abcdef0123456789abcdef.png";
        fs::write(cache.join(id), b"\x89PNG\r\n\x1a\nframe").unwrap();
        let frame = read_computer_use_capture_from_home(directory.path(), id).unwrap();
        assert_eq!(frame.capture_id, id);
        assert_eq!(frame.mime_type, "image/png");
        assert_eq!(frame.base64, "iVBORw0KGgpmcmFtZQ==");
        for invalid_id in [
            "../computer_use_0123456789abcdef0123456789abcdef.png",
            "computer_use_0123456789abcdef0123456789abcdef.svg",
            "computer_use_short.png",
        ] {
            assert!(read_computer_use_capture_from_home(directory.path(), invalid_id).is_err());
        }
        fs::write(
            cache.join("computer_use_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png"),
            b"not an image",
        )
        .unwrap();
        assert!(read_computer_use_capture_from_home(
            directory.path(),
            "computer_use_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png",
        )
        .is_err());
    }

    #[test]
    fn profile_sessions_name_their_profile_and_only_named_profiles_open() {
        assert_eq!(profile_session("profile/research/abc"), Some(("research", "abc")));
        assert_eq!(profile_session("profile/assistant-companion/abc"), Some(("assistant-companion", "abc")));
        assert_eq!(profile_session("companion:abc"), None);
        assert_eq!(profile_session("profile/research/"), None);
        assert!(validate_profile_name("research-notes_2").is_ok());
        assert!(validate_profile_name("assistant-companion").is_ok());
        for name in ["default", "../escape", "Research", "", "-x"] {
            assert!(validate_profile_name(name).is_err(), "{name}");
        }
        assert_eq!(acp_model_id_for_selection("ollama", "qwen3.5:4b"), "custom:ollama:qwen3.5:4b");
        assert_eq!(acp_model_id_for_selection("llamacpp", "qwen3.5:4b"), "qwen3.5:4b");
        assert_eq!(acp_model_id_for_selection("anthropic", "claude-sonnet-4-6"), "anthropic:claude-sonnet-4-6");
        assert!(session_model_matches(Some("ollama:qwen3.5:4b"), "custom:ollama:qwen3.5:4b"));
        assert!(!session_model_matches(Some("anthropic:claude-sonnet-4-6"), "openai:claude-sonnet-4-6"));
    }

    #[test]
    fn managed_release_path_stays_inside_hermes_data() {
        let directory = tempfile::tempdir().unwrap();
        let home = directory.path().join("home");
        fs::create_dir_all(&home).unwrap();
        let release = ManagedRelease {
            version: "0.21.5".into(),
            tag: "v2026.9.24".into(),
            install_id: Some(uuid::Uuid::new_v4().to_string()),
        };
        fs::write(
            home.join(HERMES_RELEASE_RECORD),
            serde_json::to_vec(&release).unwrap(),
        )
        .unwrap();
        let loaded = read_managed_release_home(&home).unwrap();
        assert_eq!(
            managed_release_source(&home, &loaded).unwrap(),
            directory
                .path()
                .join("releases")
                .join(release.install_id.as_ref().unwrap())
                .join("hermes-agent-2026.9.24")
        );
        assert!(managed_release_source(
            &home,
            &ManagedRelease {
                install_id: Some("../escape".into()),
                ..release
            }
        )
        .is_none());
    }

    #[test]
    fn management_adapter_detects_stale_dashboard_without_native_env() {
        let _environment = test_env_lock().lock().unwrap();
        let previous = env::var_os("ASSISTANT_HERMES_NATIVE_CONVERSATION_VERSION");
        env::remove_var("ASSISTANT_HERMES_NATIVE_CONVERSATION_VERSION");
        let root = tempfile::tempdir().unwrap();
        let home = root.path().join("hermes/home");
        let dashboard = home.join("plugins/assistant-native-conversation/dashboard");
        fs::create_dir_all(&dashboard).unwrap();
        let paths = HermesPaths {
            uv_path: root.path().join("uv"),
            rg_path: root.path().join("rg"),
            fabric_path: root.path().join("fabric"),
            fabric_secret_dir: root.path().join("secrets"),
            fabric_database: root.path().join("fabric.sqlite"),
            app_bin_dir: root.path().join("bin"),
            python_install_dir: root.path().join("python"),
            tool_dir: root.path().join("tools"),
            tool_bin_dir: root.path().join("bin"),
            cache_dir: root.path().join("cache"),
            hermes_home: home,
            hermes_path: root.path().join("hermes"),
            hermes_acp_path: root.path().join("hermes-acp"),
            bundled_rg_candidates: Vec::new(),
        };
        fs::write(dashboard.join("hermes_models.py"), "stale-pre-rebuild\n").unwrap();
        assert!(!management_adapter_is_current(&paths), "installed dashboard must not look current when embedded sources differ");
        sync_management_adapter_sources(&paths).expect("refresh packaged adapters");
        assert!(management_adapter_is_current(&paths), "sync must write every packaged adapter module");
        let models = dashboard.join("hermes_models.py");
        let crlf = fs::read_to_string(&models).unwrap().replace("\r\n", "\n").replace('\n', "\r\n");
        fs::write(models, crlf).unwrap();
        assert!(management_adapter_is_current(&paths), "Windows text writes must not trigger another adapter refresh");
        if let Some(value) = previous { env::set_var("ASSISTANT_HERMES_NATIVE_CONVERSATION_VERSION", value); }
        else { env::remove_var("ASSISTANT_HERMES_NATIVE_CONVERSATION_VERSION"); }
    }

    #[test]
    fn bundled_ripgrep_replaces_the_copy_from_an_earlier_app_version() {
        let root = tempfile::tempdir().unwrap();
        let bundled = root.path().join("bundled-rg");
        let paths = HermesPaths {
            uv_path: root.path().join("uv"),
            rg_path: root.path().join("rg"),
            fabric_path: root.path().join("fabric"),
            fabric_secret_dir: root.path().join("secrets"),
            fabric_database: root.path().join("fabric.sqlite"),
            app_bin_dir: root.path().join("bin"),
            python_install_dir: root.path().join("python"),
            tool_dir: root.path().join("tools"),
            tool_bin_dir: root.path().join("bin"),
            cache_dir: root.path().join("cache"),
            hermes_home: root.path().join("home"),
            hermes_path: root.path().join("hermes"),
            hermes_acp_path: root.path().join("hermes-acp"),
            bundled_rg_candidates: vec![root.path().join("missing"), bundled.clone()],
        };
        for version in ["ripgrep 15", "ripgrep 16"] {
            fs::write(&bundled, version).unwrap();
            install_bundled_rg(&paths).unwrap();
            assert_eq!(fs::read_to_string(&paths.rg_path).unwrap(), version);
        }
        fs::remove_file(&bundled).unwrap();
        install_bundled_rg(&paths).unwrap();
        assert_eq!(fs::read_to_string(&paths.rg_path).unwrap(), "ripgrep 16");
    }

    #[test]
    fn hermes_management_proxy_is_loopback_scoped_and_allowlisted() {
        let _environment = test_env_lock().lock().unwrap();
        let previous = env::var_os("ASSISTANT_HERMES_NATIVE_CONVERSATION_VERSION");
        env::remove_var("ASSISTANT_HERMES_NATIVE_CONVERSATION_VERSION");
        let mut native_checks = Vec::new();
        for path in ["/api/plugins/assistant-native-conversation/control", "/api/plugins/assistant-native-conversation/work", "/api/plugins/assistant-native-conversation/result", "/api/plugins/assistant-native-conversation/models"] {
            native_checks.push((format!("disabled {path}"), validate_management_request("POST", path, None).is_err()));
        }
        env::set_var("ASSISTANT_HERMES_NATIVE_CONVERSATION_VERSION", "1");
        for path in ["/api/plugins/assistant-native-conversation/control", "/api/plugins/assistant-native-conversation/work", "/api/plugins/assistant-native-conversation/result", "/api/plugins/assistant-native-conversation/models"] {
            native_checks.push((format!("enabled {path}"), validate_management_request("POST", path, None).is_ok()));
            native_checks.push((format!("GET {path}"), validate_management_request("GET", path, None).is_err()));
            native_checks.push((format!("foreign profile {path}"), validate_management_request("POST", path, Some("other")).is_err()));
        }
        native_checks.push(("unrelated plugin".into(), validate_management_request("POST", "/api/plugins/other/work", None).is_err()));
        if let Some(value) = previous { env::set_var("ASSISTANT_HERMES_NATIVE_CONVERSATION_VERSION", value); }
        else { env::remove_var("ASSISTANT_HERMES_NATIVE_CONVERSATION_VERSION"); }
        for (label, accepted) in native_checks { assert!(accepted, "Native management boundary failed: {label}"); }
        assert!(validate_management_request("GET", "/api/profiles", None).is_ok());
        for (method, path) in [("GET", "/api/messaging/platforms"), ("GET", "/api/actions/gateway-restart/status"),
            ("PUT", "/api/messaging/platforms/discord"),
            ("POST", "/api/messaging/platforms/discord/test"), ("POST", "/api/gateway/restart")] {
            assert!(validate_management_request(method, path, Some("default")).is_ok());
            for profile in [None, Some("assistant-companion"), Some("other")] {
                assert!(validate_management_request(method, path, profile).is_err());
            }
        }
        assert!(validate_management_request("PUT", "/api/messaging/platforms/telegram", Some("default")).is_err());
        let discord_path = "/api/messaging/platforms/discord";
        assert!(validate_management_body("PUT", discord_path, Some("default"),
            Some(&json!({"enabled": true, "env": {"DISCORD_BOT_TOKEN": "fixture.token", "DISCORD_ALLOWED_USERS": "123456789012345678"}}))).is_ok());
        assert!(validate_management_body("PUT", discord_path, Some("default"), Some(&json!({"enabled": false, "env": {}}))).is_ok());
        for body in [json!({"enabled": true, "profile": "other", "env": {}}),
            json!({"enabled": true, "env": {"DISCORD_ALLOW_ALL_USERS": "true"}}),
            json!({"enabled": true, "env": {"DISCORD_ALLOWED_USERS": "*"}}),
            json!({"enabled": true, "env": {"OPENAI_API_KEY": "foreign"}}),
            json!({"enabled": true, "clear_env": ["DISCORD_BOT_TOKEN"], "env": {}})] {
            assert!(validate_management_body("PUT", discord_path, Some("default"), Some(&body)).is_err());
        }
        assert!(validate_management_request(
            "POST",
            "/api/tools/toolsets/computer_use/post-setup",
            Some("personal")
        )
        .is_ok());
        let setup_path = "/api/tools/toolsets/computer_use/post-setup";
        assert!(validate_management_body(
            "POST",
            setup_path,
            Some("personal"),
            Some(&json!({"profile": "personal", "key": "cua_driver"})),
        )
        .is_ok());
        for body in [
            json!({"profile": "other", "key": "cua_driver"}),
            json!({"profile": "personal", "key": "terminal"}),
            json!({"profile": "personal", "key": "cua_driver", "extra": true}),
        ] {
            assert!(
                validate_management_body("POST", setup_path, Some("personal"), Some(&body))
                    .is_err()
            );
        }
        assert!(validate_management_body("POST", setup_path, Some("personal"), None).is_err());
        assert!(validate_management_request(
            "POST",
            "/api/tools/toolsets/terminal/post-setup",
            None
        )
        .is_err());
        assert!(validate_management_request(
            "POST",
            "/api/cron/jobs/job-1/trigger",
            Some("personal")
        )
        .is_ok());
        assert!(validate_management_request("GET", "/api/auth/me", None).is_err());
        assert!(validate_management_request("GET", "/api/cron/jobs/../config", None).is_err());
        assert!(validate_management_request("GET", "/api/profiles/personal/soul", None).is_err());
        assert!(
            validate_management_request("POST", "/api/cron/jobs/job-1/delete-all", None).is_err()
        );
        assert!(validate_management_request("TRACE", "/api/profiles", None).is_err());
        assert!(
            validate_management_request("GET", "/api/config", Some("invalid profile")).is_err()
        );
    }

    #[test]
    fn negotiates_supported_fabric_daemon_and_mcp_arguments() {
        let legacy = FabricCliContract::from_mcp_help(
            "Usage: fabric mcp [OPTIONS]\n  --transport <TRANSPORT>",
        );
        assert_eq!(legacy, FabricCliContract::disabled());

        #[cfg(unix)]
        {
            assert!(!FabricCliContract::supports_managed_credentials(
                b"FABRIC_SIGNING_KEY_REF"
            ));
            assert!(FabricCliContract::supports_managed_credentials(
                b"FABRIC_SIGNING_KEY_REF FABRIC_MANAGED_SECRET_DIR"
            ));
        }
        #[cfg(not(unix))]
        assert!(FabricCliContract::supports_managed_credentials(
            b"FABRIC_SIGNING_KEY_REF FABRIC_DAEMON_TOKEN_SERVICE"
        ));

        let daemon_proxy = FabricCliContract::from_mcp_help(
            "Usage: fabric mcp [OPTIONS]\n  --daemon-address <DAEMON_ADDRESS>",
        );
        assert_eq!(
            daemon_proxy,
            FabricCliContract {
                mcp_args: vec![
                    "mcp".into(),
                    "--transport".into(),
                    "stdio".into(),
                    "--daemon-address".into(),
                    product_identity().fabric_proxy_address.as_str().into(),
                ],
                daemon_ready_address: product_identity().fabric_proxy_address.as_str(),
            }
        );

        let daemon_args = fabric_daemon_args();
        assert_eq!(daemon_args, ["daemon", "--bind", product_identity().fabric_http_address.as_str()]);
        assert_eq!(
            fabric_mcp_servers(
                "/opt/fabric",
                &FabricCliContract::disabled().mcp_args,
                Path::new("/app/managed-secrets"),
            ),
            json!([])
        );
        assert_eq!(
            fabric_mcp_servers(
                "/opt/fabric",
                &legacy.mcp_args,
                Path::new("/app/managed-secrets"),
            ),
            json!([])
        );
        assert_eq!(
            fabric_mcp_servers(
                "/opt/fabric",
                &daemon_proxy.mcp_args,
                Path::new("/app/managed-secrets"),
            )[0]["env"],
            json!([
                {"name": "FABRIC_MANAGED_SECRET_DIR", "value": "/app/managed-secrets"},
                {"name": "FABRIC_DAEMON_TOKEN_SERVICE", "value": product_identity().fabric_token_service.as_str()}
            ])
        );
    }

    #[test]
    fn real_hermes_e2e_root_requires_both_flags_and_a_provisioned_absolute_home() {
        let root = tempfile::tempdir().unwrap();
        let provisioned = root.path().to_path_buf();
        fs::create_dir_all(provisioned.join("hermes").join("home")).unwrap();
        let some = || Some(provisioned.clone());
        assert_eq!(real_hermes_e2e_root(Some("1"), Some("1"), some()), Some(provisioned.clone()));
        assert_eq!(real_hermes_e2e_root(None, Some("1"), some()), None);
        assert_eq!(real_hermes_e2e_root(Some("1"), None, some()), None);
        assert_eq!(real_hermes_e2e_root(Some("1"), Some("0"), some()), None);
        assert_eq!(real_hermes_e2e_root(Some("1"), Some("1"), None), None);
        assert_eq!(real_hermes_e2e_root(Some("1"), Some("1"), Some(PathBuf::from("relative"))), None);
        let empty = tempfile::tempdir().unwrap();
        assert_eq!(real_hermes_e2e_root(Some("1"), Some("1"), Some(empty.path().to_path_buf())), None);
    }

    #[test]
    fn installed_adapter_currency_ignores_windows_line_endings_only() {
        let expected = "def a():\n    return 1\n";
        assert!(installed_adapter_matches(expected, expected));
        assert!(installed_adapter_matches("def a():\r\n    return 1\r\n", expected));
        assert!(!installed_adapter_matches("def a():\r\n    return 2\r\n", expected));
        assert!(!installed_adapter_matches("def a():\n    return 1\n\n", expected));
    }

    #[test]
    fn every_python_adapter_names_the_qualified_hermes_release() {
        // One pin: moving HERMES_NATIVE_QUALIFIED_VERSION moves every adapter's gate with it.
        let marker = "HERMES_RELEASE = '";
        for (name, source) in [
            ("hermes_companion.py", HERMES_COMPANION_SOURCE),
            ("hermes_native_conversation.py", HERMES_NATIVE_CONVERSATION_SOURCE),
            ("hermes_voice.py", HERMES_VOICE_SOURCE),
            ("hermes_runtime_repair.py", HERMES_RUNTIME_REPAIR_SOURCE),
            ("hermes_device_state.py", include_str!("hermes_device_state.py")),
        ] {
            let start = source.find(marker).unwrap_or_else(|| panic!("{name} names no Hermes release")) + marker.len();
            let end = start + source[start..].find('\'').unwrap();
            assert_eq!(&source[start..end], HERMES_NATIVE_QUALIFIED_VERSION, "{name}");
        }
    }

    #[test]
    fn capability_preflight_checks_every_private_hermes_name_first() {
        let probe = hermes_capability_source().unwrap();
        let contract: serde_json::Value = serde_json::from_str(HERMES_PRIVATE_CONTRACT).unwrap();
        assert!(contract["imports"].as_array().is_some_and(|entries| !entries.is_empty()));
        assert!(contract["attributes"].as_array().is_some_and(|entries| !entries.is_empty()));
        let check = probe.find("_contract_check['report']").expect("the preflight runs the contract check");
        assert!(check < probe.find("resolve_toolset").unwrap(), "moved names are reported before other capabilities");
        assert!(probe.contains(&format!("{HERMES_NATIVE_QUALIFIED_VERSION:?}")));
        assert!(probe.contains(HERMES_CONTRACT_PROBLEMS_FILE));
    }

    #[test]
    fn capability_preflight_loads_its_probe_from_a_file_within_windows_argv_limits() {
        let _test = test_env_lock().lock().unwrap();
        let previous = env::var_os("ASSISTANT_HERMES_NATIVE_CONVERSATION_VERSION");
        env::set_var("ASSISTANT_HERMES_NATIVE_CONVERSATION_VERSION", "1");
        let probe = hermes_capability_source();
        if let Some(value) = previous { env::set_var("ASSISTANT_HERMES_NATIVE_CONVERSATION_VERSION", value); }
        else { env::remove_var("ASSISTANT_HERMES_NATIVE_CONVERSATION_VERSION"); }
        let probe = probe.unwrap();
        // CreateProcess rejects a command line over 32,767 UTF-16 units.
        assert!(probe.len() > 32_767, "the native adapter probe is expected to exceed inline argv limits");
        let directory = tempfile::tempdir().unwrap();
        let loader = python_inline_source(directory.path(), &probe).unwrap();
        assert!(loader.len() < 1024);
        assert!(!loader.contains("qualified_conversation"));
    }

    #[test]
    fn deterministic_e2e_reply_is_e2e_only() {
        assert_eq!(deterministic_e2e_reply("hello", false, None), None);
        assert_eq!(
            deterministic_e2e_reply("hello", true, None),
            Some("E2E Hermes received: hello".to_string()),
        );
        assert_eq!(
            deterministic_e2e_reply("hello", true, Some(" configured ")),
            Some("configured".to_string()),
        );
    }

    #[test]
    fn deterministic_memory_control_covers_list_correct_search_and_forget() {
        let _fixture = E2E_FIXTURE_OWNER.lock().unwrap();
        {
            let mut state = e2e_hermes_state().lock().unwrap();
            state.memories.clear();
            state.memory_seeded = false;
        }
        let listed = deterministic_e2e_memory_control(json!({
            "kind": "list",
            "limit": 20
        }))
        .unwrap();
        assert_eq!(listed["status"]["providerId"], "hermes.holographic");
        assert_eq!(listed["records"].as_array().unwrap().len(), 1);

        deterministic_e2e_memory_control(json!({
            "kind": "correct",
            "memoryId": "e2e-memory-1",
            "correction": "The deterministic color is calm indigo."
        }))
        .unwrap();
        let searched = deterministic_e2e_memory_control(json!({
            "kind": "search",
            "query": "calm indigo",
            "limit": 20
        }))
        .unwrap();
        assert_eq!(
            searched["records"][0]["summary"],
            "The deterministic color is calm indigo."
        );

        deterministic_e2e_memory_control(json!({
            "kind": "forget",
            "memoryId": "e2e-memory-1"
        }))
        .unwrap();
        let inspected = deterministic_e2e_memory_control(json!({
            "kind": "inspect",
            "memoryId": "e2e-memory-1"
        }))
        .unwrap();
        assert!(inspected["records"].as_array().unwrap().is_empty());
    }

    #[test]
    fn deterministic_management_supports_profiles_and_canonical_job_mutations() {
        let _fixture = E2E_FIXTURE_OWNER.lock().unwrap();
        *e2e_hermes_state().lock().unwrap() = E2eHermesState::default();
        let profiles =
            deterministic_e2e_management_request("GET", "/api/profiles", None, None, None).unwrap();
        assert_eq!(profiles["profiles"][0]["name"], "default");
        let created = deterministic_e2e_management_request(
            "POST",
            "/api/cron/jobs",
            Some("default"),
            Some(json!({ "name": "Briefing", "prompt": "Summarize", "schedule": "0 8 * * *" })),
            Some("job-migration:migration-1"),
        )
        .unwrap();
        let duplicate = deterministic_e2e_management_request(
            "POST",
            "/api/cron/jobs",
            Some("default"),
            Some(json!({ "name": "Briefing", "prompt": "Summarize", "schedule": "0 8 * * *" })),
            Some("job-migration:migration-1"),
        )
        .unwrap();
        assert_eq!(duplicate["id"], created["id"]);
        let job_id = created["id"].as_str().unwrap();
        let paused = deterministic_e2e_management_request(
            "POST",
            &format!("/api/cron/jobs/{job_id}/pause"),
            Some("default"),
            None,
            None,
        )
        .unwrap();
        assert_eq!(paused["enabled"], false);
        let listed = deterministic_e2e_management_request(
            "GET",
            "/api/cron/jobs",
            Some("default"),
            None,
            None,
        )
        .unwrap();
        assert_eq!(listed.as_array().unwrap().len(), 1);
    }

    #[test]
    fn only_a_refusal_that_submitted_nothing_discards_the_lost_turn() {
        // Captured from Hermes 0.23.5 after killing it in the middle of a reply.
        let refusal = |details: &str| json!({"code":-32603,"message":"Internal error","data":{"details":details}}).to_string();
        assert!(super::refused_for_lost_turn(&refusal("unknown_execution")));
        assert!(super::refused_for_lost_turn(&refusal("unknown_execution: do not resend accepted input; a turn in this session was lost when the gateway restarted and its outcome is unknown (nothing was submitted). Send `/discard 9b8be3ed99b143bda2b0cfff54697721` here (or `hermes sessions discard local-5644` in a terminal), then continue.")));
        // Hermes kept this input; asking again would run it twice.
        assert!(!super::refused_for_lost_turn(&refusal("unknown_execution: do not resend accepted input; a turn in this session was lost when the gateway restarted and its outcome is unknown (your input is accepted and kept). Send `/discard 9b8b` here, then continue.")));
        assert!(!super::refused_for_lost_turn(&refusal("provider unavailable")));
        assert!(!super::refused_for_lost_turn("Hermes ACP closed stdout."));
    }

    #[test]
    fn scoped_env_uses_managed_python_and_isolated_home() {
        let root = env::temp_dir().join("assistant-hermes-env-test");
        let app_bin_dir = root.join("bin");
        let tool_bin_dir = root.join("hermes").join("bin");
        let paths = HermesPaths {
            uv_path: app_bin_dir.join(executable_name("uv")),
            rg_path: app_bin_dir.join(executable_name("rg")),
            fabric_path: PathBuf::from(executable_name("fabric")),
            fabric_secret_dir: root.join("fabric-secrets"),
            fabric_database: root.join("fabric.sqlite"),
            app_bin_dir: app_bin_dir.clone(),
            python_install_dir: root.join("hermes").join("python"),
            tool_dir: root.join("hermes").join("tools"),
            tool_bin_dir: tool_bin_dir.clone(),
            cache_dir: root.join("hermes").join("cache"),
            hermes_home: root.join("hermes").join("home"),
            hermes_path: tool_bin_dir.join(executable_name("hermes")),
            hermes_acp_path: tool_bin_dir.join(executable_name("hermes-acp")),
            bundled_rg_candidates: Vec::new(),
        };
        let envs = scoped_env(&paths);
        assert!(envs
            .iter()
            .any(|(key, value)| key == "ASSISTANT_CTL_CALLER" && value == "agent"));
        assert!(envs
            .iter()
            .any(|(key, value)| key == "UV_PYTHON_PREFERENCE" && value == "only-managed"));
        assert!(envs.iter().any(|(key, value)| key == "HERMES_HOME"
            && value == &paths.hermes_home.display().to_string()));
        assert!(envs.iter().any(|(key, value)| key == "PATH"
            && value.starts_with(&format!(
                "{}{}{}",
                paths.tool_bin_dir.display(),
                path_delimiter(),
                paths.app_bin_dir.display()
            ))));
        let fallback = root.join("vendor-cli");
        let custom = root.join("custom-cli");
        let inherited = format!(
            "{}{}{}{}", custom.display(), path_delimiter(), custom.display(), path_delimiter(),
        );
        let value = hermes_tool_path(&paths, None, &inherited, [fallback.clone()]);
        let entries = value.split(path_delimiter()).collect::<Vec<_>>();
        assert_eq!(entries, vec![
            tool_bin_dir.to_str().unwrap(), app_bin_dir.to_str().unwrap(),
            custom.to_str().unwrap(), fallback.to_str().unwrap(),
        ]);
        assert_eq!(hermes_tool_path(&paths, None, "", []), format!(
            "{}{}{}", tool_bin_dir.display(), path_delimiter(), app_bin_dir.display(),
        ));
    }

    #[test]
    fn hermes_tool_path_includes_sibling_avatar_cli_dir_when_present() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let app_bin_dir = root.join("bin");
        let tool_bin_dir = root.join("hermes").join("bin");
        let exe_dir = root.join("app-bundle").join("MacOS");
        fs::create_dir_all(&exe_dir).unwrap();
        let fake_desktop_exe = exe_dir.join(executable_name("assistant-desktop"));
        fs::write(&fake_desktop_exe, "").unwrap();

        assert_eq!(avatar_cli_dir_for_exe(Some(&fake_desktop_exe)), None);

        let sibling_ctl = exe_dir.join(executable_name("avatar"));
        fs::write(&sibling_ctl, "").unwrap();
        let ctl_dir = avatar_cli_dir_for_exe(Some(&fake_desktop_exe)).unwrap();
        assert_eq!(ctl_dir, exe_dir);

        let paths = HermesPaths {
            uv_path: app_bin_dir.join(executable_name("uv")),
            rg_path: app_bin_dir.join(executable_name("rg")),
            fabric_path: PathBuf::from(executable_name("fabric")),
            fabric_secret_dir: root.join("fabric-secrets"),
            fabric_database: root.join("fabric.sqlite"),
            app_bin_dir: app_bin_dir.clone(),
            python_install_dir: root.join("hermes").join("python"),
            tool_dir: root.join("hermes").join("tools"),
            tool_bin_dir: tool_bin_dir.clone(),
            cache_dir: root.join("hermes").join("cache"),
            hermes_home: root.join("hermes").join("home"),
            hermes_path: tool_bin_dir.join(executable_name("hermes")),
            hermes_acp_path: tool_bin_dir.join(executable_name("hermes-acp")),
            bundled_rg_candidates: Vec::new(),
        };
        let custom = root.join("user-bin");
        let inherited = format!(
            "{}{}{}",
            custom.display(),
            path_delimiter(),
            exe_dir.display()
        );
        let value = hermes_tool_path(&paths, Some(ctl_dir), &inherited, []);
        let entries = value.split(path_delimiter()).collect::<Vec<_>>();
        assert_eq!(
            entries,
            vec![
                tool_bin_dir.to_str().unwrap(),
                app_bin_dir.to_str().unwrap(),
                exe_dir.to_str().unwrap(),
                custom.to_str().unwrap(),
            ]
        );
    }

    #[test]
    #[ignore = "requires an installed official release at ASSISTANT_TEST_HERMES_EXECUTABLE"]
    fn real_bundled_resources_preserve_hermes_profile_ownership() {
        let executable = PathBuf::from(env::var("ASSISTANT_TEST_HERMES_EXECUTABLE").unwrap())
            .canonicalize().unwrap();
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path();
        let tool_bin_dir = executable.parent().unwrap().to_path_buf();
        let mut paths = HermesPaths {
            uv_path: root.join("uv"), rg_path: root.join("rg"),
            fabric_path: root.join("fabric"), fabric_secret_dir: root.join("fabric-secrets"),
            fabric_database: root.join("fabric.sqlite"), app_bin_dir: root.join("bin"),
            python_install_dir: root.join("python"), tool_dir: root.join("tools"),
            tool_bin_dir: tool_bin_dir.clone(), cache_dir: root.join("cache"),
            hermes_home: root.join("profile"), hermes_path: executable,
            hermes_acp_path: tool_bin_dir.join(executable_name("hermes-acp")),
            bundled_rg_candidates: Vec::new(),
        };
        fs::create_dir_all(&paths.hermes_home).unwrap();
        fs::write(paths.hermes_home.join("SOUL.md"), "User identity sentinel\n").unwrap();
        let config = "skills:\n  auto_load: []\n";
        fs::write(paths.hermes_home.join("config.yaml"), config).unwrap();
        ensure_bundled_skills(&paths).unwrap();

        let probe = r#"
import json
from tools.skills_tool import skills_list, skill_view
names = ['codex-review-agent', 'opencode-rtl-aware-development', 'anthropic-frontend-design']
listing = json.loads(skills_list())
assert listing['success']
for name in names:
    result = json.loads(skill_view(name, preprocess=False))
    assert result['success'], (name, result)
    license_result = json.loads(skill_view(name, file_path='LICENSE' if name != 'anthropic-frontend-design' else 'LICENSE.txt', preprocess=False))
    assert license_result['success'], name
print(json.dumps({'skillCount': len(listing['skills']), 'loaded': names}))
"#;
        let output = crate::hidden_process::command(hermes_python_path(&paths))
            .args(["-I", "-c", probe]).envs(scoped_env(&paths))
            .env("HOME", root).current_dir(root).output().unwrap();
        assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
        let receipt: Value = serde_json::from_slice(&output.stdout).unwrap();
        assert!(receipt["skillCount"].as_u64().unwrap() >= 60);
        let skills = paths.hermes_home.join("skills/external-agent-resources");
        let modified = skills.join("codex-review-agent/SKILL.md");
        let customized = format!("{}\nUser customization sentinel\n", fs::read_to_string(&modified).unwrap());
        fs::write(&modified, &customized).unwrap();
        let deleted = skills.join("anthropic-frontend-design");
        fs::remove_dir_all(&deleted).unwrap();
        HERMES_SKILLS_READY.get().unwrap().lock().unwrap()
            .remove(&(paths.hermes_home.clone(), paths.tool_bin_dir.clone()));
        ensure_bundled_skills(&paths).unwrap();
        // A later official CLI sync uses the same combined source, so its
        // manifest continues remembering deliberate user deletions.
        let output = crate::hidden_process::command(hermes_python_path(&paths))
            .args(["-I", "-c", "from tools.skills_sync import sync_skills; sync_skills(quiet=True)"])
            .envs(scoped_env(&paths)).env("HOME", root).current_dir(root).output().unwrap();
        assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
        assert_eq!(fs::read_to_string(modified).unwrap(), customized);
        assert!(!deleted.exists());
        assert_eq!(fs::read_to_string(paths.hermes_home.join("SOUL.md")).unwrap(), "User identity sentinel\n");
        assert_eq!(fs::read_to_string(paths.hermes_home.join("config.yaml")).unwrap(), config);
        // Cache eviction must not defeat the per-process initialization cache
        // or resurrect skills deleted from the durable profile.
        fs::remove_dir_all(bundled_skill_source(&paths)).unwrap();
        ensure_bundled_skills(&paths).unwrap();
        assert_eq!(fs::read_to_string(skills.join("codex-review-agent/SKILL.md")).unwrap(), customized);
        assert!(!deleted.exists());
        paths.hermes_home = root.join("opted-out-profile");
        fs::create_dir_all(&paths.hermes_home).unwrap();
        fs::write(paths.hermes_home.join(".no-bundled-skills"), "").unwrap();
        ensure_bundled_skills(&paths).unwrap();
        assert!(!paths.hermes_home.join("skills/external-agent-resources").exists());
        eprintln!("real Hermes resource receipt: {receipt}; user edits, deletion, identity and opt-out preserved");
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_browser_detection_requires_an_executable_file() {
        use std::os::unix::fs::PermissionsExt;

        let directory = tempfile::tempdir().unwrap();
        let missing = directory.path().join("missing");
        let unreadable = directory.path().join("not-executable");
        let browser = directory.path().join("chrome");
        fs::write(&unreadable, b"browser").unwrap();
        fs::write(&browser, b"browser").unwrap();
        fs::set_permissions(&unreadable, fs::Permissions::from_mode(0o600)).unwrap();
        fs::set_permissions(&browser, fs::Permissions::from_mode(0o700)).unwrap();

        assert_eq!(
            first_executable([missing, unreadable, browser.clone()]),
            Some(browser)
        );
    }

    #[test]
    fn a_companion_session_epoch_retires_exactly_the_sessions_it_lists() {
        let dir = tempfile::tempdir().unwrap();
        assert!(retired_companion_sessions(dir.path()).is_empty());
        fs::write(dir.path().join(COMPANION_SESSION_EPOCH_FILE), "not json").unwrap();
        assert!(retired_companion_sessions(dir.path()).is_empty());
        fs::write(dir.path().join(COMPANION_SESSION_EPOCH_FILE),
            r#"{"epoch": 1, "retiredSessionIds": ["d3a3", "d3a3-tip", 7]}"#).unwrap();
        assert_eq!(retired_companion_sessions(dir.path()), ["d3a3", "d3a3-tip"]);
    }

    #[test]
    fn setup_failure_shows_only_the_companion_reason() {
        let dir = tempfile::tempdir().unwrap();
        let log = dir.path().join("setup-policy.log");
        fs::write(&log, "Traceback (most recent call last):\n  File \"<string>\", line 4\nhermes_companion.SetupPolicyError: The default profile was configured by a newer Hermes (schema 58; this release reads up to 57). Update Avatar; nothing was changed\n").unwrap();
        assert_eq!(setup_policy_reason(&log).as_deref(),
            Some("The default profile was configured by a newer Hermes (schema 58; this release reads up to 57). Update Avatar; nothing was changed."));
        fs::write(&log, "yaml.scanner.ScannerError: api_key: sk-secret\n").unwrap();
        assert_eq!(setup_policy_reason(&log), None);
    }

    fn versioned_skill(version: &str, body: &str) -> String {
        format!("---\nname: synthetic\nversion: {version}\n---\n{body}\n")
    }

    #[test]
    fn every_managed_skill_records_its_current_text_under_its_own_version() {
        for skill in MANAGED_ASSISTANT_SKILLS {
            let version = skill_version_text(skill.source)
                .unwrap_or_else(|| panic!("{}: add `version:` to its front matter", skill.name));
            let digest = normalized_skill_sha256(skill.source);
            let shipped: Vec<_> = skill.releases.iter().filter(|(release, _)| *release == version).collect();
            assert!(
                shipped.iter().any(|(_, sha)| *sha == digest),
                "{}: its text changed. Bump `version:` and add (\"<new version>\", \"{digest}\") to its releases",
                skill.name
            );
            assert_eq!(shipped.len(), 1, "{}: {version} already shipped with other text; bump `version:`", skill.name);
        }
    }

    #[test]
    fn a_skill_copy_is_replaced_unless_the_owner_changed_or_removed_it_at_this_version() {
        let source = versioned_skill("2.0.0", "new instructions");
        let old = versioned_skill("1.0.0", "old instructions");
        let newer = versioned_skill("3.0.0", "instructions from a newer build");
        let releases = [("2.0.0", normalized_skill_sha256(&source)), ("1.0.0", normalized_skill_sha256(&old))];
        let releases: Vec<(&str, &str)> = releases.iter().map(|(v, sha)| (*v, sha.as_str())).collect();
        let skill = ManagedAssistantSkill { name: "synthetic", source: &source, releases: &releases };
        let classify = |existing: Option<&str>, marker: Option<&str>| classify_skill_copy(existing, marker, &skill);

        assert_eq!(classify(None, None), SkillCopy::Missing);
        assert_eq!(classify(None, Some(&old)), SkillCopy::Deleted);
        assert_eq!(classify(Some(&source.replace('\n', "\r\n")), None), SkillCopy::Current);
        // Any text Avatar shipped, or last wrote here, follows this build, even a newer one.
        assert_eq!(classify(Some(&old.replace('\n', "\r\n")), None), SkillCopy::Managed);
        assert_eq!(classify(Some(&newer), Some(&newer)), SkillCopy::Managed);
        // An unrecorded draft or edit of an older or unversioned text cannot pin old instructions.
        assert_eq!(classify(Some(&versioned_skill("1.0.0", "edited")), Some(&old)), SkillCopy::StaleEdit);
        assert_eq!(classify(Some("notes without front matter"), None), SkillCopy::StaleEdit);
        // An edit made on this version or a newer one stays.
        assert_eq!(classify(Some(&versioned_skill("2.0.0", "edited")), Some(&source)), SkillCopy::LocalEdit);
        assert_eq!(classify(Some(&versioned_skill("10.0.0", "edited")), None), SkillCopy::LocalEdit);
        assert!(skill_version("---\nversion: 0.10.0\n---\n") > skill_version("---\nversion: 0.9.1\n---\n"));
    }

    #[test]
    fn managed_skills_heal_every_profile_and_keep_owner_choices() {
        let directory = tempfile::tempdir().unwrap();
        let home = directory.path();
        for profile in ["assistant-companion", "builder"] {
            fs::create_dir_all(home.join("profiles").join(profile)).unwrap();
        }
        // Hidden directories under profiles/ are not profiles.
        fs::create_dir_all(home.join("profiles/.staging")).unwrap();
        assert!(configure_assistant_skills(home, false).unwrap());
        assert!(!home.join("skills").exists(), "The setup check must be read-only");
        configure_assistant_skills(home, true).unwrap();
        assert!(!configure_assistant_skills(home, false).unwrap());
        assert!(!home.join("profiles/.staging/skills").exists());

        for skill in MANAGED_ASSISTANT_SKILLS {
            let version = skill_version_text(skill.source).unwrap();
            for target in [home.to_path_buf(), home.join("profiles/assistant-companion"), home.join("profiles/builder")] {
                let directory = target.join("skills").join(skill.name);
                let path = directory.join("SKILL.md");
                assert_eq!(fs::read_to_string(&path).unwrap(), skill.source);

                // A copy some build wrote without updating the marker, at an older version.
                let draft = format!("---\nname: {}\nversion: 0.0.1\n---\nan unrecorded draft\n", skill.name);
                fs::write(&path, &draft).unwrap();
                fs::write(directory.join(".assistant-managed-source"), "something older").unwrap();
                install_assistant_skill(&target, skill).unwrap();
                assert_eq!(fs::read_to_string(&path).unwrap(), skill.source);
                let kept: Vec<_> = fs::read_dir(&directory).unwrap().filter_map(|entry| {
                    let name = entry.unwrap().file_name().to_string_lossy().into_owned();
                    name.starts_with("SKILL.md.local-0.0.1-").then_some(name)
                }).collect();
                assert_eq!(kept.len(), 1, "{}", skill.name);
                assert_eq!(fs::read_to_string(directory.join(&kept[0])).unwrap(), draft);

                // An edit at this version stays.
                let edit = format!("---\nname: {}\nversion: {version}\n---\nmy instructions\n", skill.name);
                fs::write(&path, &edit).unwrap();
                install_assistant_skill(&target, skill).unwrap();
                assert_eq!(fs::read_to_string(&path).unwrap(), edit);
            }
        }
        // A deletion stays deleted.
        let deleted = home.join("profiles/builder/skills/assistant-discord-setup/SKILL.md");
        fs::remove_file(&deleted).unwrap();
        configure_assistant_skills(home, true).unwrap();
        assert!(!deleted.exists());

        let report = managed_skills_report(home).unwrap();
        let state = |profile: &str, skill: &str| report.iter()
            .find(|row| row["profile"] == profile && row["skill"] == skill).unwrap()["state"].clone();
        assert_eq!(state("builder", "assistant-discord-setup"), "deleted");
        assert_eq!(state("default", "assistant-self-config"), "local-edit");
        assert_eq!(report.len(), 3 * MANAGED_ASSISTANT_SKILLS.len());

        // Reset restores this build's text everywhere and keeps each edit beside it.
        assert!(reset_managed_skills(home, Some("not-managed")).is_err());
        let reset = reset_managed_skills(home, Some("assistant-discord-setup")).unwrap();
        assert_eq!(reset.len(), 3);
        assert_eq!(fs::read_to_string(&deleted).unwrap(), ASSISTANT_DISCORD_SETUP_SKILL);
        reset_managed_skills(home, None).unwrap();
        assert!(managed_skills_report(home).unwrap().iter().all(|row| row["state"] == "current"));
        assert!(reset_managed_skills(home, None).unwrap().is_empty());
    }

    #[test]
    #[ignore = "requires an installed official release at ASSISTANT_TEST_HERMES_EXECUTABLE; disposable profiles only"]
    fn real_existing_team_setup_refreshes_managed_skills() {
        let _test = test_env_lock().lock().unwrap();
        let executable = PathBuf::from(env::var("ASSISTANT_TEST_HERMES_EXECUTABLE").unwrap())
            .canonicalize().unwrap();
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path();
        let bin = executable.parent().unwrap().to_path_buf();
        let paths = HermesPaths {
            uv_path: root.join("uv"), rg_path: root.join("rg"),
            fabric_path: root.join("fabric"), fabric_secret_dir: root.join("secrets"),
            fabric_database: root.join("fabric.sqlite"), app_bin_dir: root.join("bin"),
            python_install_dir: root.join("python"), tool_dir: root.join("tools"),
            tool_bin_dir: bin.clone(), cache_dir: root.join("cache"),
            hermes_home: root.join("home"), hermes_path: executable,
            hermes_acp_path: bin.join(executable_name("hermes-acp")),
            bundled_rg_candidates: Vec::new(),
        };
        fs::create_dir_all(&paths.hermes_home).unwrap();
        fs::write(paths.hermes_home.join("config.yaml"),
            "model:\n  provider: ollama\n  default: fixture-model\n").unwrap();
        fs::write(paths.hermes_home.join("SOUL.md"), "Keep my existing identity.").unwrap();
        write_provider_config(&paths, None).unwrap();
        setup_profiles_at(&paths, "fixture-model", false).unwrap();
        assert!(!setup_profile_policy_at(&paths, false).unwrap());
        // Existing installations have no Discord setup skill yet. A team
        // binding must not bypass the managed skill installation fence.
        fs::remove_dir_all(paths.hermes_home.join("skills/assistant-discord-setup")).unwrap();

        let skill = paths.hermes_home.join("skills/assistant-hermes-scheduled-work");
        fs::write(skill.join("SKILL.md"), "Old managed scheduling guidance").unwrap();
        fs::write(skill.join(".assistant-managed-source"), "Old managed scheduling guidance").unwrap();
        // Modern model assignments skip provider seeding. The real existing-
        // profile setup path must still discover and apply the skill upgrade.
        fs::write(paths.hermes_home.join("runtime/assistant-team.json"), "{}").unwrap();
        let protected = ["config.yaml", "SOUL.md", "profiles/assistant-companion/config.yaml",
            "profiles/assistant-companion/SOUL.md", "runtime/assistant-companion.json", "runtime/assistant-team.json"]
            .map(|name| { let path = paths.hermes_home.join(name); let bytes = fs::read(&path).unwrap(); (path, bytes) });
        write_provider_config(&paths, Some("must-not-reassign")).unwrap();
        assert!(setup_profile_policy_at(&paths, false).unwrap());
        assert_eq!(fs::read_to_string(skill.join("SKILL.md")).unwrap(), "Old managed scheduling guidance");
        setup_profiles_at(&paths, "must-not-reassign", false).unwrap();
        assert_eq!(fs::read_to_string(skill.join("SKILL.md")).unwrap(), ASSISTANT_SCHEDULED_WORK_SKILL);
        assert!(!setup_profile_policy_at(&paths, false).unwrap());
        for (path, bytes) in protected { assert_eq!(fs::read(path).unwrap(), bytes); }
        // Hermes must actually render the upgraded worker skill, not merely
        // leave new instructions on disk where the agent never sees them.
        let probe = "from agent.skill_commands import build_auto_load_prompt\ntext,loaded,missing=build_auto_load_prompt()\nassert 'assistant-hermes-scheduled-work' in loaded, (loaded,missing)\nassert 'bot-chat:assistant-companion' in text\nprint('SCHEDULED_CHAT_GUIDANCE_LOADED')";
        let (ok, output) = probe_hermes_script(&paths, probe, &[], StdDuration::from_secs(30), &scoped_env(&paths), None).unwrap();
        assert!(ok && output.contains("SCHEDULED_CHAT_GUIDANCE_LOADED"), "Hermes did not load the migrated skill");
        // Load on demand through Hermes, without adding the full setup guide
        // to every unrelated inference or changing user auto_load selections.
        let probe = "import json\nfrom tools.skills_tool import skill_view\nr=json.loads(skill_view(name='assistant-discord-setup', preprocess=False))\nassert r.get('success'), r\nassert 'Save and enable Discord' in r['content']\nprint('DISCORD_SETUP_SKILL_LOADED')";
        let (ok, output) = probe_hermes_script(&paths, probe, &[], StdDuration::from_secs(30), &scoped_env(&paths), None).unwrap();
        assert!(ok && output.contains("DISCORD_SETUP_SKILL_LOADED"), "Hermes did not load the new setup skill: {output}");
    }

    #[test]
    fn provider_config_uses_selected_model_and_keeps_keys_out_of_home() {
        let _guard = test_env_lock().lock().unwrap();
        let root = env::temp_dir().join("assistant-hermes-provider-config-test");
        let _ = fs::remove_dir_all(&root);
        let app_bin_dir = root.join("bin");
        let tool_bin_dir = root.join("hermes").join("bin");
        let paths = HermesPaths {
            uv_path: app_bin_dir.join(executable_name("uv")),
            rg_path: app_bin_dir.join(executable_name("rg")),
            fabric_path: PathBuf::from(executable_name("fabric")),
            fabric_secret_dir: root.join("fabric-secrets"),
            fabric_database: root.join("fabric.sqlite"),
            app_bin_dir,
            python_install_dir: root.join("hermes").join("python"),
            tool_dir: root.join("hermes").join("tools"),
            tool_bin_dir: tool_bin_dir.clone(),
            cache_dir: root.join("hermes").join("cache"),
            hermes_home: root.join("hermes").join("home"),
            hermes_path: tool_bin_dir.join(executable_name("hermes")),
            hermes_acp_path: tool_bin_dir.join(executable_name("hermes-acp")),
            bundled_rg_candidates: Vec::new(),
        };

        env::set_var("HERMES_INFERENCE_PROVIDER", "ollama");
        env::set_var("HERMES_BASE_URL", "http://127.0.0.1:11434");
        env::set_var("HERMES_API_KEY_ENV", "ASSISTANT_TEST_HERMES_KEY");
        env::set_var("ASSISTANT_TEST_HERMES_KEY", "sk-test-hermes");
        env::set_var("HERMES_CONTEXT_LENGTH", "131072");
        write_provider_config(&paths, Some("qwen3.5:9b")).unwrap();

        let config = fs::read_to_string(paths.hermes_home.join("config.yaml")).unwrap();
        assert!(config.contains("\"default\": \"qwen3.5:9b\""));
        assert!(config.contains("\"provider\": \"custom\""));
        assert!(config.contains("\"base_url\": \"http://127.0.0.1:11434/v1\""));
        assert!(config.contains("\"title_generation\""));
        assert!(config.contains("\"enabled\": false"));
        assert!(config.contains("\"context_length\": 131072"));
        assert!(config.contains(&format!("\"ollama_num_ctx\": {HERMES_MIN_CONTEXT_LENGTH}")));
        assert!(config.contains("\"memory\""));
        assert!(config.contains("\"provider\": \"holographic\""));
        assert!(config.contains("\"auto_extract\": false"));
        assert!(config.contains("\"hermes-memory-store\""));
        assert!(config.contains("\"computer_use\""));
        let parsed: Value = serde_json::from_str(&config).unwrap();
        assert_eq!(parsed["agent"]["reasoning_effort"], "high");
        assert_eq!(parsed["auxiliary"]["vision"]["model"], "qwen3.5:0.8b");
        assert_eq!(parsed["auxiliary"]["vision"]["reasoning_effort"], "none");
        assert_eq!(
            parsed["tools"]["tool_search"]["defer"],
            json!(ASSISTANT_HERMES_DEFERRED_TOOLS)
        );
        assert!(config.contains("\"auto_load\": ["));
        assert!(config.contains("\"assistant-rich-presentation\""));
        assert!(config.contains("\"assistant-hermes-scheduled-work\""));
        assert!(!config.contains("sk-test-hermes"));
        let presentation_skill = paths
            .hermes_home
            .join("skills/assistant-rich-presentation/SKILL.md");
        assert!(fs::read_to_string(&presentation_skill)
            .unwrap()
            .contains("assistant-filter-table"));
        assert!(fs::read_to_string(&presentation_skill)
            .unwrap()
            .contains("assistant-fine-tune"));
        // An owner's edit at the current skill version survives setup. (An edit
        // without the version front matter is outdated and is replaced, with a
        // backup; see the classify_skill_copy test.)
        let edited = fs::read_to_string(&presentation_skill)
            .unwrap()
            .replacen("# Avatar rich presentation", "# Avatar rich presentation\n\nOwner note: keep tables short.", 1);
        assert!(edited.contains("Owner note"));
        fs::write(&presentation_skill, &edited).unwrap();

        env::remove_var("HERMES_CONTEXT_LENGTH");
        write_provider_config(&paths, Some("qwen3.5:9b")).unwrap();
        assert_eq!(fs::read_to_string(&presentation_skill).unwrap(), edited);
        let config = fs::read_to_string(paths.hermes_home.join("config.yaml")).unwrap();
        assert!(config.contains("\"context_length\": 131072"));
        assert!(config.contains(&format!("\"ollama_num_ctx\": {HERMES_MIN_CONTEXT_LENGTH}")));

        let config_path = paths.hermes_home.join("config.yaml");
        fs::write(
            &config_path,
            "model:\n  default: previous-model\n  context_length: 98304\nplatform_toolsets:\n  acp: [hermes-acp, skills]\nskills:\n  auto_load: [my-local-skill]\nagent:\n  disabled_toolsets: [computer_use]\nmcp_servers:\n  local-files:\n    command: local-mcp\ncustom_section:\n  nested: preserved\n",
        )
        .unwrap();
        write_provider_config(&paths, Some("qwen3.5:9b")).unwrap();
        let merged: Value =
            serde_yaml::from_str(&fs::read_to_string(&config_path).unwrap()).unwrap();
        assert_eq!(merged["model"]["default"], "qwen3.5:9b");
        assert_eq!(merged["model"]["context_length"], 98304);
        assert_eq!(
            merged["platform_toolsets"]["acp"],
            json!(["hermes-acp", "skills"])
        );
        assert_eq!(
            merged["agent"]["disabled_toolsets"],
            json!(["computer_use"])
        );
        assert_eq!(merged["mcp_servers"]["local-files"]["command"], "local-mcp");
        assert!(merged["agent"]["reasoning_effort"].is_null(), "existing native defaults must remain implicit");
        assert_eq!(merged["skills"]["auto_load"], json!(["my-local-skill"]));
        assert_eq!(merged["custom_section"]["nested"], "preserved");
        assert_eq!(merged["memory"]["provider"], "holographic");
        assert!(merged["tools"]["tool_search"].is_null());
        assert!(merged["auxiliary"]["vision"].is_null());

        // A Hermes-managed binding must survive later starts without the
        // Ollama endpoint, window overrides or model that would replace it.
        fs::write(
            &config_path,
            "model:\n  provider: llamacpp\n  default: managed-model\n  api_mode: chat_completions\n",
        )
        .unwrap();
        write_provider_config(&paths, Some("qwen3.5:9b")).unwrap();
        let managed: Value =
            serde_yaml::from_str(&fs::read_to_string(&config_path).unwrap()).unwrap();
        assert_eq!(
            managed["model"],
            json!({"provider": "llamacpp", "default": "managed-model", "api_mode": "chat_completions"})
        );
        assert_eq!(managed["memory"]["provider"], "holographic");

        let invalid = "model: [unterminated";
        fs::write(&config_path, invalid).unwrap();
        assert!(write_provider_config(&paths, Some("qwen3.5:9b")).is_err());
        assert_eq!(fs::read_to_string(&config_path).unwrap(), invalid);
        let invalid_model = "model: a-scalar\n";
        fs::write(&config_path, invalid_model).unwrap();
        assert!(write_provider_config(&paths, Some("qwen3.5:9b")).is_err());
        assert_eq!(fs::read_to_string(&config_path).unwrap(), invalid_model);

        let envs = provider_env();
        assert!(envs
            .iter()
            .any(|(key, value)| key == "HERMES_INFERENCE_PROVIDER" && value == "custom"));
        assert!(envs
            .iter()
            .any(|(key, value)| key == "OPENAI_API_KEY" && value == "sk-test-hermes"));

        env::remove_var("HERMES_INFERENCE_PROVIDER");
        env::remove_var("HERMES_BASE_URL");
        env::remove_var("HERMES_API_KEY_ENV");
        env::remove_var("ASSISTANT_TEST_HERMES_KEY");
        env::remove_var("HERMES_CONTEXT_LENGTH");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn keeps_computer_use_eager_only_in_assistant_managed_hermes_config() {
        let mut generated = json!({
            "platform_toolsets": {"acp": ASSISTANT_ACP_TOOLSETS},
            "memory": {"provider": "holographic"},
            "plugins": {"hermes-memory-store": {"db_path": "$HERMES_HOME/memory_store.db"}}
        });
        let original = serde_json::to_string_pretty(&generated).unwrap();
        configure_managed_computer_use_visibility(Some(&original), &mut generated);
        assert_eq!(
            generated["tools"]["tool_search"]["defer"],
            json!(ASSISTANT_HERMES_DEFERRED_TOOLS)
        );
        assert!(!ASSISTANT_HERMES_DEFERRED_TOOLS.contains(&"computer_use"));

        let mut custom_search = json!({
            "platform_toolsets": {"acp": ASSISTANT_ACP_TOOLSETS},
            "memory": {"provider": "holographic"},
            "plugins": {"hermes-memory-store": {"db_path": "$HERMES_HOME/memory_store.db"}},
            "tools": {"tool_search": {"defer": ["computer_use"]}}
        });
        let original = serde_json::to_string_pretty(&custom_search).unwrap();
        configure_managed_computer_use_visibility(Some(&original), &mut custom_search);
        assert_eq!(
            custom_search["tools"]["tool_search"]["defer"],
            json!(["computer_use"])
        );

        let mut hand_edited = json!({
            "platform_toolsets": {"acp": ["hermes-acp", "skills"]},
            "memory": {"provider": "holographic"},
            "plugins": {"hermes-memory-store": {"db_path": "$HERMES_HOME/memory_store.db"}}
        });
        let original = serde_json::to_string_pretty(&hand_edited).unwrap();
        configure_managed_computer_use_visibility(Some(&original), &mut hand_edited);
        assert!(hand_edited["tools"]["tool_search"].is_null());
    }

    #[test]
    fn local_vision_default_preserves_chat_model_and_custom_configuration() {
        let managed = json!({
            "model": {"provider": "custom", "default": "granite4:3b", "base_url": "http://127.0.0.1:11434/v1"},
            "platform_toolsets": {"acp": ASSISTANT_ACP_TOOLSETS},
            "memory": {"provider": "holographic"},
            "plugins": {"hermes-memory-store": {"db_path": "$HERMES_HOME/memory_store.db"}},
            "auxiliary": {"title_generation": {"enabled": false}}
        });
        let mut config = managed.clone();
        let original = serde_json::to_string(&config).unwrap();
        configure_managed_local_vision(Some(&original), &mut config, "ollama", "http://127.0.0.1:11434/v1");
        assert_eq!(config["model"], managed["model"]);
        assert_eq!(config["auxiliary"]["vision"]["model"], "qwen3.5:0.8b");
        assert_eq!(config["auxiliary"]["vision"]["api_key"], "");
        assert_eq!(config["auxiliary"]["vision"]["reasoning_effort"], "none");
        assert_eq!(config["auxiliary"]["title_generation"]["enabled"], false);

        for explicit in [json!(null), json!({}), json!({"provider": "auto"}), json!({"enabled": false}), json!({"model": "my-model", "api_key": "user-key"})] {
            let mut config = managed.clone();
            config["auxiliary"]["vision"] = explicit;
            let before = config.clone();
            let original = serde_json::to_string(&config).unwrap();
            configure_managed_local_vision(Some(&original), &mut config, "ollama", "http://127.0.0.1:11434/v1");
            assert_eq!(config, before);
        }

        let mut config = managed.clone();
        configure_managed_local_vision(Some("model:\n  provider: custom\n"), &mut config, "ollama", "http://127.0.0.1:11434/v1");
        assert_eq!(config, managed);
        for provider in ["llamacpp", "lmstudio", "openai", "custom"] {
            let mut config = managed.clone();
            configure_managed_local_vision(Some(&original), &mut config, provider, "http://127.0.0.1:11434/v1");
            assert_eq!(config, managed);
        }
        for endpoint in ["https://example.com/v1", "http://localhost:1234/v1", "http://127.0.0.1:11434/other", "http://user:secret@localhost:11434/v1", "http://localhost:11434/v1?key=value"] {
            let mut config = managed.clone();
            config["model"]["base_url"] = json!(endpoint);
            let before = config.clone();
            let original = serde_json::to_string(&config).unwrap();
            configure_managed_local_vision(Some(&original), &mut config, "ollama", endpoint);
            assert_eq!(config, before);
        }
        for auxiliary in [json!(null), json!("custom"), json!([])] {
            let mut config = managed.clone();
            config["auxiliary"] = auxiliary;
            let before = config.clone();
            let original = serde_json::to_string(&config).unwrap();
            configure_managed_local_vision(Some(&original), &mut config, "ollama", "http://127.0.0.1:11434/v1");
            assert_eq!(config, before);
        }
        let mut fresh = json!({});
        configure_managed_local_vision(None, &mut fresh, "ollama", "http://localhost:11434/v1");
        assert_eq!(fresh["auxiliary"]["vision"]["base_url"], "http://localhost:11434/v1");
    }

    #[test]
    fn upgrades_only_assistant_generated_acp_toolsets() {
        let mut generated = json!({
            "platform_toolsets": {"acp": ["hermes-acp", "computer_use"]},
            "memory": {"provider": "holographic"},
            "plugins": {"hermes-memory-store": {"db_path": "$HERMES_HOME/memory_store.db"}}
        });
        let original = serde_json::to_string_pretty(&generated).unwrap();
        migrate_assistant_acp_toolsets(&original, &mut generated);
        assert_eq!(
            generated["platform_toolsets"]["acp"],
            json!(ASSISTANT_ACP_TOOLSETS)
        );

        let mut custom = json!({
            "platform_toolsets": {"acp": ["hermes-acp", "skills"]},
            "memory": {"provider": "holographic"},
            "plugins": {"hermes-memory-store": {"db_path": "$HERMES_HOME/memory_store.db"}}
        });
        let original = serde_json::to_string_pretty(&custom).unwrap();
        migrate_assistant_acp_toolsets(&original, &mut custom);
        assert_eq!(
            custom["platform_toolsets"]["acp"],
            json!(["hermes-acp", "skills"])
        );

        let mut yaml = json!({
            "platform_toolsets": {"acp": ["hermes-acp", "computer_use"]},
            "memory": {"provider": "holographic"},
            "plugins": {"hermes-memory-store": {"db_path": "$HERMES_HOME/memory_store.db"}}
        });
        migrate_assistant_acp_toolsets(
            "platform_toolsets:\n  acp: [hermes-acp, computer_use]\n",
            &mut yaml,
        );
        assert_eq!(
            yaml["platform_toolsets"]["acp"],
            json!(["hermes-acp", "computer_use"])
        );
    }

    #[test]
    fn upgrades_only_assistant_generated_auto_loaded_skills() {
        let mut generated = json!({
            "skills": {"auto_load": ["assistant-rich-presentation"]},
            "memory": {"provider": "holographic"},
            "plugins": {"hermes-memory-store": {"db_path": "$HERMES_HOME/memory_store.db"}},
            "auxiliary": {"title_generation": {"enabled": false}}
        });
        let original = serde_json::to_string_pretty(&generated).unwrap();
        migrate_assistant_auto_loaded_skills(&original, &mut generated);
        assert_eq!(
            generated["skills"]["auto_load"],
            json!([
                "assistant-rich-presentation",
                "assistant-hermes-scheduled-work"
            ])
        );

        let mut custom = generated.clone();
        custom["skills"]["auto_load"] = json!(["my-local-skill"]);
        let original = serde_json::to_string_pretty(&custom).unwrap();
        migrate_assistant_auto_loaded_skills(&original, &mut custom);
        assert_eq!(custom["skills"]["auto_load"], json!(["my-local-skill"]));

        let mut yaml = generated.clone();
        yaml["skills"]["auto_load"] = json!(["assistant-rich-presentation"]);
        migrate_assistant_auto_loaded_skills(
            "skills:\n  auto_load: [assistant-rich-presentation]\n",
            &mut yaml,
        );
        assert_eq!(
            yaml["skills"]["auto_load"],
            json!(["assistant-rich-presentation"])
        );
    }

    #[test]
    fn scoped_dirs_copy_bundled_rg_into_app_bin() {
        let root = env::temp_dir().join("assistant-hermes-rg-sidecar-test");
        let _ = fs::remove_dir_all(&root);
        let resource = root
            .join("resource")
            .join(sidecar_file_name("binaries/rg", target_triple()));
        fs::create_dir_all(resource.parent().unwrap()).unwrap();
        fs::write(&resource, "rg").unwrap();
        let app_bin_dir = root.join("bin");
        let tool_bin_dir = root.join("hermes").join("bin");
        let paths = HermesPaths {
            uv_path: app_bin_dir.join(executable_name("uv")),
            rg_path: app_bin_dir.join(executable_name("rg")),
            fabric_path: PathBuf::from(executable_name("fabric")),
            fabric_secret_dir: root.join("fabric-secrets"),
            fabric_database: root.join("fabric.sqlite"),
            app_bin_dir,
            python_install_dir: root.join("hermes").join("python"),
            tool_dir: root.join("hermes").join("tools"),
            tool_bin_dir: tool_bin_dir.clone(),
            cache_dir: root.join("hermes").join("cache"),
            hermes_home: root.join("hermes").join("home"),
            hermes_path: tool_bin_dir.join(executable_name("hermes")),
            hermes_acp_path: tool_bin_dir.join(executable_name("hermes-acp")),
            bundled_rg_candidates: vec![resource],
        };

        create_scoped_dirs(&paths).unwrap();

        assert!(paths.rg_path.exists());
        assert_eq!(fs::read_to_string(&paths.rg_path).unwrap(), "rg");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn exe_dir_candidates_cover_plain_and_triple_suffixed_sidecars() {
        let exe_dir = env::current_exe().unwrap().parent().unwrap().to_path_buf();
        assert_eq!(
            exe_dir_sidecar_candidates("uv"),
            vec![
                exe_dir.join(executable_name("uv")),
                exe_dir.join(sidecar_file_name("uv", target_triple())),
            ],
        );
    }

    #[test]
    fn uv_resolution_prefers_explicit_then_app_data_then_bundled_sidecar() {
        let root = env::temp_dir().join("assistant-hermes-uv-resolution-test");
        let _ = fs::remove_dir_all(&root);
        let app_data_uv = root
            .join("app-data")
            .join("bin")
            .join(executable_name("uv"));
        let bundled_uv = root
            .join("resource")
            .join(sidecar_file_name("binaries/uv", target_triple()));

        assert_eq!(
            choose_uv_path(
                Some(" /custom/uv "),
                app_data_uv.clone(),
                &[bundled_uv.clone()]
            ),
            PathBuf::from("/custom/uv"),
        );
        assert_eq!(
            choose_uv_path(None, app_data_uv.clone(), &[bundled_uv.clone()]),
            app_data_uv,
        );

        fs::create_dir_all(bundled_uv.parent().unwrap()).unwrap();
        fs::write(&bundled_uv, "").unwrap();
        let app_data_uv = root
            .join("app-data")
            .join("bin")
            .join(executable_name("uv"));
        assert_eq!(
            choose_uv_path(None, app_data_uv.clone(), &[bundled_uv.clone()]),
            bundled_uv,
        );

        fs::create_dir_all(app_data_uv.parent().unwrap()).unwrap();
        fs::write(&app_data_uv, "").unwrap();
        assert_eq!(
            choose_uv_path(None, app_data_uv.clone(), &[bundled_uv]),
            app_data_uv,
        );
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn bot_mode_profile_home_tags_profile_yaml() {
        use super::*;
        let dir = tempfile::tempdir().unwrap();
        let research = dir.path().join("research");
        fs::create_dir_all(&research).unwrap();
        fs::write(
            research.join("profile.yaml"),
            "display_name: Research\ndescription: Reads sources.\n",
        )
        .unwrap();
        ensure_bot_mode_profile_home(&research, "research");
        let meta = fs::read_to_string(research.join("profile.yaml")).unwrap();
        assert!(meta.contains("hermes-bots"));
        assert!(meta.contains("title: Research"));
    }

    #[test]
    fn bot_mode_dm_dispatch_parses_single_and_fanout_acp_tool_updates() {
        use super::*;
        let delivery = "a".repeat(64);
        let update = json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": "tc-1",
            "status": "completed",
            "rawOutput": {"avatarBotDeliveries":[{"status":"queued", "delivery_id":delivery, "avatar_profile_id":"assistant-researcher"}]}
        });
        let single = parse_bot_mode_dm_dispatch(
            "bot-chat-1",
            "run-1",
            "message_agent",
            Some(&json!({"target": "@research", "message": "Research 3D Gaussian Splatting."})),
            &update,
        );
        assert_eq!(single.len(), 1);
        assert_eq!(single[0].profile_id, "assistant-researcher");
        assert_eq!(single[0].delivery_id, delivery);
        assert_eq!(single[0].session_id, format!("bot-dm:assistant-researcher:{delivery}"));
        assert_eq!(single[0].source_session_id, "profile/assistant-companion/bot-chat-1");

        let second_delivery = "c".repeat(32);
        let update = json!({"status":"completed", "rawOutput":{"avatarBotDeliveries":[
            {"status":"queued", "delivery_id":delivery, "avatar_profile_id":"assistant-researcher"},
            {"status":"claimed", "delivery_id":second_delivery, "avatar_profile_id":"default"},
            {"status":"failed", "to":"Unavailable", "error":"Not sent"}
        ]}});
        let fanout = parse_bot_mode_dm_dispatch(
            "bot-chat-1",
            "run-2",
            "message_agent",
            Some(&json!({"target": "research, hermes, ../evil", "message": "Compare papers and code."})),
            &update,
        );
        assert_eq!(fanout.len(), 2);
        assert_eq!(fanout[0].profile_id, "assistant-researcher");
        assert_eq!(fanout[0].delivery_id, delivery);
        assert_eq!(fanout[1].profile_id, "default");
        assert_eq!(fanout[1].delivery_id, second_delivery);
        assert!(parse_bot_mode_dm_dispatch("bot-chat-1", "run-2", "read_file", None, &update).is_empty());
    }

    #[test]
    fn companion_turn_running_reads_only_a_started_hermes_admission() {
        let home = tempfile::tempdir().unwrap();
        assert!(!companion_turn_running(home.path()), "no store is no running turn");
        let profile = home.path().join("profiles").join(COMPANION_PROFILE);
        fs::create_dir_all(&profile).unwrap();
        let store = rusqlite::Connection::open(profile.join("state.db")).unwrap();
        store.execute_batch("CREATE TABLE session_admissions (seq INTEGER PRIMARY KEY, status TEXT NOT NULL);
            INSERT INTO session_admissions (status) VALUES ('terminal'), ('queued');").unwrap();
        assert!(!companion_turn_running(home.path()));
        store.execute("INSERT INTO session_admissions (status) VALUES ('started')", []).unwrap();
        assert!(companion_turn_running(home.path()));
    }

    #[test]
    fn bot_mode_wakeback_does_not_settle_a_worker_without_its_receipt() {
        use super::*;
        let mut tracker = BotModeWakebackTracker::default();
        let home = tempfile::tempdir().unwrap();
        let delivery = "b".repeat(64);
        let other_delivery = "e".repeat(32);
        for (profile, id) in [("research", &delivery), ("coding", &other_delivery)] {
            tracker.record_dispatch(BotModeDispatch {
                profile_id: profile.into(),
                delivery_id: id.clone(),
                session_id: format!("bot-dm:{profile}:{id}"),
                source_session_id: "profile/assistant-companion/bot-chat-1".into(),
                source_run_id: "run-1".into(),
                brief: "Research 3D Gaussian Splatting.".into(),
            });
        }
        let write_receipt = |profile: &str, name: &str, id: &str, status: &str, reply: &str| {
            let profile_home = home.path().join("profiles").join(profile);
            let mailbox = profile_home.join("runtime/bot_live_delivery");
            fs::create_dir_all(&mailbox).unwrap();
            fs::write(mailbox.join(format!("{name}.json")), json!({
                "delivery_id":id,"status":status,"reply":reply,"profile_home":profile_home,
                "admission_id":"fixture-admission","session_id":"fixture-session","principal_id":"fixture-principal",
            }).to_string()).unwrap();
        };
        write_receipt("research", &delivery, &delivery, "claimed", "");
        write_receipt("coding", &other_delivery, &delivery, "settled", "wrong delivery");
        let t0 = Instant::now();
        assert!(tracker.push_idle_chunk("bot-chat-1", Some("msg-1"), "3D Gaussian Splatting ", t0).is_empty());
        assert!(tracker.push_idle_chunk("bot-chat-1", Some("msg-1"), "renders in real time.", t0).is_empty());
        assert!(tracker.flush_if_settled(t0 + StdDuration::from_millis(500), StdDuration::from_millis(1200), false).is_empty());
        // A local model can pause for minutes mid-reply; the turn Hermes still runs stays one message.
        assert!(tracker.flush_if_settled(t0 + StdDuration::from_secs(200), StdDuration::from_millis(1200), true).is_empty());

        let events = tracker.flush_if_settled(t0 + StdDuration::from_secs(200), StdDuration::from_millis(1200), false);
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].kind, "background_completion");
        assert_eq!(events[0].session_id, "profile/assistant-companion/bot-chat-1");
        assert_eq!(events[0].payload.get("noticeId").and_then(Value::as_str), Some("bot_chat_result"));
        assert_eq!(events[0].payload.pointer("/chatResult/conversationId").and_then(Value::as_str), Some("assistant-companion"));
        assert_eq!(events[0].payload.get("text").and_then(Value::as_str), Some("3D Gaussian Splatting renders in real time."));
        assert!(tracker.observe_worker_receipts(home.path()).is_empty());

        write_receipt("research", &delivery, &delivery, "settled", "Research result");
        let events = tracker.observe_worker_receipts(home.path());
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].request_id, format!("bot:{delivery}"));
        assert_eq!(events[0].payload["turn"]["status"], "settled");
        assert_eq!(events[0].text.as_deref(), Some("Research result"));

        write_receipt("coding", &other_delivery, &other_delivery, "failed", "private diagnostic");
        let events = tracker.observe_worker_receipts(home.path());
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].request_id, format!("bot:{other_delivery}"));
        assert_eq!(events[0].payload["turn"]["status"], "failed");
        assert!(events[0].text.is_none());
        assert!(tracker.observe_worker_receipts(home.path()).is_empty());
    }

    #[test]
    fn windows_pm_staging_rename_winerror_5_is_formatted_clearly() {
        let traceback = "\
Traceback (most recent call last):
  File \"C:\\Users\\example\\hermes\\pm\\store.py\", line 214, in flatten_single_dir
    retry_held(os.replace, child, target)
PermissionError: [WinError 5] Access is denied: 'C:\\Users\\example\\.hermes-runtime\\.staging-8f12a\\tree\\python\\Lib' -> 'C:\\Users\\example\\.hermes-runtime\\.staging-8f12a\\tree\\Lib'
python: install failed: [WinError 5] Access is denied
";
        let formatted = format_hermes_runtime_repair_error(traceback, "exit code: 1");
        assert!(formatted.contains("[WinError 5] Access is denied"));
        assert!(formatted.contains("Windows Defender") || formatted.contains("indexer"));
        assert!(formatted.contains("Retrying the install is safe"));
        assert!(!formatted.contains("Traceback (most recent call last):"));

        let single_line = "python: install failed: [WinError 5] Access is denied renaming .hermes-runtime/.staging-1234/tree/python/Lib -> tree/Lib";
        assert!(format_transient_windows_pm_staging_rename_error(single_line).is_some());

        let unrelated_acl = "PermissionError: [WinError 5] Access is denied: 'C:\\Program Files\\locked\\file'";
        assert!(format_transient_windows_pm_staging_rename_error(unrelated_acl).is_none());
        assert_eq!(
            format_hermes_runtime_repair_error(unrelated_acl, "exit code: 1"),
            unrelated_acl
        );

        assert_eq!(
            format_hermes_runtime_repair_error("", "exit code: 2"),
            "Hermes SQLite runtime check exited with exit code: 2"
        );
    }
}
