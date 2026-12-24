use ollama_rs::Ollama;
use serde::Serialize;
use std::env;
use std::fs;
use std::process::Command;
use std::sync::{Mutex, OnceLock};
use tauri::Emitter;
use tokio_stream::StreamExt;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OllamaStatus {
    pub provider: String,
    pub installed: bool,
    pub server_reachable: bool,
    pub models: Vec<String>,
    pub recommended_model: String,
    pub selected_model: String,
    pub status: String,
    pub system_memory_gb: Option<u64>,
    /// Version reported by the answering server (`/api/version`); unknown when it does not answer.
    pub version: Option<String>,
    /// Free bytes where Ollama stores models, used to gate model downloads.
    pub available_storage_bytes: Option<u64>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OllamaProgressEvent {
    pub model: String,
    pub status: String,
    pub digest: Option<String>,
    pub total: Option<u64>,
    pub completed: Option<u64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OllamaDeleteModelResult {
    pub removed: Vec<String>,
    pub status: OllamaStatus,
}

/// An installed tag as `/api/tags` and `/api/show` describe it.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OllamaModelDetail {
    pub model: String,
    pub installed_bytes: Option<u64>,
    pub quantization: Option<String>,
    /// The window the model's own configuration asks for, when it has one.
    pub context_tokens: Option<u64>,
    /// The largest window the model supports (`model_info.<arch>.context_length`).
    pub native_context_tokens: Option<u64>,
}

fn native_context(show: &serde_json::Value) -> Option<u64> {
    show["model_info"].as_object()?.iter()
        .find(|(key, _)| key.ends_with(".context_length"))
        .and_then(|(_, value)| value.as_u64())
}

pub(crate) async fn model_details() -> Result<Vec<OllamaModelDetail>, String> {
    if e2e_enabled() || external_local_model().is_some() { return Ok(Vec::new()); }
    model_details_at(&ollama_endpoint()).await
}

async fn model_details_at(endpoint: &str) -> Result<Vec<OllamaModelDetail>, String> {
    let client = reqwest::Client::builder().timeout(std::time::Duration::from_secs(10)).build().map_err(|e| e.to_string())?;
    let base = endpoint.trim_end_matches('/');
    let tags: serde_json::Value = client.get(format!("{base}/api/tags")).send().await.map_err(|e| e.to_string())?
        .error_for_status().map_err(|e| e.to_string())?.json().await.map_err(|e| e.to_string())?;
    let mut details = Vec::new();
    for entry in tags["models"].as_array().into_iter().flatten().take(128) {
        let Some(model) = entry["name"].as_str() else { continue };
        let show = match client.post(format!("{base}/api/show")).json(&serde_json::json!({"model": model})).send().await {
            Ok(response) if response.status().is_success() => response.json::<serde_json::Value>().await.unwrap_or_default(),
            _ => serde_json::Value::Null,
        };
        details.push(OllamaModelDetail {
            model: model.to_owned(),
            installed_bytes: entry["size"].as_u64(),
            quantization: show["details"]["quantization_level"].as_str()
                .filter(|level| !level.is_empty() && level.len() <= 40 && *level != "unknown").map(str::to_owned),
            context_tokens: show["parameters"].as_str().and_then(crate::ollama_residency::context_parameter),
            native_context_tokens: native_context(&show),
        });
    }
    Ok(details)
}

pub async fn status(app: &tauri::AppHandle, selected_model: Option<String>) -> OllamaStatus {
    let selected = selected_model.unwrap_or_else(|| recommended_model(app));
    if e2e_enabled() {
        return e2e_ollama_status(selected, recommended_model(app));
    }

    if let Some((endpoint, configured_model)) = external_local_model() {
        let (server_reachable, models) = list_external_models(&endpoint).await;
        let selected = if models.iter().any(|model| model == &selected) {
            selected
        } else {
            configured_model
        };
        let ready = models.iter().any(|model| model == &selected);
        return OllamaStatus {
            provider: "external".to_string(),
            installed: true,
            server_reachable,
            models,
            recommended_model: recommended_model(app),
            selected_model: selected,
            system_memory_gb: system_memory_gb(),
            version: None,
            available_storage_bytes: None,
            status: if ready { "ready" } else { "available" }.to_string(),
        };
    }

    ollama_inventory(app, Some(selected)).await
}

/// Model configs need the actual Ollama inventory independently of the
/// backend selected for initial setup or the current Hermes profile.
pub(crate) async fn ollama_inventory(app: &tauri::AppHandle, selected_model: Option<String>) -> OllamaStatus {
    let selected = selected_model.unwrap_or_else(|| recommended_model(app));
    if e2e_enabled() {
        return e2e_ollama_status(selected, recommended_model(app));
    }
    let (server_reachable, models) = list_ollama_models().await;
    let installed = crate::managed_ollama::find_executable(app).is_some() || server_reachable;
    let mut status = ollama_status_from(selected, installed, server_reachable, models, recommended_model(app));
    status.version = server_version_at(&ollama_endpoint()).await;
    status.available_storage_bytes = crate::assistant_setup::model_storage_available(app).ok();
    status
}

pub async fn install(app: &tauri::AppHandle) -> Result<(), String> {
    if !crate::native_product_identity::current().permits_runtime_installation() {
        return Err("This client uses its host's runtimes. Local installation is disabled.".into());
    }
    if e2e_enabled() { e2e_install_ollama(); return Ok(()); }
    if external_local_model().is_some() {
        return Err("Start the configured local model server; Ollama cannot install this model.".into());
    }
    crate::managed_ollama::install(app).await?;
    ensure_serving(app).await
}

pub async fn ensure_serving(app: &tauri::AppHandle) -> Result<(), String> {
    if e2e_enabled() { return Ok(()); }
    if crate::managed_ollama::managed_activation_needed(app).await? {
        crate::managed_ollama::install(app).await?;
        let target = app.clone();
        return tauri::async_runtime::spawn_blocking(move || crate::hermes_backend::select_ollama_installation(&target, crate::runtime_installations::Selection::Managed))
            .await.map_err(|e| e.to_string())?;
    }
    crate::managed_ollama::ensure_serving(app).await
}

pub async fn endpoint_healthy() -> bool {
    endpoint_healthy_at(&ollama_endpoint()).await
}

pub(crate) async fn endpoint_healthy_at(endpoint: &str) -> bool {
    server_version_at(endpoint).await.is_some()
}

/// The version of the server at `endpoint`, when it answers `/api/version`.
pub(crate) async fn server_version_at(endpoint: &str) -> Option<String> {
    let client = reqwest::Client::builder().timeout(std::time::Duration::from_secs(3)).build().ok()?;
    let response = client.get(format!("{}/api/version", endpoint.trim_end_matches('/'))).send().await.ok()?;
    if !response.status().is_success() { return None; }
    response.json::<serde_json::Value>().await.ok()?["version"].as_str().map(str::to_owned)
}

pub async fn pull_model(app: tauri::AppHandle, model: String) -> Result<(), String> {
    if !crate::native_product_identity::current().permits_runtime_installation() {
        return Err("This client uses its host's models. Local downloads are disabled.".into());
    }
    if e2e_enabled() {
        e2e_pull_model(&app, model);
        return Ok(());
    }
    if external_local_model().is_some() {
        return Err(
            "This model uses an external local server and cannot be pulled through Ollama.".into(),
        );
    }

    let mut stream = ollama_client()?
        .pull_model_stream(model.clone(), false)
        .await
        .map_err(|_| "The model could not be downloaded. Check your internet connection and model name, then retry setup.".to_string())?;
    while let Some(status) = stream.next().await {
        let status = status.map_err(|_| "The model download stopped. Check your internet connection and available storage, then retry setup.".to_string())?;
        // Surface native pull chunks so the desktop first-open model download
        // never appears hung behind a single long-running Tauri command.
        emit_ollama_progress(
            &app,
            OllamaProgressEvent {
                model: model.clone(),
                status: status.message,
                digest: status.digest,
                total: status.total,
                completed: status.completed,
            },
        );
    }
    Ok(())
}

pub async fn delete_model(app: &tauri::AppHandle, model: String) -> Result<OllamaDeleteModelResult, String> {
    if !crate::native_product_identity::current().permits_runtime_installation() {
        return Err("This client uses its host's models. Local model removal is disabled.".into());
    }
    if external_local_model().is_some() {
        return Err("This computer is using an external model server; remove models on that server.".into());
    }
    let model = validate_model_name(&model)?;
    if e2e_enabled() {
        let removed = e2e_delete_model(model);
        let recommended = recommended_model(app);
        return Ok(OllamaDeleteModelResult {
            removed,
            status: e2e_ollama_status(recommended.clone(), recommended),
        });
    }
    let endpoint = ollama_endpoint();
    let residency_path = crate::ollama_residency::settings_path(app)?;
    let removed = delete_model_at(&endpoint, &residency_path, model).await?;
    let status = ollama_inventory(app, None).await;
    Ok(OllamaDeleteModelResult { removed, status })
}

fn validate_model_name(raw: &str) -> Result<&str, String> {
    let model = raw.trim();
    if model.is_empty()
        || model.len() > 512
        || model.chars().any(|ch| ch.is_control() || ch.is_whitespace())
    {
        return Err("Choose a valid Ollama model to remove.".into());
    }
    Ok(model)
}

/// Avatar's GPU-capped copies (`avatar-<source>:<digest>-g20`) and earlier
/// `…-64k` copies share the source's weights, so removing the source removes them.
fn is_copy_of(tag: &str, base: &str) -> bool {
    let prefix = format!("avatar-{}:", base.replace([':', '.', '/'], "-"));
    let Some((digest, kind)) = tag.strip_prefix(&prefix).and_then(|rest| rest.split_once('-')) else {
        return false;
    };
    let layers = |kind: &str| kind.strip_prefix('g')
        .is_some_and(|count| !count.is_empty() && count.len() <= 4 && count.bytes().all(|byte| byte.is_ascii_digit()));
    digest.len() == 12
        && digest.bytes().all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
        && (kind == "64k" || layers(kind.strip_prefix("64k-").unwrap_or(kind)))
}

fn matching_ollama_tags(installed: &[String], model: &str) -> Vec<String> {
    let has_tag = model
        .rsplit('/')
        .next()
        .is_some_and(|name| name.contains(':'));
    let canonical = if has_tag {
        model.to_owned()
    } else {
        format!("{model}:latest")
    };
    let mut aliases = Vec::new();
    let mut exact = Vec::new();
    for tag in installed {
        let is_alias = is_copy_of(tag, model) || (!has_tag && is_copy_of(tag, &canonical));
        let is_exact = tag == model || (!has_tag && tag == &canonical);
        if is_alias && !aliases.contains(tag) {
            aliases.push(tag.clone());
        } else if is_exact && !exact.contains(tag) {
            exact.push(tag.clone());
        }
    }
    aliases.extend(exact);
    aliases
}

async fn delete_model_at(
    endpoint: &str,
    residency_path: &std::path::Path,
    model: &str,
) -> Result<Vec<String>, String> {
    let model = validate_model_name(model)?;
    if !crate::managed_ollama::local_endpoint(endpoint)? {
        return Err("Model removal requires a local Ollama server.".into());
    }
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(std::time::Duration::from_secs(3))
        .timeout(std::time::Duration::from_secs(30))
        .build()
        .map_err(|error| error.to_string())?;
    let base = endpoint.trim_end_matches('/');
    let response = client
        .get(format!("{base}/api/tags"))
        .send()
        .await
        .map_err(|_| "Ollama is not running. Start Ollama before removing models.".to_string())?;
    if !response.status().is_success() {
        return Err(format!(
            "Ollama could not list installed models (HTTP {}).",
            response.status().as_u16()
        ));
    }
    let tags: serde_json::Value = response
        .json()
        .await
        .map_err(|_| "Ollama returned an invalid model inventory.".to_string())?;
    let installed: Vec<String> = tags["models"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|entry| {
            entry["name"]
                .as_str()
                .or_else(|| entry["model"].as_str())
                .map(str::to_owned)
        })
        .collect();
    let targets = matching_ollama_tags(&installed, model);
    let mut removed = Vec::new();
    for tag in targets {
        let _ = client
            .post(format!("{base}/api/generate"))
            .json(&serde_json::json!({ "model": tag, "prompt": "", "keep_alive": 0 }))
            .send()
            .await;
        crate::ollama_residency::clear_pinned_model_at(residency_path, &tag).await?;
        let delete_response = client
            .delete(format!("{base}/api/delete"))
            .json(&serde_json::json!({ "name": tag }))
            .send()
            .await
            .map_err(|_| {
                format!("Ollama could not remove {tag}. Check that Ollama is running and retry.")
            })?;
        if delete_response.status().is_success()
            || delete_response.status() == reqwest::StatusCode::NOT_FOUND
        {
            removed.push(tag);
        } else {
            return Err(format!(
                "Ollama could not remove {tag} (HTTP {}).",
                delete_response.status().as_u16()
            ));
        }
    }
    Ok(removed)
}

fn emit_ollama_progress(app: &tauri::AppHandle, event: OllamaProgressEvent) {
    let _ = app.emit("assistant://ollama-progress", event);
}

fn ollama_status_from(
    selected_model: String,
    installed: bool,
    server_reachable: bool,
    models: Vec<String>,
    recommended_model: String,
) -> OllamaStatus {
    let ready = server_reachable && models.iter().any(|model| model == &selected_model);
    OllamaStatus {
        provider: "ollama".to_string(),
        installed,
        server_reachable,
        models,
        recommended_model,
        selected_model,
        system_memory_gb: system_memory_gb(),
        version: None,
        available_storage_bytes: None,
        status: if ready {
            "ready".to_string()
        } else if installed {
            "available".to_string()
        } else {
            "missing".to_string()
        },
    }
}

fn external_local_model() -> Option<(url::Url, String)> {
    let provider = env::var("HERMES_INFERENCE_PROVIDER").ok()?;
    let model = env::var("HERMES_MODEL").ok()?;
    let endpoint = env::var("HERMES_BASE_URL").ok()?;
    external_local_model_from(&provider, &model, &endpoint)
}

fn external_local_model_from(
    provider: &str,
    model: &str,
    endpoint: &str,
) -> Option<(url::Url, String)> {
    if !matches!(
        provider.trim().to_ascii_lowercase().as_str(),
        "llamacpp" | "llama.cpp" | "llama-cpp"
    ) {
        return None;
    }
    let model = model.trim().to_string();
    if model.is_empty() {
        return None;
    }
    let mut url = url::Url::parse(endpoint.trim()).ok()?;
    if url.scheme() != "http" || !matches!(url.host_str()?, "127.0.0.1" | "localhost" | "::1") {
        return None;
    }
    url.set_path("/v1/");
    Some((url, model))
}

async fn list_external_models(endpoint: &url::Url) -> (bool, Vec<String>) {
    let Ok(client) = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(5))
        .build()
    else {
        return (false, Vec::new());
    };
    let Ok(models_url) = endpoint.join("models") else {
        return (false, Vec::new());
    };
    let Ok(response) = client.get(models_url).send().await else {
        return (false, Vec::new());
    };
    if !response.status().is_success() {
        return (false, Vec::new());
    }
    let Ok(body) = response.json::<serde_json::Value>().await else {
        return (false, Vec::new());
    };
    let models = body["data"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|entry| entry["id"].as_str().map(str::to_string))
        .collect();
    (true, models)
}

async fn list_ollama_models() -> (bool, Vec<String>) {
    let Ok(client) = ollama_client() else {
        return (false, Vec::new());
    };
    // Ollama can keep the socket open while loading or recovering a model.
    // Settings must resolve its loading state even when that daemon stalls.
    match tokio::time::timeout(
        std::time::Duration::from_secs(5),
        client.list_local_models(),
    )
    .await
    {
        Ok(Ok(models)) => (true, models.into_iter().map(|model| model.name).collect()),
        _ => (false, Vec::new()),
    }
}

fn ollama_client() -> Result<Ollama, String> {
    Ollama::try_new(ollama_endpoint()).map_err(|error| error.to_string())
}

pub(crate) fn ollama_endpoint() -> String {
    ollama_endpoint_from_env(env::var("OLLAMA_HOST").ok())
}

fn ollama_endpoint_from_env(value: Option<String>) -> String {
    let value = value.unwrap_or_default();
    let value = value.trim();
    if value.is_empty() { return "http://127.0.0.1:11434".into(); }
    // Accept Ollama's native bare host/port configuration. Its connectable-host
    // contract maps unspecified bind addresses to loopback for API clients.
    let explicit_scheme = value.contains("://");
    let supplied = if explicit_scheme { value.to_string() }
        else if value == "ollama.com" { "https://ollama.com".into() }
        else if value.parse::<std::net::Ipv6Addr>().is_ok() { format!("http://[{value}]:11434") }
        else { format!("http://{value}") };
    let Ok(mut endpoint) = url::Url::parse(&supplied) else { return value.into(); };
    if !matches!(endpoint.scheme(), "http" | "https") || endpoint.host().is_none() {
        return value.into(); // Invalid configuration must not silently select another host.
    }
    if !explicit_scheme && value != "ollama.com" && endpoint.port().is_none() {
        let _ = endpoint.set_port(Some(11434));
    }
    match endpoint.host() {
        Some(url::Host::Ipv4(ip)) if ip.is_unspecified() => {
            let _ = endpoint.set_ip_host(std::net::Ipv4Addr::LOCALHOST.into());
        },
        Some(url::Host::Ipv6(ip)) if ip.is_unspecified() => {
            let _ = endpoint.set_ip_host(std::net::Ipv6Addr::LOCALHOST.into());
        },
        _ => {},
    }
    let normalized = endpoint.to_string();
    if value.ends_with('/') { normalized } else { normalized.trim_end_matches('/').into() }
}

#[derive(Clone, Debug, Default)]
struct E2eOllamaState {
    installed: bool,
    models: Vec<String>,
}

static E2E_OLLAMA_STATE: OnceLock<Mutex<E2eOllamaState>> = OnceLock::new();

fn e2e_enabled() -> bool {
    env::var("VITE_ASSISTANT_E2E").ok().as_deref() == Some("1")
}

fn e2e_ollama_state() -> &'static Mutex<E2eOllamaState> {
    E2E_OLLAMA_STATE.get_or_init(|| Mutex::new(E2eOllamaState::default()))
}

fn e2e_ollama_status(selected_model: String, recommended_model: String) -> OllamaStatus {
    let state = e2e_ollama_state()
        .lock()
        .map(|state| state.clone())
        .unwrap_or_default();
    ollama_status_from(
        selected_model,
        state.installed,
        state.installed,
        state.models,
        recommended_model,
    )
}

fn e2e_install_ollama() {
    // Native e2e must prove the first-open install command path without
    // mutating the developer/CI machine by running brew, curl, or winget.
    if let Ok(mut state) = e2e_ollama_state().lock() {
        state.installed = true;
    }
}

fn e2e_pull_model(app: &tauri::AppHandle, model: String) {
    // E2E emits deterministic chunks to prove the frontend progress pipe
    // without pulling a real model or depending on developer network speed.
    emit_ollama_progress(
        app,
        OllamaProgressEvent {
            model: model.clone(),
            status: "pulling manifest".to_string(),
            digest: None,
            total: Some(1_000),
            completed: Some(500),
        },
    );
    record_e2e_pulled_model(model);
}

fn record_e2e_pulled_model(model: String) {
    // Pull is represented as native state so status can progress
    // missing -> available -> ready through the same Tauri commands.
    if let Ok(mut state) = e2e_ollama_state().lock() {
        state.installed = true;
        if !state.models.iter().any(|existing| existing == &model) {
            state.models.push(model);
        }
    }
}

fn e2e_delete_model(model: &str) -> Vec<String> {
    if let Ok(mut state) = e2e_ollama_state().lock() {
        let targets = matching_ollama_tags(&state.models, model);
        state.models.retain(|existing| !targets.contains(existing));
        targets
    } else {
        Vec::new()
    }
}

fn recommended_model(app: &tauri::AppHandle) -> String {
    crate::assistant_setup::hardware_candidates(app).ok().and_then(|choices| choices.first().map(|c| c.model.to_string())).unwrap_or_default()
}

fn system_memory_gb() -> Option<u64> {
    system_memory_bytes().map(|bytes| bytes / 1024 / 1024 / 1024)
}

pub(crate) fn system_memory_bytes() -> Option<u64> {
    if let Some(bytes) =
        memory_bytes_override_from_env(env::var("OPENRTC_ASSISTANT_TEST_MEMORY_BYTES").ok())
    {
        return Some(bytes);
    }
    if cfg!(target_os = "macos") {
        command_stdout("sysctl", &["-n", "hw.memsize"])?
            .trim()
            .parse()
            .ok()
    } else if cfg!(target_os = "linux") {
        let meminfo = fs::read_to_string("/proc/meminfo").ok()?;
        let kb = meminfo
            .lines()
            .find_map(|line| line.strip_prefix("MemTotal:"))
            .and_then(|line| line.split_whitespace().next())
            .and_then(|value| value.parse::<u64>().ok())?;
        Some(kb * 1024)
    } else if cfg!(target_os = "windows") {
        windows_memory().map(|(total, _)| total)
    } else {
        None
    }
}

/// Total and available physical memory. Asked on every status read, so never through a shell.
#[cfg(windows)]
pub(crate) fn windows_memory() -> Option<(u64, u64)> {
    use windows_sys::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
    let mut status: MEMORYSTATUSEX = unsafe { std::mem::zeroed() };
    status.dwLength = std::mem::size_of::<MEMORYSTATUSEX>() as u32;
    (unsafe { GlobalMemoryStatusEx(&mut status) } != 0).then_some((status.ullTotalPhys, status.ullAvailPhys))
}

#[cfg(not(windows))]
pub(crate) fn windows_memory() -> Option<(u64, u64)> { None }

fn memory_bytes_override_from_env(value: Option<String>) -> Option<u64> {
    // Test lanes use this to prove first-open model auto-selection without
    // forcing every developer machine to pull the largest recommended model.
    value
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .and_then(|value| value.parse::<u64>().ok())
        .filter(|bytes| *bytes > 0)
}

fn command_stdout(command: &str, args: &[&str]) -> Option<String> {
    let output = crate::hidden_process::command(command).args(args).output().ok()?;
    if !output.status.success() {
        return None;
    }
    Some(String::from_utf8_lossy(&output.stdout).to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    #[test]
    fn windows_reports_its_memory_without_starting_a_process() {
        let (total, available) = windows_memory().unwrap();
        assert!(total > 1 << 30 && available > 0 && available < total);
    }

    #[test]
    fn copies_of_a_source_include_gpu_capped_and_earlier_context_copies() {
        assert!(is_copy_of("avatar-qwen3-8b:0123456789ab-g20", "qwen3:8b"));
        assert!(is_copy_of("avatar-qwen3-8b:0123456789ab-64k", "qwen3:8b"));
        assert!(is_copy_of("avatar-qwen3-8b:0123456789ab-64k-g20", "qwen3:8b"));
        assert!(!is_copy_of("avatar-qwen3-8b:0123456789ab-64k-gx", "qwen3:8b"));
        assert!(!is_copy_of("avatar-qwen3-4b:0123456789ab-g20", "qwen3:8b"));
    }

    #[test]
    fn external_runtime_is_explicit_and_loopback_only() {
        let (endpoint, model) =
            external_local_model_from("llamacpp", "bonsai2:27b", "http://127.0.0.1:8080/v1")
                .unwrap();
        assert_eq!(model, "bonsai2:27b");
        assert_eq!(
            endpoint.join("models").unwrap().as_str(),
            "http://127.0.0.1:8080/v1/models"
        );
        assert!(
            external_local_model_from("ollama", "bonsai2:27b", "http://127.0.0.1:8080/v1")
                .is_none()
        );
        assert!(
            external_local_model_from("llamacpp", "bonsai2:27b", "http://example.com/v1").is_none()
        );
        assert!(external_local_model_from("llamacpp", "", "http://127.0.0.1:8080/v1").is_none());
    }

    #[tokio::test]
    async fn reads_external_local_model_inventory() {
        use std::io::{Read, Write};

        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = [0u8; 1024];
            let read = stream.read(&mut request).unwrap();
            assert!(String::from_utf8_lossy(&request[..read]).starts_with("GET /v1/models "));
            let body = r#"{"data":[{"id":"bonsai2:27b"}]}"#;
            write!(
                stream,
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(), body,
            ).unwrap();
        });

        let endpoint = url::Url::parse(&format!("http://{address}/v1/")).unwrap();
        let (reachable, models) = list_external_models(&endpoint).await;
        server.join().unwrap();
        assert!(reachable);
        assert_eq!(models, ["bonsai2:27b"]);
    }

    #[tokio::test]
    async fn model_details_join_installed_tags_with_their_configuration() {
        use std::io::{Read, Write};

        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            for body in [
                r#"{"models":[{"name":"qwen3.8:27b","size":17}]}"#,
                r#"{"parameters":"num_ctx 262144","details":{"quantization_level":"Q4_K_M"},"model_info":{"qwen3.context_length":262144}}"#,
            ] {
                let (mut stream, _) = listener.accept().unwrap();
                let mut request = [0u8; 1024];
                let _ = stream.read(&mut request).unwrap();
                write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
            }
        });
        let details = model_details_at(&format!("http://{address}")).await.unwrap();
        server.join().unwrap();
        assert_eq!(serde_json::to_value(details).unwrap(), serde_json::json!([
            {"model": "qwen3.8:27b", "installedBytes": 17, "quantization": "Q4_K_M", "contextTokens": 262144, "nativeContextTokens": 262144}
        ]));
    }

    #[tokio::test]
    async fn reads_the_running_server_version_from_api_version() {
        use std::io::{Read, Write};

        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = [0u8; 1024];
            let read = stream.read(&mut request).unwrap();
            assert!(String::from_utf8_lossy(&request[..read]).starts_with("GET /api/version "));
            let body = r#"{"version":"0.40.19"}"#;
            write!(
                stream,
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(), body,
            ).unwrap();
        });

        let version = server_version_at(&format!("http://{address}")).await;
        server.join().unwrap();
        assert_eq!(version.as_deref(), Some("0.40.19"));
        // A stopped server reports nothing, so the desktop does not claim a version.
        assert_eq!(server_version_at("http://127.0.0.1:9").await, None);
    }

    #[test]
    fn builds_status_from_real_model_inventory() {
        let status = ollama_status_from(
            "qwen3.5:9b".to_string(),
            true,
            true,
            vec!["qwen3.5:2b".to_string(), "qwen3.5:9b".to_string()],
            "qwen3.5:9b".to_string(),
        );
        assert_eq!(status.status, "ready");
        assert!(status.server_reachable);

        let status = ollama_status_from(
            "qwen3.6:27b".to_string(),
            true,
            true,
            vec!["qwen3.5:2b".to_string()],
            "qwen3.5:9b".to_string(),
        );
        assert_eq!(status.status, "available");

        let status = ollama_status_from(
            "qwen3.6:27b".to_string(),
            false,
            false,
            Vec::new(),
            "qwen3.5:2b".to_string(),
        );
        assert_eq!(status.status, "missing");
    }

    #[test]
    fn e2e_ollama_lifecycle_reaches_ready_without_real_install_side_effects() {
        let selected = "qwen3.5:9b".to_string();
        let recommended = "qwen3.5:9b".to_string();
        *e2e_ollama_state().lock().expect("e2e state lock") = E2eOllamaState::default();

        let missing = e2e_ollama_status(selected.clone(), recommended.clone());
        assert_eq!(missing.status, "missing");
        assert!(!missing.installed);

        e2e_install_ollama();
        let available = e2e_ollama_status(selected.clone(), recommended.clone());
        assert_eq!(available.status, "available");
        assert!(available.installed);
        assert!(available.server_reachable);

        record_e2e_pulled_model(selected.clone());
        let ready = e2e_ollama_status(selected, recommended);
        assert_eq!(ready.status, "ready");
        assert_eq!(ready.models, ["qwen3.5:9b"]);
    }

    #[test]
    fn accepts_test_memory_override_for_recommendation() {
        assert_eq!(
            memory_bytes_override_from_env(Some((8_u64 * 1024 * 1024 * 1024).to_string())),
            Some(8_u64 * 1024 * 1024 * 1024),
        );
        assert_eq!(memory_bytes_override_from_env(Some("0".to_string())), None);
        assert_eq!(
            memory_bytes_override_from_env(Some("not-a-number".to_string())),
            None
        );
    }

    #[test]
    fn trims_ollama_endpoint_from_env() {
        assert_eq!(
            ollama_endpoint_from_env(Some(" http://localhost:11434/ ".to_string())),
            "http://localhost:11434/",
        );
        assert_eq!(
            ollama_endpoint_from_env(Some(" ".to_string())),
            "http://127.0.0.1:11434",
        );
        assert_eq!(ollama_endpoint_from_env(None), "http://127.0.0.1:11434");
        for (configured, expected) in [
            ("localhost:11434", "http://localhost:11434"),
            ("localhost", "http://localhost:11434"),
            ("0.0.0.0:11434", "http://127.0.0.1:11434"),
            ("[::]:11434", "http://[::1]:11434"),
            ("::1", "http://[::1]:11434"),
            ("model-host:11435", "http://model-host:11435"),
            ("https://models.example.com", "https://models.example.com"),
        ] {
            assert_eq!(ollama_endpoint_from_env(Some(configured.into())), expected);
        }
    }

    #[tokio::test]
    async fn delete_model_unloads_clears_pinned_residency_and_deletes_source_and_64k_alias() {
        use std::io::{Read, Write};
        use std::sync::{Arc, Mutex};

        let dir = tempfile::tempdir().unwrap();
        let residency = dir.path().join(crate::ollama_residency::SETTINGS_FILE);
        fs::write(
            &residency,
            serde_json::json!({
                "enabled": true,
                "model": "avatar-qwen4-35b-a3b:0123456789ab-64k"
            })
            .to_string(),
        )
        .unwrap();

        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let endpoint = format!("http://{}", listener.local_addr().unwrap());
        let recorded = Arc::new(Mutex::new(Vec::<(String, Option<serde_json::Value>)>::new()));
        let log = recorded.clone();
        let server = std::thread::spawn(move || {
            for _ in 0..5 {
                let (mut stream, _) = listener.accept().unwrap();
                let mut raw = Vec::new();
                let mut chunk = [0u8; 4096];
                let header_end = loop {
                    let n = stream.read(&mut chunk).unwrap();
                    assert!(n > 0);
                    raw.extend_from_slice(&chunk[..n]);
                    if let Some(pos) = raw.windows(4).position(|window| window == b"\r\n\r\n") {
                        break pos;
                    }
                };
                let headers = String::from_utf8_lossy(&raw[..header_end]).to_string();
                let content_length = headers
                    .lines()
                    .find_map(|line| {
                        let (name, value) = line.split_once(':')?;
                        name.eq_ignore_ascii_case("content-length")
                            .then(|| value.trim().parse::<usize>().ok())
                            .flatten()
                    })
                    .unwrap_or(0);
                while raw.len() < header_end + 4 + content_length {
                    let n = stream.read(&mut chunk).unwrap();
                    assert!(n > 0);
                    raw.extend_from_slice(&chunk[..n]);
                }
                let request_line = headers.lines().next().unwrap().to_string();
                let body_bytes = &raw[header_end + 4..header_end + 4 + content_length];
                let body = if body_bytes.is_empty() {
                    None
                } else {
                    Some(serde_json::from_slice::<serde_json::Value>(body_bytes).unwrap())
                };
                log.lock().unwrap().push((request_line.clone(), body));
                let (status_line, reply) = if request_line.starts_with("GET /api/tags ") {
                    (
                        "200 OK",
                        r#"{"models":[{"name":"qwen4:35b-a3b"},{"name":"avatar-qwen4-35b-a3b:0123456789ab-64k"},{"name":"qwen3.5:4b"}]}"#,
                    )
                } else if request_line.starts_with("POST /api/generate ") {
                    ("200 OK", r#"{"done":true}"#)
                } else if request_line.starts_with("DELETE /api/delete ") {
                    ("200 OK", r#"{}"#)
                } else {
                    ("404 Not Found", r#"{"error":"unexpected"}"#)
                };
                write!(
                    stream,
                    "HTTP/1.1 {status_line}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{reply}",
                    reply.len()
                )
                .unwrap();
            }
        });

        let removed = delete_model_at(&endpoint, &residency, "qwen4:35b-a3b")
            .await
            .unwrap();
        server.join().unwrap();

        assert_eq!(
            removed,
            vec![
                "avatar-qwen4-35b-a3b:0123456789ab-64k".to_string(),
                "qwen4:35b-a3b".to_string(),
            ]
        );
        let calls = recorded.lock().unwrap();
        assert!(calls[0].0.starts_with("GET /api/tags "));
        assert!(calls[1].0.starts_with("POST /api/generate "));
        assert_eq!(
            calls[1].1,
            Some(serde_json::json!({
                "model": "avatar-qwen4-35b-a3b:0123456789ab-64k",
                "prompt": "",
                "keep_alive": 0
            }))
        );
        assert!(calls[2].0.starts_with("DELETE /api/delete "));
        assert_eq!(
            calls[2].1,
            Some(serde_json::json!({ "name": "avatar-qwen4-35b-a3b:0123456789ab-64k" }))
        );
        assert!(calls[3].0.starts_with("POST /api/generate "));
        assert_eq!(
            calls[3].1,
            Some(serde_json::json!({
                "model": "qwen4:35b-a3b",
                "prompt": "",
                "keep_alive": 0
            }))
        );
        assert!(calls[4].0.starts_with("DELETE /api/delete "));
        assert_eq!(
            calls[4].1,
            Some(serde_json::json!({ "name": "qwen4:35b-a3b" }))
        );

        // pinned_model is cleared while keep_model_ready stays true.
        let saved: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(&residency).unwrap()).unwrap();
        assert_eq!(saved["enabled"], true);
        assert!(saved["model"].is_null());

        // Rejects empty/invalid model identifiers before touching the server.
        assert!(delete_model_at(&endpoint, &residency, "   ").await.is_err());
        assert!(delete_model_at(&endpoint, &residency, "qwen4 35b").await.is_err());
    }

}
