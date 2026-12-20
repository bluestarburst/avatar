//! Single native installation owner, shared by every WebView. This is not an agent runtime.
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{fs, path::PathBuf, sync::OnceLock};
use tauri::{Emitter, Manager};
use tokio::sync::RwLock;

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetupStatus {
    pub version: u32,
    pub stage: String,
    pub state: String,
    pub model: Option<String>,
    pub automatic_model: bool,
    pub message: String,
    pub completed_stages: Vec<String>,
    pub findings: Vec<String>,
    pub verification: Option<Value>,
    #[serde(default)]
    pub doctor: Option<Value>,
}
static OWNER: OnceLock<RwLock<()>> = OnceLock::new();
pub(crate) fn configuration_owner() -> Result<tokio::sync::RwLockWriteGuard<'static, ()>, String> {
    OWNER.get_or_init(|| RwLock::new(())).try_write().map_err(|_| "Assistant setup is running. Wait for it to finish before changing installations.".into())
}
pub(crate) async fn await_configuration_owner() -> tokio::sync::RwLockWriteGuard<'static, ()> {
    OWNER.get_or_init(|| RwLock::new(())).write().await
}
/// Shared reader for concurrent runtime work (voice calls, management requests,
/// speech synthesis) so they never block or fail each other while still staying
/// mutually exclusive with setup and release switches.
pub(crate) fn runtime_configuration_reader() -> Result<tokio::sync::RwLockReadGuard<'static, ()>, String> {
    OWNER.get_or_init(|| RwLock::new(())).try_read().map_err(|_| "Assistant setup is running. Wait for it to finish before changing installations.".into())
}
/// Wait at most `limit` for setup to finish; the error is the same visible,
/// retryable setup message a fail-fast caller receives.
pub(crate) async fn await_runtime_configuration_reader_for(limit: std::time::Duration) -> Result<tokio::sync::RwLockReadGuard<'static, ()>, String> {
    await_reader_for(OWNER.get_or_init(|| RwLock::new(())), limit).await
}
async fn await_reader_for(owner: &'static RwLock<()>, limit: std::time::Duration) -> Result<tokio::sync::RwLockReadGuard<'static, ()>, String> {
    tokio::time::timeout(limit, owner.read()).await
        .map_err(|_| "Assistant setup is running. Wait for it to finish before changing installations.".into())
}
fn record(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    app.path().app_data_dir().map(|p| p.join("setup-v1.json")).map_err(|e| e.to_string())
}
fn initial_status() -> SetupStatus {
    SetupStatus {version: 1, stage:"preparing".into(), state:"idle".into(), message:"Preparing assistant".into(), ..Default::default()}
}
pub fn status(app: &tauri::AppHandle) -> Result<SetupStatus, String> {
    let mut state = read_status(&record(app)?, false)?;
    state.doctor = crate::hermes_backend::setup_doctor_diagnostics(app);
    Ok(state)
}

/// Export only the native diagnostic projection, never configuration, credentials
/// or raw provider logs. The OS picker owns the destination; IPC accepts no path.
pub async fn export_diagnostics(app: tauri::AppHandle) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || {
        use std::io::Write;
        use tauri_plugin_dialog::DialogExt;
        let Some(destination) = app.dialog().file().set_title("Save setup diagnostics")
            .set_file_name("avatar-setup-diagnostics.json").add_filter("JSON diagnostics", &["json"])
            .blocking_save_file() else { return Ok(false); };
        let path = destination.into_path().map_err(|_| "Choose a local folder for diagnostics.".to_string())?;
        let setup = status(&app)?;
        let bytes = serde_json::to_vec_pretty(&json!({"version": 1, "setup": setup}))
            .map_err(|_| "Setup diagnostics could not be prepared.".to_string())?;
        if bytes.len() > 1_048_576 { return Err("Setup diagnostics are too large to save. Inspect Details instead.".into()); }
        let temporary = path.with_extension(format!("{}.tmp", uuid::Uuid::new_v4()));
        let outcome = (|| {
            let mut options = fs::OpenOptions::new();
            options.write(true).create_new(true);
            #[cfg(unix)] {
                use std::os::unix::fs::OpenOptionsExt;
                options.mode(0o600);
            }
            let mut file = options.open(&temporary).map_err(|_| "Diagnostics could not be saved in this folder.".to_string())?;
            file.write_all(&bytes).and_then(|_| file.sync_all())
                .map_err(|_| "Diagnostics could not be saved in this folder.".to_string())?;
            drop(file);
            fs::rename(&temporary, &path).map_err(|_| "Diagnostics could not replace the selected file. Choose a new filename.".to_string())?;
            Ok(true)
        })();
        if outcome.is_err() { let _ = fs::remove_file(temporary); }
        outcome
    }).await.map_err(|_| "The diagnostic Save dialog stopped unexpectedly. Try again.".to_string())?
}
fn read_status(path: &std::path::Path, recover: bool) -> Result<SetupStatus, String> {
    match fs::read(path) {
        Ok(bytes) => match serde_json::from_slice::<SetupStatus>(&bytes) {
            Ok(state) if state.version != 1 => Err("This setup record requires a different Avatar version. Its progress and settings have been kept.".into()),
            Ok(state) if ["idle", "running", "error", "ready"].contains(&state.state.as_str()) => Ok(state),
            _ if recover => {
                // Only the installation receipt is repaired. Native runtime,
                // model, credential and history state remain authoritative.
                let backup = path.with_extension(format!("corrupt-{}.json", uuid::Uuid::new_v4()));
                fs::rename(path, backup).map_err(|e| e.to_string())?;
                let mut state = initial_status();
                state.findings.push("Unreadable setup progress was preserved for diagnostics. Installed components and native configuration will be checked again.".into());
                Ok(state)
            },
            _ => Ok(SetupStatus {state:"error".into(), message:"Saved setup progress is unreadable. Retry setup to check installed components.".into(), ..initial_status()}),
        },
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(initial_status()),
        Err(e) => Err(e.to_string()),
    }
}
fn save(app: &tauri::AppHandle, state: &SetupStatus) -> Result<(), String> {
    let path = record(app)?;
    fs::create_dir_all(path.parent().unwrap()).map_err(|e| e.to_string())?;
    let temporary = path.with_extension("json.tmp");
    let bytes = serde_json::to_vec_pretty(state).map_err(|e| e.to_string())?;
    fs::write(&temporary, bytes).map_err(|e| e.to_string())?;
    // Windows only flushes a handle opened with write access.
    fs::OpenOptions::new().write(true).open(&temporary).and_then(|f| f.sync_all()).map_err(|e| e.to_string())?;
    fs::rename(temporary, path).map_err(|e| e.to_string())?;
    let _ = app.emit("assistant://setup-progress", state.clone());
    Ok(())
}
fn stage(app: &tauri::AppHandle, state: &mut SetupStatus, name: &str, message: &str) -> Result<(), String> {
    state.stage = name.into(); state.state = "running".into(); state.message = message.into(); save(app, state)
}
fn complete(state: &mut SetupStatus) {
    if !state.completed_stages.contains(&state.stage) { state.completed_stages.push(state.stage.clone()); }
}

/// Native launch ownership does not depend on any authenticated WebView.
/// `VITE_ASSISTANT_MANAGED_SETUP_VERSION` is baked by `build.rs` (default 1;
/// release panics if set to 0). Do not rely on a shell export alone — Cargo
/// incremental builds previously kept a missing `option_env` until a clean.
pub fn launch(app: tauri::AppHandle) {
    if option_env!("VITE_ASSISTANT_MANAGED_SETUP_VERSION") != Some("1")
        || !crate::native_product_identity::current().permits_runtime_installation()
        || std::env::var("VITE_ASSISTANT_E2E").as_deref() == Ok("1") { return; }
    tauri::async_runtime::spawn(async move {
        // Durable runtime health is rechecked at every native launch. A UI
        // retry shares the same owner and cannot start duplicate installations.
        let _ = prepare(app, None).await;
    });
}

pub async fn prepare(app: tauri::AppHandle, selected_model: Option<String>) -> Result<SetupStatus, String> {
    if !crate::native_product_identity::current().permits_runtime_installation() {
        return Err("This client uses its host's assistant. Local setup is disabled.".into());
    }
    if std::env::var("VITE_ASSISTANT_E2E").as_deref() == Ok("1") {
        return Err("Simulated installation cannot establish assistant readiness. Use the real runtime qualification lane.".into());
    }
    let Ok(_owner) = OWNER.get_or_init(|| RwLock::new(())).try_write() else { return status(&app); };
    // Re-observe completed stages: a stopped service or removed component is not ready after restart.
    let mut state = read_status(&record(&app)?, true)?;
    state.verification = None;
    // Findings describe this attempt; prior successful probes are not current health.
    state.findings.clear();
    if let Some(model) = selected_model.filter(|m| !m.trim().is_empty()) { state.model = Some(model); state.automatic_model = false; }
    else if state.model.is_none() { state.automatic_model = true; }
    let outcome = run(&app, &mut state).await;
    if let Err(error) = outcome {
        state.state = "error".into(); state.message = error;
    }
    state.doctor = crate::hermes_backend::setup_doctor_diagnostics(&app);
    save(&app, &state)?;
    Ok(state)
}

async fn run(app: &tauri::AppHandle, state: &mut SetupStatus) -> Result<(), String> {
    // Fast path for repeat launches: if Hermes is already installed, current,
    // and profile policies/adapters match this build, avoid flashing
    // "Downloading components" or rewriting setup-v1.json as running.
    if state.state == "ready" && state.stage == "ready" {
        let fast_app = app.clone();
        let fast_ready = tauri::async_runtime::spawn_blocking(move || -> Result<bool, String> {
            if !crate::hermes_backend::is_installed_and_current(&fast_app)? {
                return Ok(false);
            }
            if !assistant_conversation_store::has_replicated_model_configs(&fast_app)? {
                return Ok(false);
            }
            crate::hermes_backend::setup_profiles(&fast_app, None)
        })
        .await
        .map_err(|_| "Setup verification stopped unexpectedly.".to_string())??;
        if fast_ready {
            state.model = None;
            state.automatic_model = false;
            return ready(app, state);
        }
    }
    stage(app, state, "preparing", "Preparing assistant")?;
    complete(state);
    stage(app, state, "components", "Downloading components")?;
    // Install Hermes before checking either the existing profiles or first-run models.
    crate::hermes_backend::install(app.clone(), None).await?;
    let config_app = app.clone();
    let has_configs = tauri::async_runtime::spawn_blocking(move ||
        assistant_conversation_store::has_replicated_model_configs(&config_app))
        .await.map_err(|_| "Model config check stopped unexpectedly.".to_string())??;
    if has_configs {
        let profiles_app = app.clone();
        let profiles = tauri::async_runtime::spawn_blocking(move ||
            crate::hermes_backend::setup_profiles(&profiles_app, None))
            .await.map_err(|_| "Profile setup stopped unexpectedly.".to_string())?;
        if !matches!(&profiles, Ok(false)) {
            // Replicated profiles resolve their model per turn, so a saved
            // Hermes binding is not evidence of which model the user chose.
            state.model = None;
            state.automatic_model = false;
            profiles?;
            complete(state);
            return ready(app, state);
        }
    }

    // First-run setup still has to select and verify a bootstrap model.
    let binding_app = app.clone();
    let binding = tauri::async_runtime::spawn_blocking(move || crate::hermes_backend::setup_binding(&binding_app))
        .await.map_err(|_| "Model configuration check stopped unexpectedly.".to_string())??;
    if let Some(binding) = binding {
        let model = binding["model"].as_str().ok_or("The configured model is unavailable.")?.to_string();
        if state.model.as_deref() != Some(&model) { state.automatic_model = false; }
        state.model = Some(model.clone());
        if binding["ollama"] == true {
            let inventory = crate::llm_backend::status(app, Some(model.clone())).await;
            if !inventory.installed { crate::llm_backend::install(app).await?; }
            crate::llm_backend::ensure_serving(app).await?;
            complete(state);
            stage(app, state, "model", "Preparing model")?;
            if !inventory.models.contains(&model) { crate::llm_backend::pull_model(app.clone(), model.clone()).await?; }
        }
        complete(state);
        let profile_app = app.clone();
        tauri::async_runtime::spawn_blocking(move || crate::hermes_backend::setup_profiles(&profile_app, Some(&model)))
            .await.map_err(|_| "Profile setup stopped unexpectedly.".to_string())??;
        stage(app, state, "checking", "Checking readiness")?;
        let check_app = app.clone();
        let managed_local = binding["managedLocal"] == true;
        let findings = tauri::async_runtime::spawn_blocking(move || {
            if managed_local { crate::hermes_backend::ensure_setup_local_runtime(&check_app)?; }
            crate::hermes_backend::setup_readiness(&check_app)
        })
            .await.map_err(|_| "The assistant check stopped unexpectedly. Retry setup.".to_string())??;
        state.findings.extend(findings);
        state.verification = Some(json!({"model":state.model,"provider":binding["provider"],"nativeProfileTurns":true,"localOllama":binding["ollama"],"managedLocal":managed_local}));
        complete(state);
        return ready(app, state);
    }
    let choices = hardware_candidates(app)?;
    if state.model.is_none() && choices.is_empty() {
        return Err("There isn't enough free memory or storage for a reliable local model. Free some resources and retry, or choose a cloud connection in AI models.".into());
    }
    let ollama = crate::llm_backend::status(app, state.model.clone()).await;
    if !ollama.installed { crate::llm_backend::install(app).await?; }
    crate::llm_backend::ensure_serving(app).await?;
    complete(state);
    stage(app, state, "model", "Preparing model")?;
    let models: Vec<String> = if state.automatic_model {
        choices.iter().map(|c| c.model.into()).collect()
    } else { vec![state.model.clone().ok_or("Choose a model in AI models, then retry.")?] };
    let mut verified = None;
    for model in models {
        state.model = Some(model.clone());
        save(app, state)?;
        let inventory = crate::llm_backend::status(app, Some(model.clone())).await;
        if !inventory.models.contains(&model) { crate::llm_backend::pull_model(app.clone(), model.clone()).await?; }
        stage(app, state, "checking", "Checking readiness")?;
        let budget = crate::managed_ollama::memory_budget(crate::llm_backend::system_memory_bytes().unwrap_or(0), available_memory().unwrap_or(0));
        match verify_candidate(&model, state.automatic_model, budget, &crate::llm_backend::ollama_endpoint()).await? {
            CandidateOutcome::Ready {model, proof} => { state.model = Some(model); save(app, state)?; verified = Some(proof); break; },
            CandidateOutcome::TrySmaller(message) => { state.findings.push(format!("{model}: {message}")); stage(app, state, "model", "Trying a smaller model")?; },
        }
    }
    let proof = verified.ok_or("The available local models did not pass readiness checks. Choose a cloud connection in AI models or free memory and retry.")?;
    complete(state);
    let model = state.model.clone().ok_or("Model selection is unavailable.")?;
    let profile_app = app.clone(); let profile_model = model.clone();
    tauri::async_runtime::spawn_blocking(move || crate::hermes_backend::setup_profiles(&profile_app, Some(&profile_model)))
        .await.map_err(|_| "Profile setup stopped unexpectedly.".to_string())??;
    // Probe the configured profiles without creating a session, altering history or executing tools.
    let check_app = app.clone();
    let diagnostics = tauri::async_runtime::spawn_blocking(move || crate::hermes_backend::setup_readiness(&check_app))
        .await.map_err(|_| "The assistant check stopped unexpectedly. Retry setup.".to_string())??;
    state.findings.extend(diagnostics);
    state.verification = Some(proof);
    complete(state);
    ready(app, state)
}

fn ready(app: &tauri::AppHandle, state: &mut SetupStatus) -> Result<(), String> {
    state.stage = "ready".into(); state.state = "ready".into(); state.message = "Ready".into();
    let result = save(app, state);
    if result.is_ok() {
        crate::hermes_backend::warm_management_server(app.clone());
        crate::ollama_residency::refresh(app.clone());
    }
    result
}

/// Free bytes where Ollama stores models (`OLLAMA_MODELS`, else `~/.ollama`, else app data).
pub(crate) fn model_storage_available(app: &tauri::AppHandle) -> Result<u64, String> {
    let data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    fs::create_dir_all(&data).map_err(|e| e.to_string())?;
    let models = std::env::var_os("OLLAMA_MODELS").map(PathBuf::from)
        .or_else(|| app.path().home_dir().ok().map(|home| home.join(".ollama").join("models")))
        .unwrap_or(data);
    let mut existing = models.as_path();
    while !existing.exists() { existing = existing.parent().ok_or("The model storage location is unavailable.")?; }
    fs2::available_space(existing).map_err(|e| e.to_string())
}

pub(crate) fn hardware_candidates(app: &tauri::AppHandle) -> Result<Vec<crate::managed_ollama::Candidate>, String> {
    let total = crate::llm_backend::system_memory_bytes().unwrap_or(0);
    let available = available_memory().unwrap_or(0);
    let disk = model_storage_available(app)?;
    let accelerated = cfg!(all(target_os = "macos", target_arch = "aarch64")) || nvidia_gpu_present();
    Ok(crate::managed_ollama::candidates(total, available, disk, accelerated))
}
/// Ollama's Windows/Linux release ships CUDA; a working NVIDIA driver means GPU inference.
/// The memory budget stays RAM-based, and the live model probe still measures the result.
fn nvidia_gpu_present() -> bool {
    if cfg!(target_os = "macos") { return false; }
    let mut command = crate::hidden_process::command("nvidia-smi");
    command.args(["--query-gpu=name", "--format=csv,noheader"]).stdin(std::process::Stdio::null()).stderr(std::process::Stdio::null());
    command.output().ok().is_some_and(|output| output.status.success() && !output.stdout.trim_ascii().is_empty())
}
fn available_memory() -> Option<u64> {
    if cfg!(target_os = "macos") {
        let output = crate::hidden_process::command("/usr/bin/vm_stat").output().ok()?;
        if !output.status.success() { return None; }
        let text = String::from_utf8_lossy(&output.stdout);
        let page = text.lines().next()?.split("page size of ").nth(1)?.split_whitespace().next()?.parse::<u64>().ok()?;
        let pages: u64 = text.lines().filter(|line| ["Pages free:", "Pages inactive:", "Pages speculative:"].iter().any(|p| line.starts_with(p)))
            .filter_map(|line| line.split(':').nth(1)?.trim().trim_end_matches('.').parse::<u64>().ok()).sum();
        Some(pages * page)
    } else if cfg!(target_os = "linux") {
        fs::read_to_string("/proc/meminfo").ok()?.lines().find_map(|l| l.strip_prefix("MemAvailable:"))?.split_whitespace().next()?.parse::<u64>().ok().map(|v| v * 1024)
    } else if cfg!(target_os = "windows") {
        let mut command = crate::hidden_process::command("powershell");
        command.args(["-NoProfile", "-NonInteractive", "-Command", "(Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory"]).stdin(std::process::Stdio::null()).stderr(std::process::Stdio::null());
        let output = command.output().ok().filter(|output| output.status.success())?;
        String::from_utf8_lossy(&output.stdout).trim().parse::<u64>().ok().map(|kib| kib * 1024)
    } else { None }
}

enum CandidateOutcome {
    Ready {model: String, proof: Value},
    TrySmaller(String),
}

async fn verify_candidate(source: &str, automatic: bool, budget: u64, endpoint: &str) -> Result<CandidateOutcome, String> {
    let result = async {
        let proof = verify_model_at(source, endpoint).await?;
        if automatic && proof["workingBytes"].as_u64().unwrap_or(u64::MAX) > budget {
            return Err("The model's measured working memory exceeds the available setup budget.".into());
        }
        Ok((source.to_owned(), proof))
    }.await;
    match result {
        Ok((model, proof)) => Ok(CandidateOutcome::Ready {model, proof}),
        Err(message) if automatic => Ok(CandidateOutcome::TrySmaller(message)),
        Err(message) => Err(message),
    }
}

async fn verify_model_at(model: &str, endpoint: &str) -> Result<Value, String> {
    let client = reqwest::Client::builder().timeout(std::time::Duration::from_secs(120)).build().map_err(|e| e.to_string())?;
    let base = endpoint.trim_end_matches('/');
    let show: Value = client.post(format!("{base}/api/show")).json(&json!({"model":model})).send().await
        .map_err(|_| "Could not read the model's capabilities.".to_string())?.error_for_status().map_err(|e| e.to_string())?.json().await.map_err(|e| e.to_string())?;
    if !show["capabilities"].as_array().is_some_and(|caps| caps.iter().any(|c| c == "tools")) { return Err("The model does not support tool calling. Choose a compatible model.".into()); }
    let advertised = show["model_info"].as_object().and_then(|info| info.iter().filter(|(key, _)| key.ends_with(".context_length")).filter_map(|(_, value)| value.as_u64()).max()).unwrap_or(0);
    if advertised < crate::managed_ollama::CONTEXT { return Err("The model's context is too small for Hermes.".into()); }
    let mut response = client.post(format!("{base}/api/chat")).json(&json!({"model":model,"stream":true,"think":false,"keep_alive":"10s",
        "options":{"num_predict":64,"temperature":0},
        "messages":[{"role":"user","content":"Call readiness_ping with nonce avatar-ready. This is a readiness check; do not answer in text."}],
        "tools":[{"type":"function","function":{"name":"readiness_ping","description":"Read-only readiness check","parameters":{"type":"object","properties":{"nonce":{"type":"string"}},"required":["nonce"]}}}]}))
        .send().await.map_err(|_| "The model could not respond. Free memory and retry.".to_string())?.error_for_status().map_err(|e| e.to_string())?;
    let mut buffer = Vec::new(); let mut tool = false; let mut done = false; let mut chunks = 0;
    while let Some(chunk) = response.chunk().await.map_err(|_| "Model streaming stopped before completion.".to_string())? {
        buffer.extend_from_slice(&chunk);
        if buffer.len() > 1024 * 1024 { return Err("The model readiness response exceeded its limit.".into()); }
        while let Some(end) = buffer.iter().position(|b| *b == b'\n') {
            let line: Vec<_> = buffer.drain(..=end).collect();
            if line.iter().all(u8::is_ascii_whitespace) { continue; }
            let value: Value = serde_json::from_slice(&line).map_err(|_| "The model returned an invalid streaming response.".to_string())?;
            if value.get("error").is_some() { return Err("The model reported an inference failure. Free memory and retry.".into()); }
            chunks += 1;
            tool |= value["message"]["tool_calls"].as_array().is_some_and(|calls| calls.iter().any(|call| call["function"]["name"] == "readiness_ping" && call["function"]["arguments"]["nonce"] == "avatar-ready"));
            done |= value["done"] == true;
        }
    }
    if !done || !tool || chunks == 0 { return Err("The model did not complete a valid streaming tool call. Try a different model.".into()); }
    let running: Value = client.get(format!("{base}/api/ps")).send().await.map_err(|e| e.to_string())?.error_for_status().map_err(|e| e.to_string())?.json().await.map_err(|e| e.to_string())?;
    let loaded = running["models"].as_array().and_then(|models| models.iter().find(|value| value["name"] == model || value["model"] == model))
        .ok_or("Ollama did not report the loaded model. Retry readiness checks.")?;
    let context = loaded["context_length"].as_u64().ok_or("Ollama cannot verify the served context. Update your existing Ollama installation, then retry.")?;
    if context < crate::managed_ollama::CONTEXT { return Err("Ollama served less than Hermes' required 64K context. Set OLLAMA_CONTEXT_LENGTH=65536 (or the context length in the Ollama app), restart Ollama, then retry.".into()); }
    Ok(json!({"provider":"ollama","model":model,"context":context,"workingBytes":loaded["size"],"acceleratorBytes":loaded["size_vram"],"streamingChunks":chunks,"toolCalling":true,"checkedAt":std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_err(|e| e.to_string())?.as_secs()}))
}

#[cfg(test)]
mod tests {
    #[tokio::test]
    async fn conversation_dispatch_waits_for_a_setup_owner_then_reports_a_visible_error() {
        static OWNER: tokio::sync::RwLock<()> = tokio::sync::RwLock::const_new(());
        let held = OWNER.write().await;
        let waiter = tokio::spawn(super::await_reader_for(&OWNER, std::time::Duration::from_secs(5)));
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        assert!(!waiter.is_finished(), "a held setup owner is awaited, not failed");
        drop(held);
        let first = waiter.await.unwrap().expect("the waiting command proceeds once setup releases its owner");
        // Concurrent runtime readers (voice audio, speech synthesis, chat turns) share the read lock.
        let second = super::await_reader_for(&OWNER, std::time::Duration::from_millis(20)).await
            .expect("concurrent runtime readers must not block each other");
        drop((first, second));
        // While setup still owns it past the bound, the caller gets the setup error, never a silent drop.
        let held_again = OWNER.write().await;
        let error = super::await_reader_for(&OWNER, std::time::Duration::from_millis(20)).await.unwrap_err();
        assert!(error.contains("Assistant setup is running"));
        drop(held_again);
    }

    use super::*;
    #[tokio::test]
    async fn unsuitable_automatic_model_continues_but_explicit_selection_is_not_replaced() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            let mut requests = Vec::new();
            for _ in 0..2 {
                let (mut connection, _) = tokio::time::timeout(std::time::Duration::from_secs(5), listener.accept()).await.expect("Candidate did not make the required metadata request").unwrap();
                let mut bytes = Vec::new(); let mut part = [0; 4096];
                loop {
                    let count = tokio::time::timeout(std::time::Duration::from_secs(5), connection.read(&mut part)).await.expect("Metadata request did not finish").unwrap(); assert!(count > 0);
                    bytes.extend_from_slice(&part[..count]); assert!(bytes.len() < 16_384);
                    if let Some(end) = bytes.windows(4).position(|w| w == b"\r\n\r\n") {
                        let headers = String::from_utf8_lossy(&bytes[..end]);
                        let length = headers.lines().find_map(|line| line.to_ascii_lowercase().strip_prefix("content-length:").and_then(|n| n.trim().parse::<usize>().ok())).unwrap_or(0);
                        if bytes.len() >= end + 4 + length { break; }
                    }
                }
                let request = String::from_utf8(bytes).unwrap();
                let path = request.lines().next().unwrap().split_whitespace().nth(1).unwrap().to_owned();
                let body = match path.as_str() {
                    "/api/show" => json!({"model_info":{"qwen.context_length":65_536},"capabilities":["completion"]}),
                    _ => panic!("Rejected candidate must not reach model creation or inference"),
                }.to_string();
                requests.push(path);
                connection.write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).as_bytes()).await.unwrap();
            }
            requests
        });
        // Metadata reveals that the model cannot call tools, before any inference.
        let automatic = verify_candidate("qwen3.5:4b", true, u64::MAX, &endpoint).await;
        assert!(matches!(&automatic, Ok(CandidateOutcome::TrySmaller(message)) if message.contains("tool calling")), "Automatic setup must advance after a failed check");
        let explicit = verify_candidate("qwen3.5:4b", false, u64::MAX, &endpoint).await;
        assert!(matches!(&explicit, Err(message) if message.contains("tool calling")), "Explicit selection must fail visibly instead of choosing another model");
        assert_eq!(server.await.unwrap(), ["/api/show", "/api/show"]);
    }
    #[test]
    fn setup_receipt_recovery_preserves_installed_state_and_future_versions() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("setup-v1.json");
        let config = directory.path().join("config.yaml");
        fs::write(&config, "model: user-cloud-model\n").unwrap();
        let mut receipt = initial_status(); receipt.stage = "model".into(); receipt.state = "running".into();
        receipt.completed_stages = vec!["components".into()];
        fs::write(&path, serde_json::to_vec(&receipt).unwrap()).unwrap();
        let recovered = read_status(&path, true).unwrap();
        assert_eq!(recovered.stage, "model"); assert_eq!(recovered.completed_stages, ["components"]);
        fs::write(&path, b"interrupted json").unwrap();
        assert_eq!(read_status(&path, false).unwrap().state, "error");
        assert_eq!(fs::read(&path).unwrap(), b"interrupted json", "observing progress cannot destroy it");
        assert_eq!(read_status(&path, true).unwrap().state, "idle");
        assert!(directory.path().read_dir().unwrap().any(|entry| fs::read(entry.unwrap().path()).ok().as_deref() == Some(b"interrupted json")));
        assert_eq!(fs::read_to_string(config).unwrap(), "model: user-cloud-model\n");
        receipt.version = 2; fs::write(&path, serde_json::to_vec(&receipt).unwrap()).unwrap();
        let before = fs::read(&path).unwrap();
        assert!(read_status(&path, true).is_err()); assert_eq!(fs::read(&path).unwrap(), before);
    }

    #[tokio::test]
    #[ignore = "runs bounded streaming/tool inference on an already installed local smoke model"]
    async fn installed_model_must_complete_an_actual_streaming_tool_call() {
        let proof = verify_model_at("qwen3.5:0.8b", &crate::llm_backend::ollama_endpoint()).await.expect("inference, not inventory, must prove readiness");
        assert_eq!(proof["toolCalling"], true);
        assert_eq!(proof["context"], 65_536);
        println!("Model readiness evidence: {proof}");
    }
}
