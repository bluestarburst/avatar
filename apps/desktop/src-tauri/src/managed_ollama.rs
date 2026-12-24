//! Installation and service ownership only. Inference and model management stay in Ollama.
use fs2::available_space;
use serde::Serialize;
use std::{fs, io::Read, path::{Path, PathBuf}, process::Stdio, time::Duration};
use tauri::{Emitter, Manager};

/// The release a new managed install gets.
pub const VERSION: &str = "0.40.25";
/// Minimum managed server: Qwen 4 needs it, as do Bonsai 2 (Q2_0) and Inkling 2 Mini.
const MINIMUM: &str = "0.40.21";
const MAC_SHA256: &str = "156f23311c9c6fe4c103f9f8dcbb9333856993d670991ab77205cfe23eadd988";
/// `ollama-windows-amd64.zip` from the v0.40.25 release asset digest (CUDA runtime included).
const WINDOWS_AMD64_SHA256: &str = "200af8fb0c11526e1f35fff6302edd18908e571da77d30a228eeed49a73b0ec1";
const ACTIVE_MANAGED_VERSION: &str = "active-version";
const RELEASE_ASSET: &str = if cfg!(windows) { "ollama-windows-amd64.zip" } else { "ollama-darwin.tgz" };
pub const BINARY: &str = if cfg!(windows) { "ollama.exe" } else { "ollama" };
/// Platforms with a checksum-pinned managed package.
const MANAGED_SUPPORTED: bool = cfg!(any(target_os = "macos", all(target_os = "windows", target_arch = "x86_64")));
fn release_binary(root: &Path, version: &str) -> PathBuf {
    root.join("releases").join(version).join(BINARY)
}
fn managed_binary(root: &Path) -> PathBuf {
    if let Ok(version) = fs::read_to_string(root.join(ACTIVE_MANAGED_VERSION)) {
        if crate::hermes_backend::parse_semver(&version) >= crate::hermes_backend::parse_semver(MINIMUM) {
            let active = release_binary(root, &version);
            if active.is_file() { return active; }
        }
    }
    release_binary(root, VERSION)
}
const GIB: u64 = 1 << 30;
pub const CONTEXT: u64 = 65_536; // Hermes' native minimum, not a fabricated small-context override.

#[derive(Clone, Copy, Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Candidate {
    pub model: &'static str,
    pub parameters_billions: f32,
    pub download_bytes: u64,
    /// Conservative weights + 64K context + inference overhead, subject to a live check.
    pub working_bytes: u64,
}
pub const CATALOG: [Candidate; 4] = [
    Candidate { model: "qwen3.5:0.8b", parameters_billions: 0.8, download_bytes: 1_000_000_000, working_bytes: 3 * GIB },
    Candidate { model: "qwen3.5:2b", parameters_billions: 2.0, download_bytes: 2_000_000_000, working_bytes: 5 * GIB },
    Candidate { model: "qwen3.5:4b", parameters_billions: 4.0, download_bytes: 3_400_000_000, working_bytes: 8 * GIB },
    Candidate { model: "qwen3:8b", parameters_billions: 8.0, download_bytes: 5_300_000_000, working_bytes: 20 * GIB },
];

pub fn candidates(total: u64, available: u64, disk: u64, accelerated: bool) -> Vec<Candidate> {
    let budget = memory_budget(total, available);
    // 0.8B and 2B remain available for explicit selection and integration smoke tests.
    // The real Hermes conversation/handoff suite failed on them, so metadata and
    // a successful API tool call cannot qualify it as an automatic assistant.
    CATALOG.into_iter().rev().filter(|c| !matches!(c.model, "qwen3.5:0.8b" | "qwen3.5:2b") && c.working_bytes <= budget
        && c.download_bytes.saturating_mul(2).saturating_add(2 * GIB) <= disk
        && (accelerated || c.parameters_billions <= 2.0)).collect()
}

pub(crate) fn memory_budget(total: u64, available: u64) -> u64 {
    let reserve = (4 * GIB).max(total.saturating_mul(30) / 100);
    total.saturating_sub(reserve).min(available.saturating_sub(2 * GIB))
}

pub fn root(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    app.path().app_data_dir().map(|p| p.join("ollama")).map_err(|e| e.to_string())
}

pub fn find_executable(app: &tauri::AppHandle) -> Option<PathBuf> {
    use crate::runtime_installations::{Runtime, Selection};
    match crate::runtime_installations::read(app, Runtime::Ollama) {
        Ok(Some(Selection::Existing { executable })) => return executable.is_file().then_some(executable),
        Ok(Some(Selection::Managed)) => return root(app).ok().map(|p| managed_binary(&p)).filter(|p| p.is_file()),
        Err(_) => return None,
        Ok(None) => {},
    }
    // An established managed installation remains selected until the user changes it.
    let managed = managed_binary(&root(app).ok()?);
    if managed.is_file() { return Some(managed); }
    external_executables().into_iter().next()
}

fn external_executables() -> Vec<PathBuf> {
    let mut paths = Vec::new();
    if let Some(path) = std::env::var_os("OLLAMA_EXECUTABLE") { paths.push(PathBuf::from(path)); }
    if let Some(home) = std::env::var_os("HOME") {
        paths.push(PathBuf::from(home).join("Applications/Ollama.app/Contents/Resources/ollama"));
    }
    paths.extend(["/Applications/Ollama.app/Contents/Resources/ollama", "/opt/homebrew/bin/ollama", "/usr/local/bin/ollama", "/usr/bin/ollama"].map(PathBuf::from));
    if let Some(path) = std::env::var_os("PATH") {
        paths.extend(std::env::split_paths(&path).map(|p| p.join(if cfg!(windows) { "ollama.exe" } else { "ollama" })));
    }
    let mut found = Vec::new();
    for path in paths.into_iter().filter_map(|p| fs::canonicalize(p).ok()).filter(|p| p.is_file()) {
        if !found.contains(&path) { found.push(path); }
    }
    found
}

pub(crate) fn installations(app: &tauri::AppHandle) -> Result<(Vec<crate::runtime_installations::Selection>, String), String> {
    use crate::runtime_installations::Selection;
    let managed_root = root(app)?;
    let managed_root = fs::canonicalize(&managed_root).unwrap_or(managed_root);
    let mut result: Vec<_> = external_executables().into_iter().map(|executable| Selection::Existing { executable }).collect();
    if managed_binary(&managed_root).is_file() { result.insert(0, Selection::Managed); }
    #[cfg(target_os = "macos")]
    if let Ok(server) = listening_process(&crate::llm_backend::ollama_endpoint()) {
        if server.executable.file_name().is_some_and(|name| name == "ollama") && !server.executable.starts_with(&managed_root) {
            let candidate = Selection::Existing { executable: server.executable };
            if !result.contains(&candidate) { result.push(candidate); }
        }
    }
    let models = std::env::var_os("OLLAMA_MODELS").map(PathBuf::from).or_else(|| std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".ollama/models"))).unwrap_or_default();
    Ok((result, models.display().to_string()))
}

fn remember(app: &tauri::AppHandle, executable: &Path) -> Result<(), String> {
    use crate::runtime_installations::{Runtime, Selection};
    let executable = fs::canonicalize(executable).map_err(|e| e.to_string())?;
    let managed_root = root(app)?;
    let managed_root = fs::canonicalize(&managed_root).unwrap_or(managed_root);
    let managed = managed_binary(&managed_root);
    let selection = if fs::canonicalize(&managed).ok().as_ref() == Some(&executable) { Selection::Managed }
        else if executable.starts_with(&managed_root) { owned_release(&managed_root, &executable)?; Selection::Managed }
        else { Selection::Existing { executable } };
    crate::runtime_installations::remember(app, Runtime::Ollama, &selection)
}

/// Settings for an Ollama server Avatar starts. `/v1` requests cannot set a
/// context length, so the server's default window is the one Hermes gets. An
/// external installation keeps its owner's settings; only a missing window is filled.
fn serving_env(managed: bool, context_configured: bool) -> Vec<(&'static str, String)> {
    let mut env = Vec::new();
    if managed || !context_configured { env.push(("OLLAMA_CONTEXT_LENGTH", CONTEXT.to_string())); }
    if managed {
        env.push(("OLLAMA_FLASH_ATTENTION", "1".into()));
        env.push(("OLLAMA_KV_CACHE_TYPE", "q8_0".into()));
    }
    env
}

async fn server_env(app: &tauri::AppHandle, managed: bool) -> Vec<(&'static str, String)> {
    let mut env = serving_env(managed, std::env::var_os("OLLAMA_CONTEXT_LENGTH").is_some());
    if managed { env.extend(crate::vram_budget::serve_env(app).await); }
    env
}

/// Load `model` the way Hermes' `/v1` requests will, with no per-request context,
/// and return the window the server gave it. `verify` also requires a non-empty
/// reply: a pull or listing cannot prove this Ollama can run the format.
pub(crate) async fn load_at(model: &str, endpoint: &str, verify: bool, keep_alive: Option<i64>) -> Result<Option<u64>, String> {
    if local_endpoint(endpoint)? { repair_stop_parameters_at(model, endpoint).await?; }
    let client = reqwest::Client::builder().timeout(Duration::from_secs(300)).build().map_err(|e| e.to_string())?;
    let base = endpoint.trim_end_matches('/');
    let (path, mut body) = if verify {
        ("api/chat", serde_json::json!({"model": model, "stream": false, "options": {"num_predict": 8},
            "messages": [{"role": "user", "content": "Reply OK."}]}))
    } else {
        ("api/generate", serde_json::json!({"model": model, "prompt": "", "stream": false}))
    };
    if let Some(seconds) = keep_alive { body["keep_alive"] = serde_json::json!(seconds); }
    let response = client.post(format!("{base}/{path}")).json(&body).send().await
        .map_err(|_| "Ollama did not respond while loading the model.")?;
    let succeeded = response.status().is_success();
    let result: serde_json::Value = response.json().await.map_err(|_| "Ollama returned an invalid model load response.")?;
    if !succeeded {
        let reason = result["error"].as_str().unwrap_or("check the engine and available memory, then retry.");
        return Err(format!("Ollama could not load {model}: {reason}"));
    }
    let text = |field: &str| !result["message"][field].as_str().unwrap_or("").trim().is_empty();
    if verify && (result["done"] != true || result["eval_count"].as_u64().unwrap_or(0) == 0 || !(text("content") || text("thinking"))) {
        return Err("Ollama could not generate with this model. Check the engine and available memory, then retry setup.".into());
    }
    served_context_at(&client, base, model).await
}

/// The context window of the loaded `model`, when Ollama reports one.
pub(crate) async fn served_context_at(client: &reqwest::Client, endpoint: &str, model: &str) -> Result<Option<u64>, String> {
    let loaded: serde_json::Value = client.get(format!("{}/api/ps", endpoint.trim_end_matches('/')))
        .send().await.map_err(|e| e.to_string())?.error_for_status().map_err(|e| e.to_string())?
        .json().await.map_err(|e| e.to_string())?;
    Ok(tagged(&loaded, model).and_then(|entry| entry["context_length"].as_u64()))
}

/// Load a chosen model and fail unless Hermes gets at least `context` (64K or more).
pub(crate) async fn load_model_at(
    model: &str, endpoint: &str, verify: bool, keep_alive: Option<i64>, context: Option<u64>,
) -> Result<(), String> {
    let required = context.unwrap_or(CONTEXT).max(CONTEXT);
    match load_at(model, endpoint, verify, keep_alive).await? {
        Some(served) if served < required => Err(format!(
            "Ollama serves {model} with a {served}-token context, but Hermes needs {required}. Raise the context length in Ollama's settings (or set OLLAMA_CONTEXT_LENGTH={required}) and restart Ollama, or choose a model that supports it."
        )),
        _ => Ok(()),
    }
}

/// The `/api/tags` or `/api/ps` entry for `model`, with or without its `:latest` tag.
fn tagged<'a>(listing: &'a serde_json::Value, model: &str) -> Option<&'a serde_json::Value> {
    let canonical = crate::ollama_residency::canonical_ollama_tag(model);
    listing["models"].as_array()?.iter().find(|entry| ["name", "model"].iter()
        .any(|key| entry[*key] == model || entry[*key] == canonical.as_str()))
}

fn parse_stop_parameters(parameters: &str) -> Vec<String> {
    let mut stops = Vec::new();
    for line in parameters.lines() {
        let trimmed = line.trim();
        let Some(rest) = trimmed.strip_prefix("stop") else { continue; };
        if !rest.starts_with(char::is_whitespace) { continue; }
        let raw = rest.trim();
        if raw.is_empty() { continue; }
        let value = serde_json::from_str::<String>(raw)
            .unwrap_or_else(|_| raw.trim_matches('"').to_string());
        if !value.is_empty() && !stops.contains(&value) {
            stops.push(value);
        }
    }
    stops
}

fn has_context_parameter(parameters: &str) -> bool {
    crate::ollama_residency::context_parameter(parameters) == Some(CONTEXT)
}

/// HuggingFace's Ollama manifest for Inkling 2 Mini exports legacy Go-template
/// stop strings (`<|message_model|>`, `<|content_text|>`, `<|end_message|>`)
/// that collide with its GGUF Jinja chat template, causing `/api/chat` and
/// `/v1/chat/completions` to halt on token #1 with an empty reply.
fn sanitized_stop_parameters(metadata: &serde_json::Value) -> Option<Vec<String>> {
    let architecture = metadata["model_info"]["general.architecture"]
        .as_str()
        .or_else(|| metadata["details"]["family"].as_str())
        .unwrap_or("");
    let template = metadata["template"].as_str().unwrap_or("");
    let is_inkling2 = architecture.to_ascii_lowercase().starts_with("inkling2")
        || (template.contains("<|content_model_end_sampling|>")
            && template.contains("<|message_model|>"));
    if !is_inkling2 {
        return None;
    }
    let current = metadata["parameters"]
        .as_str()
        .map(parse_stop_parameters)
        .unwrap_or_default();
    let is_broken = |token: &str| {
        matches!(
            token,
            "<|message_model|>"
                | "<|content_text|>"
                | "<|content_thinking|>"
                | "<|content_invoke_tool_json|>"
                | "<|end_message|>"
        ) || token.contains("<|content_text|>")
    };
    if !current.iter().any(|token| is_broken(token)) {
        return None;
    }
    let mut safe: Vec<String> = current
        .into_iter()
        .filter(|token| !is_broken(token))
        .collect();
    if !safe.iter().any(|token| token == "<|content_model_end_sampling|>") {
        safe.push("<|content_model_end_sampling|>".to_string());
    }
    Some(safe)
}

/// Rewrite a downloaded model's broken stop strings under its own name. Ollama
/// reuses the weights and keeps the model's other parameters.
async fn repair_stop_parameters_at(model: &str, endpoint: &str) -> Result<bool, String> {
    let client = reqwest::Client::builder().timeout(Duration::from_secs(90)).build().map_err(|e| e.to_string())?;
    let base = endpoint.trim_end_matches('/');
    let show = client.post(format!("{base}/api/show")).json(&serde_json::json!({"model":model})).send().await.map_err(|e| e.to_string())?;
    if !show.status().is_success() { return Ok(false); }
    let value: serde_json::Value = show.json().await.map_err(|e| e.to_string())?;
    let Some(stops) = sanitized_stop_parameters(&value) else { return Ok(false); };
    let result: serde_json::Value = client.post(format!("{base}/api/create"))
        .json(&serde_json::json!({"from": model, "model": model, "parameters": {"stop": stops}, "stream": false}))
        .send().await.map_err(|e| e.to_string())?.error_for_status().map_err(|e| e.to_string())?
        .json().await.map_err(|e| e.to_string())?;
    if result["status"] != "success" { return Err("Ollama did not confirm the repaired model configuration.".into()); }
    // A runner loaded with the old stop strings would keep returning empty replies.
    let _ = client.post(format!("{base}/api/generate")).json(&serde_json::json!({"model": model, "keep_alive": 0})).send().await;
    Ok(true)
}

/// GPU memory a llama.cpp runner needs beyond weights and the context cache.
const GPU_RUNTIME_OVERHEAD_BYTES: u64 = 768 << 20;

/// f16 key/value cache for a context window, from Ollama's `/api/show` model info.
fn context_cache_bytes(model_info: &serde_json::Value, context: u64) -> Option<u64> {
    let architecture = model_info["general.architecture"].as_str()?;
    let field = |name: &str| {
        let value = &model_info[format!("{architecture}.{name}")];
        // Some architectures report one value per layer.
        value.as_u64().or_else(|| value.as_array()?.iter().filter_map(serde_json::Value::as_u64).max())
    };
    let blocks = field("block_count")?;
    let heads = field("attention.head_count")?.max(1);
    let kv_heads = field("attention.head_count_kv").unwrap_or(heads);
    let head_size = field("embedding_length").map(|width| width / heads);
    let key = field("attention.key_length").or(head_size)?;
    let value = field("attention.value_length").unwrap_or(key);
    let per_token = |key: u64, value: u64| kv_heads.saturating_mul(key + value).saturating_mul(2);
    // Sliding-window layers (pattern `true`) cache only the window, not the whole context.
    let pattern = model_info[format!("{architecture}.attention.sliding_window_pattern")].as_array();
    if let (Some(pattern), Some(window)) = (pattern, field("attention.sliding_window")) {
        let windowed = pattern.iter().filter(|layer| layer.as_bool() == Some(true)).count() as u64;
        let full = blocks.saturating_sub(windowed);
        let swa = per_token(field("attention.key_length_swa").unwrap_or(key), field("attention.value_length_swa").unwrap_or(value));
        return Some(context.saturating_mul(full).saturating_mul(per_token(key, value))
            .saturating_add(window.min(context).saturating_mul(windowed).saturating_mul(swa)));
    }
    // Hybrid models keep a cache only in every `full_attention_interval`-th layer.
    let cached_blocks = field("full_attention_interval").filter(|interval| *interval > 1)
        .map_or(blocks, |interval| blocks.div_ceil(interval));
    Some(context.saturating_mul(cached_blocks).saturating_mul(per_token(key, value)))
}

/// Layers to keep on the GPU so a model stays within `cap_bytes`, or `None`
/// when the whole model already fits and needs no offload.
pub(crate) fn capped_gpu_layers(weight_bytes: u64, cache_bytes: u64, blocks: u64, cap_bytes: u64) -> Option<u64> {
    let layered = weight_bytes.saturating_add(cache_bytes);
    if blocks == 0 || layered == 0 || layered.saturating_add(GPU_RUNTIME_OVERHEAD_BYTES) <= cap_bytes { return None; }
    let available = u128::from(cap_bytes.saturating_sub(GPU_RUNTIME_OVERHEAD_BYTES));
    Some(((available * u128::from(blocks) / u128::from(layered)) as u64).min(blocks))
}

/// The installed tag an Avatar copy (`avatar-<source with : . / as ->:…`) was made from.
fn copied_source<'a>(model: &str, tags: &'a serde_json::Value) -> Option<&'a str> {
    let encoded = model.strip_prefix("avatar-")?.rsplit_once(':')?.0;
    let sanitize = |name: &str| name.replace([':', '.', '/'], "-");
    tags["models"].as_array()?.iter().filter_map(|entry| entry["name"].as_str())
        .find(|name| !name.starts_with("avatar-")
            && (sanitize(name) == encoded || name.strip_suffix(":latest").is_some_and(|bare| sanitize(bare) == encoded)))
}

/// `model` itself when it fits `cap_bytes` of GPU memory, otherwise a copy with
/// `num_gpu` so its extra layers run from system RAM. Per-request layer counts are
/// ignored by `/v1`, so the cap has to live in the model. Remote endpoints are
/// left to their owner.
///
/// A model without its own `num_ctx` gets the server's window, which an Ollama
/// Avatar did not start may set above 64K. `/api/ps` shows that window once the
/// model is loaded, and the 64K copy made for it stays the route afterwards.
pub(crate) async fn prepare_vram_capped_model_at(model: &str, cap_bytes: u64, endpoint: &str) -> Result<String, String> {
    if !local_endpoint(endpoint)? { return Ok(model.into()); }
    let client = reqwest::Client::builder().timeout(Duration::from_secs(90)).build().map_err(|e| e.to_string())?;
    let url = endpoint.trim_end_matches('/');
    let tags: serde_json::Value = client.get(format!("{url}/api/tags")).send().await.map_err(|e| e.to_string())?
        .error_for_status().map_err(|e| e.to_string())?.json().await.map_err(|e| e.to_string())?;
    let source = if model.starts_with("avatar-") {
        match copied_source(model, &tags) { Some(source) => source, None => return Ok(model.into()) }
    } else { model };
    let entry = tagged(&tags, source).ok_or("The downloaded model could not be identified.")?;
    let metadata: serde_json::Value = client.post(format!("{url}/api/show")).json(&serde_json::json!({"model": source}))
        .send().await.map_err(|e| e.to_string())?.error_for_status().map_err(|e| e.to_string())?.json().await.map_err(|e| e.to_string())?;
    let info = &metadata["model_info"];
    let blocks = info["general.architecture"].as_str()
        .and_then(|architecture| info[format!("{architecture}.block_count")].as_u64());
    // The source is served at its own `num_ctx` when it has one.
    let own_window = metadata["parameters"].as_str().and_then(crate::ollama_residency::context_parameter);
    let window = match own_window {
        Some(window) => window,
        None => served_context_at(&client, url, source).await?.unwrap_or(CONTEXT),
    }.max(CONTEXT);
    let (Some(weights), Some(blocks), Some(cache), Some(copy_cache)) =
        (entry["size"].as_u64(), blocks, context_cache_bytes(info, window), context_cache_bytes(info, CONTEXT))
    else {
        // Without layer metadata Avatar cannot size an offload; the host-wide cap still applies.
        return Ok(source.into());
    };
    let fits = capped_gpu_layers(weights, cache, blocks, cap_bytes).is_none();
    if fits && own_window.is_some() { return Ok(source.into()); }
    // The copy serves 64K. If that alone fits, every layer (and the output layer) stays on the GPU.
    let layers = capped_gpu_layers(weights, copy_cache, blocks, cap_bytes).unwrap_or(blocks + 1);
    let digest = entry["digest"].as_str()
        .filter(|digest| digest.len() == 64 && digest.bytes().all(|byte| byte.is_ascii_hexdigit()))
        .ok_or("Ollama returned an invalid model identity.")?;
    let alias = format!("avatar-{}:{}-g{layers}", source.replace([':', '.', '/'], "-"), &digest[..12]);
    let show = client.post(format!("{url}/api/show")).json(&serde_json::json!({"model": alias})).send().await.map_err(|e| e.to_string())?;
    if show.status().is_success() {
        let value: serde_json::Value = show.json().await.map_err(|e| e.to_string())?;
        let parameters = value["parameters"].as_str().unwrap_or("");
        let expected = ["num_gpu".to_string(), layers.to_string()];
        if has_context_parameter(parameters)
            && parameters.lines().any(|line| line.split_whitespace().eq(expected.iter().map(String::as_str))) {
            return Ok(alias);
        }
    } else if show.status() != reqwest::StatusCode::NOT_FOUND {
        return Err("Ollama could not inspect the GPU-capped model configuration.".into());
    }
    // Nothing shows this source over the cap, and no copy was needed before.
    if fits { return Ok(source.into()); }
    let mut parameters = serde_json::json!({"num_ctx": CONTEXT, "num_gpu": layers});
    if let Some(stops) = sanitized_stop_parameters(&metadata) { parameters["stop"] = serde_json::json!(stops); }
    let result: serde_json::Value = client.post(format!("{url}/api/create"))
        .json(&serde_json::json!({"from": source, "model": alias, "parameters": parameters, "stream": false}))
        .send().await.map_err(|e| e.to_string())?.error_for_status().map_err(|e| e.to_string())?.json().await.map_err(|e| e.to_string())?;
    if result["status"] != "success" { return Err("Ollama did not confirm the GPU-capped model configuration.".into()); }
    Ok(alias)
}

/// A checksum-pinned official package, installed without admin rights or developer tools.
static INSTALL_OWNER: std::sync::OnceLock<tokio::sync::Mutex<()>> = std::sync::OnceLock::new();
static SERVICE_OWNER: std::sync::OnceLock<tokio::sync::Mutex<()>> = std::sync::OnceLock::new();

pub async fn install(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let _owner = INSTALL_OWNER.get_or_init(|| tokio::sync::Mutex::new(())).lock().await;
    let _service = SERVICE_OWNER.get_or_init(|| tokio::sync::Mutex::new(())).lock().await;
    use crate::runtime_installations::{Runtime, Selection};
    let selected = crate::runtime_installations::read(app, Runtime::Ollama)?;
    if !matches!(selected, Some(Selection::Managed)) && local_endpoint(&crate::llm_backend::ollama_endpoint())? && crate::llm_backend::endpoint_healthy().await {
        reconcile_healthy_server(app).await?;
    }
    if let Some(path) = find_executable(app) { remember(app, &path)?; return Ok(path); }
    if matches!(selected, Some(Selection::Existing { .. })) { return Err("Your selected Ollama installation is unavailable. Restore it or choose another installation in Settings.".into()); }
    if !MANAGED_SUPPORTED {
        return Err("Automatic local setup is available on macOS and 64-bit Windows. Connect to an existing host or configure a cloud model.".into());
    }
    let executable = install_release_at(&root(app)?, &|completed, total| {
        let _ = app.emit("assistant://component-download", serde_json::json!({"component":"Ollama","total":total,"completed":completed}));
    }).await?;
    remember(app, &executable)?;
    Ok(executable)
}

async fn install_release_at(root: &Path, progress: &(dyn Fn(u64, Option<u64>) + Send + Sync)) -> Result<PathBuf, String> {
    let checksum = if cfg!(windows) { WINDOWS_AMD64_SHA256 } else { MAC_SHA256 };
    install_pinned_release(root, VERSION, checksum, progress).await
}

async fn install_pinned_release(
    root: &Path, version: &str, checksum: &str, progress: &(dyn Fn(u64, Option<u64>) + Send + Sync),
) -> Result<PathBuf, String> {
    let installed = release_binary(root, version);
    if installed.is_file() { return Ok(installed); }
    fs::create_dir_all(&root).map_err(|e| e.to_string())?;
    if available_space(&root).map_err(|e| e.to_string())? < 2 * GIB {
        return Err("Free at least 2 GB of storage to install the local runtime, then retry.".into());
    }
    let archive = root.join(format!("{version}-{RELEASE_ASSET}.part"));
    let client = reqwest::Client::builder().connect_timeout(Duration::from_secs(15)).timeout(Duration::from_secs(1800)).build().map_err(|e| e.to_string())?;
    crate::runtime_download::fetch(&client, &archive, &format!("https://github.com/ollama/ollama/releases/download/v{version}/{RELEASE_ASSET}"), Some(checksum), 2 * GIB, progress).await?;
    let stage = tempfile::Builder::new().prefix("ollama-stage-").tempdir_in(root).map_err(|e| e.to_string())?;
    let stage_path = stage.path().to_owned();
    let archive_copy = archive.clone();
    tauri::async_runtime::spawn_blocking(move || unpack(&archive_copy, &stage_path)).await.map_err(|e| e.to_string())??;
    let binary = stage.path().join(BINARY);
    if native_binary_version(&binary)? != version {
        return Err("The downloaded Ollama runtime failed its version check. Retry setup.".into());
    }
    let destination = root.join("releases").join(version);
    fs::create_dir_all(destination.parent().unwrap()).map_err(|e| e.to_string())?;
    fs::rename(stage.path(), &destination).map_err(|e| e.to_string())?;
    let _ = fs::remove_file(&archive);
    Ok(destination.join(BINARY))
}

fn stable_release_asset(release: &serde_json::Value) -> Result<(&str, &str), String> {
    if release["draft"] != false || release["prerelease"] != false {
        return Err("Ollama did not publish a stable release.".into());
    }
    let version = release["tag_name"].as_str().and_then(|tag| tag.strip_prefix('v'))
        .filter(|version| crate::hermes_backend::parse_semver(version).is_some())
        .ok_or("Ollama's stable release has an invalid version.")?;
    let checksum = release["assets"].as_array().and_then(|assets| assets.iter().find(|asset| asset["name"] == RELEASE_ASSET))
        .and_then(|asset| asset["digest"].as_str()).and_then(|digest| digest.strip_prefix("sha256:"))
        .filter(|digest| digest.len() == 64 && digest.bytes().all(|byte| byte.is_ascii_hexdigit()))
        .ok_or("Ollama's stable release has no verified download for this computer.")?;
    Ok((version, checksum))
}

pub(crate) async fn stage_managed_update(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    use crate::runtime_installations::{Runtime, Selection};
    if !MANAGED_SUPPORTED || !local_endpoint(&crate::llm_backend::ollama_endpoint())? {
        return Err("Managed Ollama updates require macOS or 64-bit Windows and a local service.".into());
    }
    let _owner = INSTALL_OWNER.get_or_init(|| tokio::sync::Mutex::new(())).lock().await;
    if crate::runtime_installations::read(app, Runtime::Ollama)? != Some(Selection::Managed) {
        return Err("Ollama uses an existing installation. Update it outside Assistant.".into());
    }
    let client = reqwest::Client::builder().user_agent("OpenRTC-Avatar").timeout(Duration::from_secs(15))
        .build().map_err(|error| error.to_string())?;
    let release: serde_json::Value = client.get("https://api.github.com/repos/ollama/ollama/releases/latest")
        .send().await.and_then(reqwest::Response::error_for_status)
        .map_err(|error| error.to_string())?.json().await.map_err(|error| error.to_string())?;
    let (version, checksum) = stable_release_asset(&release)?;
    let root = root(app)?;
    let active = managed_binary(&root);
    if active.is_file() && release_version(&active).and_then(crate::hermes_backend::parse_semver)
        > crate::hermes_backend::parse_semver(version) {
        return Ok(active);
    }
    install_pinned_release(&root, version, checksum, &|completed, total| {
        let _ = app.emit("assistant://component-download", serde_json::json!({"component":"Ollama","total":total,"completed":completed}));
    }).await
}

fn release_version(executable: &Path) -> Option<&str> {
    executable.parent()?.file_name()?.to_str()
}

pub(crate) async fn activate_managed_update(app: &tauri::AppHandle, executable: &Path) -> Result<String, String> {
    use crate::runtime_installations::{Runtime, Selection};
    let _owner = SERVICE_OWNER.get_or_init(|| tokio::sync::Mutex::new(())).lock().await;
    let root = root(app)?;
    if crate::runtime_installations::read(app, Runtime::Ollama)? != Some(Selection::Managed) {
        return Err("The selected Ollama installation changed. The active runtime was kept.".into());
    }
    let executable = owned_release(&root, executable)?;
    let version = release_version(&executable).filter(|version| crate::hermes_backend::parse_semver(version).is_some())
        .ok_or("The staged Ollama release has an invalid version.")?;
    if native_binary_version(&executable)? != version {
        return Err("The staged Ollama binary does not match the stable release.".into());
    }
    let endpoint = crate::llm_backend::ollama_endpoint();
    if !local_endpoint(&endpoint)? {
        return Err("The configured Ollama service runs on another computer.".into());
    }
    let active = managed_binary(&root);
    let already_selected = fs::canonicalize(&active).is_ok_and(|active| active == executable);
    if already_selected && crate::llm_backend::endpoint_healthy_at(&endpoint).await
        && wait_for_service(&endpoint, &executable).await.is_ok() {
        return Ok(format!("Ollama {version} is already active."));
    }
    if cfg!(target_os = "macos") {
        install_launch_agent(app, &executable).await?;
        if let Err(error) = write_service_file(&root.join(ACTIVE_MANAGED_VERSION), version.as_bytes()) {
            if !already_selected && active.is_file() {
                install_launch_agent(app, &active).await?;
            }
            return Err(error);
        }
    } else {
        if crate::llm_backend::endpoint_healthy_at(&endpoint).await {
            return Ok(format!("Ollama {version} is downloaded. Stop the current Ollama service and press Update managed runtimes again to activate it."));
        }
        // Ollama is a service the user keeps using after this app closes.
        let env = server_env(app, true).await;
        let mut child = crate::hidden_process::command(&executable).arg("serve").env("OLLAMA_HOST", &endpoint).envs(env).detached()
            .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn().map_err(|e| e.to_string())?;
        let outcome = async {
            wait_for_service(&endpoint, &executable).await?;
            if child.try_wait().map_err(|error| error.to_string())?.is_some() {
                return Err("The updated Ollama process stopped before activation. The previous selection was kept.".into());
            }
            write_service_file(&root.join(ACTIVE_MANAGED_VERSION), version.as_bytes())
        }.await;
        if let Err(error) = outcome {
            let _ = child.kill();
            let _ = child.wait();
            return Err(error);
        }
        std::thread::spawn(move || { let _ = child.wait(); });
    }
    Ok(format!("Ollama {version} is active."))
}

/// The archive is already checksum-verified. Windows uses its built-in bsdtar,
/// which reads zip archives, so no extra archive dependency is bundled.
fn unpack(archive: &Path, stage: &Path) -> Result<(), String> {
    if cfg!(windows) {
        let tar = PathBuf::from(std::env::var_os("SystemRoot").unwrap_or_else(|| "C:\\Windows".into())).join("System32").join("tar.exe");
        let status = crate::hidden_process::command(tar).arg("-xf").arg(archive).arg("-C").arg(stage).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null())
            .status().map_err(|_| "The local runtime archive could not be unpacked.")?;
        if !status.success() { return Err("The local runtime archive could not be unpacked. Retry setup.".into()); }
        return Ok(());
    }
    let input = fs::File::open(archive).map_err(|e| e.to_string())?;
    tar::Archive::new(flate2::read::GzDecoder::new(input)).unpack(stage).map_err(|e| e.to_string())
}

/// Only app-managed local services participate in automatic activation. The caller
/// stages first, then uses Hermes' existing admission/retirement fence.
pub(crate) async fn managed_activation_needed(app: &tauri::AppHandle) -> Result<bool, String> {
    use crate::runtime_installations::{Runtime, Selection};
    if !cfg!(target_os = "macos") || !local_endpoint(&crate::llm_backend::ollama_endpoint())?
        || crate::runtime_installations::read(app, Runtime::Ollama)? != Some(Selection::Managed) { return Ok(false); }
    let Some(executable) = find_executable(app) else { return Ok(true); };
    Ok(verify_selected_server(&crate::llm_backend::ollama_endpoint(), &executable).await.is_err())
}

pub async fn ensure_serving(app: &tauri::AppHandle) -> Result<(), String> {
    let _owner = SERVICE_OWNER.get_or_init(|| tokio::sync::Mutex::new(())).lock().await;
    ensure_serving_locked(app).await
}

async fn ensure_serving_locked(app: &tauri::AppHandle) -> Result<(), String> {
    crate::runtime_installations::read(app, crate::runtime_installations::Runtime::Ollama)?;
    if crate::llm_backend::endpoint_healthy().await {
        return reconcile_healthy_server(app).await;
    }
    let executable = find_executable(app).ok_or("Ollama is not installed yet.")?;
    // Never start another local daemon for a user-configured remote endpoint.
    if !local_endpoint(&crate::llm_backend::ollama_endpoint())? { return Err("Start your configured Ollama host, then retry.".into()); }
    if cfg!(target_os = "macos") && executable.starts_with(root(app)?) {
        install_launch_agent(app, &executable).await?;
    } else {
        // External installation stays externally owned; launching its CLI does not rewrite its settings.
        // On Windows the app-managed release runs as this user's background process,
        // capped to the computer's GPU memory limit.
        let env = server_env(app, executable.starts_with(root(app)?)).await;
        let mut child = crate::hidden_process::command(&executable).arg("serve").env("OLLAMA_HOST", crate::llm_backend::ollama_endpoint()).envs(env).detached()
            .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn().map_err(|e| e.to_string())?;
        std::thread::spawn(move || { let _ = child.wait(); });
    }
    for _ in 0..40 {
        if crate::llm_backend::endpoint_healthy().await {
            verify_selected_server(&crate::llm_backend::ollama_endpoint(), &executable).await?;
            remember(app, &executable)?; return Ok(());
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
    Err("Ollama did not start. Open Details for diagnostics, then retry.".into())
}

pub(crate) fn local_endpoint(endpoint: &str) -> Result<bool, String> {
    let endpoint = url::Url::parse(endpoint).map_err(|e| e.to_string())?;
    Ok(matches!(endpoint.host_str(), Some("localhost" | "127.0.0.1" | "[::1]")))
}

/// Observe the existing service; discovering a healthy endpoint never transfers its ownership.
async fn reconcile_healthy_server(app: &tauri::AppHandle) -> Result<(), String> {
    if !local_endpoint(&crate::llm_backend::ollama_endpoint())? { return Ok(()); }
    if crate::runtime_installations::read(app, crate::runtime_installations::Runtime::Ollama)?.is_some() {
        let executable = find_executable(app).ok_or("Your selected Ollama installation is unavailable. Restore it or choose the running installation in Settings.")?;
        return verify_selected_server(&crate::llm_backend::ollama_endpoint(), &executable).await;
    }
    #[cfg(target_os = "macos")]
    {
        let server = listening_process_async(crate::llm_backend::ollama_endpoint()).await?;
        if server.executable.file_name().is_none_or(|name| name != "ollama") {
            return Err("The local model endpoint belongs to another application. Choose an Ollama installation in Settings.".into());
        }
        verify_selected_server(&crate::llm_backend::ollama_endpoint(), &server.executable).await?;
        return remember(app, &server.executable);
    }
    #[cfg(not(target_os = "macos"))]
    Ok(()) // Local process reconciliation is qualified on macOS first.
}

async fn verify_selected_server(endpoint: &str, expected: &Path) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    let before = if local_endpoint(endpoint)? {
        let server = listening_process_async(endpoint.to_owned()).await?;
        let selected = fs::canonicalize(expected).map_err(|_| "The selected Ollama executable is unavailable.")?;
        if server.executable != selected {
            return Err(format!("The running Ollama service uses {} rather than the selected installation. Choose that installation in Settings, or stop it before switching. Avatar has kept your selection and has not interrupted the service.", server.executable.display()));
        }
        Some(server)
    } else { None };
    #[cfg(not(target_os = "macos"))]
    let _ = expected;
    if !crate::llm_backend::endpoint_healthy_at(endpoint).await { return Err("The configured Ollama server is unavailable.".into()); }
    #[cfg(target_os = "macos")]
    if let Some(before) = before {
        if listening_process_async(endpoint.to_owned()).await? != before {
            return Err("The Ollama service changed during verification. Retry setup; your selection has been kept.".into());
        }
    }
    Ok(())
}

#[cfg(target_os = "macos")]
#[derive(Debug, PartialEq, Eq)]
struct ServingProcess { pid: i32, executable: PathBuf }

#[cfg(target_os = "macos")]
async fn listening_process_async(endpoint: String) -> Result<ServingProcess, String> {
    tauri::async_runtime::spawn_blocking(move || listening_process(&endpoint)).await.map_err(|e| e.to_string())?
}

#[cfg(target_os = "macos")]
fn listening_process(endpoint: &str) -> Result<ServingProcess, String> {
    use std::{io::{Seek, SeekFrom}, os::unix::ffi::OsStringExt};
    use wait_timeout::ChildExt;
    if !local_endpoint(endpoint)? { return Err("The configured Ollama endpoint is hosted elsewhere.".into()); }
    let endpoint = url::Url::parse(endpoint).map_err(|e| e.to_string())?;
    let port = endpoint.port_or_known_default().ok_or("The local model endpoint has no port.")?;
    let mut output = tempfile::tempfile().map_err(|e| e.to_string())?;
    let mut child = crate::hidden_process::command("/usr/sbin/lsof").args(["-nP", "-a", &format!("-iTCP:{port}"), "-sTCP:LISTEN", "-Fpn"])
        .stdin(Stdio::null()).stdout(Stdio::from(output.try_clone().map_err(|e| e.to_string())?)).stderr(Stdio::null())
        .spawn().map_err(|_| "Could not inspect the local Ollama service. Retry setup.")?;
    let status = child.wait_timeout(Duration::from_secs(3)).map_err(|e| { let _ = child.kill(); let _ = child.wait(); e.to_string() })?;
    let Some(status) = status else {
        let _ = child.kill(); let _ = child.wait(); return Err("Inspecting the local Ollama service timed out. Retry setup.".into());
    };
    if !status.success() { return Err("No local Ollama listening process could be verified. Retry setup.".into()); }
    output.seek(SeekFrom::Start(0)).map_err(|e| e.to_string())?;
    let mut bytes = Vec::new(); output.take(65_537).read_to_end(&mut bytes).map_err(|e| e.to_string())?;
    if bytes.len() > 65_536 { return Err("The local model service inspection returned too much data.".into()); }
    let mut current = None;
    let mut owners = Vec::new();
    for line in String::from_utf8(bytes).map_err(|e| e.to_string())?.lines() {
        if let Some(value) = line.strip_prefix('p') { current = value.parse::<i32>().ok().filter(|pid| *pid > 0); }
        if let Some(binding) = line.strip_prefix('n').and_then(|v| v.strip_suffix(&format!(":{port}"))) {
            let matches = binding == "*" || match endpoint.host_str() {
                Some("localhost") => matches!(binding, "127.0.0.1" | "[::1]"),
                Some(host) => binding == host,
                None => false,
            };
            if matches { if let Some(pid) = current { if !owners.contains(&pid) { owners.push(pid); } } }
        }
    }
    if owners.len() != 1 { return Err("The local Ollama endpoint has no unique listening process. Use an exact loopback address or stop conflicting services, then retry.".into()); }
    #[link(name = "proc")]
    extern "C" { fn proc_pidpath(pid: std::ffi::c_int, buffer: *mut std::ffi::c_void, size: u32) -> std::ffi::c_int; }
    let mut path = [0u8; 4096];
    // libproc writes at most the provided buffer length. Require a terminated path before decoding.
    if unsafe { proc_pidpath(owners[0], path.as_mut_ptr().cast(), path.len() as u32) } <= 0 {
        return Err("The running model service executable could not be inspected. Check permissions and retry.".into());
    }
    let length = path.iter().position(|b| *b == 0).filter(|n| *n > 0).ok_or("The model service executable path is invalid.")?;
    let executable = fs::canonicalize(PathBuf::from(std::ffi::OsString::from_vec(path[..length].to_vec()))).map_err(|e| e.to_string())?;
    Ok(ServingProcess { pid: owners[0], executable })
}

pub(crate) async fn select_installation(app: &tauri::AppHandle, selection: crate::runtime_installations::Selection) -> Result<(), String> {
    use crate::runtime_installations::{Runtime, Selection};
    let _owner = SERVICE_OWNER.get_or_init(|| tokio::sync::Mutex::new(())).lock().await;
    let (candidates, _) = installations(app)?;
    if !candidates.contains(&selection) { return Err("That Ollama installation is no longer available. Refresh Settings and retry.".into()); }
    crate::runtime_installations::read(app, Runtime::Ollama)?;
    let executable = match &selection {
        Selection::Managed => managed_binary(&root(app)?),
        Selection::Existing { executable } => executable.clone(),
    };
    if cfg!(target_os = "macos") && selection == Selection::Managed {
        install_launch_agent(app, &executable).await?;
        crate::runtime_installations::write(app, Runtime::Ollama, &selection)?;
        return Ok(());
    }
    if crate::llm_backend::endpoint_healthy().await {
        #[cfg(not(target_os = "macos"))]
        return Err("Stop the current Ollama service before switching installations. Live installation switching is qualified on macOS first.".into());
        #[cfg(target_os = "macos")]
        {
            if !local_endpoint(&crate::llm_backend::ollama_endpoint())? {
                return Err("The configured model endpoint is hosted elsewhere. Choose its installation on that host.".into());
            }
            verify_selected_server(&crate::llm_backend::ollama_endpoint(), &executable).await?;
            crate::runtime_installations::write(app, Runtime::Ollama, &selection)?;
            return Ok(());
        }
    }
    let probe = executable.clone();
    tauri::async_runtime::spawn_blocking(move || {
        use wait_timeout::ChildExt;
        let output = tempfile::tempfile().map_err(|e| e.to_string())?;
        let mut child = crate::hidden_process::command(probe).arg("--version").stdin(Stdio::null())
            .stdout(Stdio::from(output.try_clone().map_err(|e| e.to_string())?)).stderr(Stdio::null()).spawn().map_err(|e| e.to_string())?;
        if !child.wait_timeout(Duration::from_secs(5)).map_err(|e| e.to_string())?.is_some_and(|s| s.success()) {
            let _ = child.kill(); let _ = child.wait();
            return Err("That Ollama installation failed its version check. The current selection has been kept.".to_string());
        }
        Ok(())
    }).await.map_err(|e| e.to_string())??;
    crate::runtime_installations::write(app, Runtime::Ollama, &selection)?;
    // Starting a service is observable state. A startup timeout keeps this selection inspectable;
    // do not silently switch back while its process may still be starting.
    ensure_serving_locked(app).await
}

async fn install_launch_agent(app: &tauri::AppHandle, executable: &Path) -> Result<(), String> {
    let home = PathBuf::from(std::env::var_os("HOME").ok_or("Your home folder is unavailable.")?);
    let label = format!("{}.ollama", app.config().identifier);
    let env = server_env(app, true).await;
    install_launch_agent_with_env(&home.join("Library/LaunchAgents"), &label, executable,
        &crate::llm_backend::ollama_endpoint(), std::env::var("OLLAMA_MODELS").ok().as_deref(), &root(app)?, &env).await
}

/// Bounded native management commands; their potentially sensitive output stays host-local.
fn service_command(mut command: crate::hidden_process::Command) -> Result<(std::process::ExitStatus, String), String> {
    use std::io::{Seek, SeekFrom};
    use wait_timeout::ChildExt;
    let mut output = tempfile::tempfile().map_err(|e| e.to_string())?;
    let mut child = command.stdin(Stdio::null()).stdout(Stdio::from(output.try_clone().map_err(|e| e.to_string())?))
        .stderr(Stdio::from(output.try_clone().map_err(|e| e.to_string())?)).spawn().map_err(|_| "The background service command could not start.")?;
    let status = child.wait_timeout(Duration::from_secs(5)).map_err(|e| { let _ = child.kill(); let _ = child.wait(); e.to_string() })?;
    let Some(status) = status else { let _ = child.kill(); let _ = child.wait(); return Err("Background service management timed out. Retry setup.".into()); };
    output.seek(SeekFrom::Start(0)).map_err(|e| e.to_string())?;
    let mut bytes = Vec::new(); output.take(65_537).read_to_end(&mut bytes).map_err(|e| e.to_string())?;
    if bytes.len() > 65_536 { return Err("Background service inspection exceeded its limit.".into()); }
    Ok((status, String::from_utf8(bytes).map_err(|_| "Background service inspection was unreadable.")?))
}

fn launchctl(args: &[&str]) -> Result<(std::process::ExitStatus, String), String> {
    let mut command = crate::hidden_process::command("/bin/launchctl"); command.args(args); service_command(command)
}

fn write_service_file(path: &Path, contents: &[u8]) -> Result<(), String> {
    use std::io::Write;
    let mut file = tempfile::NamedTempFile::new_in(path.parent().ok_or("Invalid background service path.")?).map_err(|e| e.to_string())?;
    file.write_all(contents).map_err(|e| e.to_string())?;
    file.as_file().sync_all().map_err(|e| e.to_string())?;
    file.persist(path).map_err(|e| e.to_string())?;
    Ok(())
}

fn owned_release(root: &Path, executable: &Path) -> Result<PathBuf, String> {
    let executable = fs::canonicalize(executable).map_err(|_| "The managed runtime executable is unavailable.")?;
    let releases = fs::canonicalize(root.join("releases")).map_err(|_| "The managed runtime directory is unavailable.")?;
    let relative = executable.strip_prefix(releases).map_err(|_| "Avatar cannot replace an externally owned service.")?;
    if relative.components().count() != 2 || executable.file_name().is_none_or(|name| name != BINARY) {
        return Err("The background service does not target a managed release.".into());
    }
    Ok(executable)
}

fn native_binary_version(executable: &Path) -> Result<String, String> {
    let mut probe = crate::hidden_process::command(executable);
    // Probe the binary itself, not the version of another listening server.
    probe.arg("--version").env("OLLAMA_HOST", "http://127.0.0.1:0");
    let (status, output) = service_command(probe)?;
    let version = output.lines().find_map(|line| line.split_once("client version is ").map(|(_, version)| version.trim()))
        .or_else(|| output.lines().find_map(|line| line.trim().strip_prefix("ollama version is ").map(str::trim)))
        .filter(|version| !version.is_empty() && version.bytes().all(|b| b.is_ascii_digit() || b == b'.'))
        .ok_or("The replacement Ollama binary did not report its native version.")?;
    if !status.success() { return Err("The replacement Ollama version probe failed.".into()); }
    Ok(version.to_owned())
}

async fn wait_for_service(endpoint: &str, executable: &Path) -> Result<(), String> {
    let version = native_binary_version(executable)?;
    let client = reqwest::Client::builder().timeout(Duration::from_secs(3)).build().map_err(|e| e.to_string())?;
    let mut last_error = String::new();
    for _ in 0..40 {
        match verify_selected_server(endpoint, executable).await {
            Ok(()) => {
                let served = client.get(format!("{}/api/version", endpoint.trim_end_matches('/'))).send().await;
                if let Ok(response) = served {
                    if let Ok(value) = response.json::<serde_json::Value>().await {
                        if value["version"] == version { return Ok(()); }
                    }
                }
                last_error = "The service does not report the selected binary's version.".into();
            },
            Err(error) => last_error = error,
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
    Err(format!("The managed Ollama service failed its endpoint and executable check: {last_error}"))
}

/// The macOS service tests install without GPU environment.
#[cfg(all(test, target_os = "macos"))]
async fn install_launch_agent_at(directory: &Path, label: &str, executable: &Path, endpoint: &str, models: Option<&str>, root: &Path) -> Result<(), String> {
    install_launch_agent_with_env(directory, label, executable, endpoint, models, root, &[]).await
}

async fn install_launch_agent_with_env(directory: &Path, label: &str, executable: &Path, endpoint: &str, models: Option<&str>, root: &Path, env: &[(&str, String)]) -> Result<(), String> {
    if !local_endpoint(endpoint)? { return Err("Managed services require a local endpoint.".into()); }
    let executable = owned_release(root, executable)?;
    fs::create_dir_all(directory).map_err(|e| e.to_string())?;
    let path = directory.join(format!("{label}.plist"));
    if fs::symlink_metadata(&path).is_ok_and(|m| !m.is_file() || m.file_type().is_symlink()) {
        return Err("The background service configuration is not an owned regular file.".into());
    }
    let mut id = crate::hidden_process::command("/usr/bin/id"); id.arg("-u");
    let (status, uid) = service_command(id)?;
    if !status.success() || !uid.trim().bytes().all(|b| b.is_ascii_digit()) || uid.trim().is_empty() { return Err("Your service account could not be identified.".into()); }
    let domain = format!("gui/{}", uid.trim()); let target = format!("{domain}/{label}");
    let (loaded, description) = launchctl(&["print", &target])?;
    if !loaded.success() && loaded.code() != Some(113) { return Err("The existing background service could not be inspected.".into()); }
    let original = if path.is_file() { Some(fs::read(&path).map_err(|e| e.to_string())?) } else { None };
    if original.as_ref().is_some_and(|b| b.len() > 65_536) { return Err("The background service configuration exceeded its limit.".into()); }
    let mut configuration = None;
    let previous = if original.is_some() {
        let mut command = crate::hidden_process::command("/usr/bin/plutil"); command.args(["-convert", "json", "-o", "-"]).arg(&path);
        let (status, contents) = service_command(command)?;
        if !status.success() { return Err("The existing background service configuration is unreadable.".into()); }
        let value: serde_json::Value = serde_json::from_str(&contents).map_err(|_| "Invalid background service configuration.")?;
        if value["Label"] != label || value["EnvironmentVariables"]["OLLAMA_HOST"] != endpoint { return Err("The existing background service targets different settings; it has been kept.".into()); }
        let program = owned_release(root, Path::new(value["ProgramArguments"][0].as_str().ok_or("Missing service executable.")?))?;
        configuration = Some(value);
        Some(program)
    } else { None };
    if loaded.success() {
        let program = description.lines().find_map(|l| l.trim().strip_prefix("program = ")).ok_or("The loaded service executable could not be inspected.")?;
        if previous.as_ref() != Some(&owned_release(root, Path::new(program))?) { return Err("The loaded service differs from its saved configuration. It has been kept for inspection.".into()); }
        #[cfg(target_os = "macos")]
        if crate::llm_backend::endpoint_healthy_at(endpoint).await {
            let server = listening_process_async(endpoint.to_owned()).await?;
            let job_pid = description.lines().find_map(|l| l.trim().strip_prefix("pid = ").and_then(|p| p.parse::<i32>().ok()));
            if job_pid != Some(server.pid) || previous.as_ref() != Some(&server.executable) { return Err("The endpoint belongs to another service. Avatar has not interrupted it.".into()); }
        }
        if previous.as_ref() == Some(&executable) && verify_selected_server(endpoint, &executable).await.is_ok() { return Ok(()); }
    } else if crate::llm_backend::endpoint_healthy_at(endpoint).await {
        return Err("The endpoint belongs to an externally started service. Stop it or select that installation in Settings.".into());
    }
    // Serialize the full plist: plutil's array-index replacement can insert an
    // additional argument. Preserve all other user settings, especially models.
    let mut configuration = configuration.unwrap_or_else(|| serde_json::json!({
        "Label":label, "ProgramArguments":[executable,"serve"], "RunAtLoad":true,
        "KeepAlive":true, "EnvironmentVariables":{"OLLAMA_HOST":endpoint}
    }));
    configuration["ProgramArguments"][0] = serde_json::json!(executable);
    if original.is_none() { if let Some(models) = models { configuration["EnvironmentVariables"]["OLLAMA_MODELS"] = serde_json::json!(models); } }
    for (key, value) in env { configuration["EnvironmentVariables"][*key] = serde_json::json!(value); }
    let mut staged = tempfile::NamedTempFile::new_in(directory).map_err(|e| e.to_string())?;
    {
        use std::io::Write;
        staged.write_all(&serde_json::to_vec(&configuration).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    }
    let mut command = crate::hidden_process::command("/usr/bin/plutil"); command.args(["-convert", "xml1"]).arg(staged.path());
    if !service_command(command)?.0.success() { return Err("The replacement service configuration failed validation.".into()); }
    let contents = fs::read(staged.path()).map_err(|e| e.to_string())?;
    let backup = directory.join(format!("{label}.previous.plist"));
    let verified_previous = if let Some(previous) = &previous { verify_selected_server(endpoint, previous).await.is_ok() } else { false };
    let mut rollback = (original.clone(), previous.clone());
    if !verified_previous && backup.exists() {
        // An interrupted owner may have already published an unverified candidate.
        // Keep the last recoverable snapshot instead of backing that candidate up.
        let metadata = fs::symlink_metadata(&backup).map_err(|_| "The prior service snapshot could not be inspected.")?;
        if !metadata.is_file() || metadata.file_type().is_symlink() || metadata.len() > 65_536 { return Err("The prior service snapshot is invalid; it has been kept for inspection.".into()); }
        let bytes = fs::read(&backup).map_err(|_| "The prior service snapshot could not be read.")?;
        let mut command = crate::hidden_process::command("/usr/bin/plutil"); command.args(["-convert", "json", "-o", "-"]).arg(&backup);
        let (status, contents) = service_command(command)?;
        if !status.success() { return Err("The prior service snapshot could not be decoded.".into()); }
        let value: serde_json::Value = serde_json::from_str(&contents).map_err(|_| "The prior service snapshot is unreadable.")?;
        if value["Label"] != label || value["EnvironmentVariables"]["OLLAMA_HOST"] != endpoint { return Err("The prior service snapshot belongs to different settings; it has been kept.".into()); }
        let program = owned_release(root, Path::new(value["ProgramArguments"][0].as_str().ok_or("Missing snapshot executable.")?))?;
        rollback = (Some(bytes), Some(program));
    }
    if verified_previous || !backup.exists() {
        if let Some(original) = &original { write_service_file(&backup, original)?; }
    }
    // bootout reloads launchd's configuration; kickstart alone retains its old program.
    if loaded.success() && !launchctl(&["bootout", &target])?.0.success() { return Err("The old background service could not stop. Its configuration has been kept.".into()); }
    let activation = async {
        write_service_file(&path, &contents)?;
        if !launchctl(&["bootstrap", &domain, path.to_str().ok_or("Invalid service path.")?])?.0.success() { return Err("The new background service could not start.".to_string()); }
        wait_for_service(endpoint, &executable).await
    }.await;
    if let Err(error) = activation {
        let (loaded, description) = launchctl(&["print", &target])?;
        if loaded.success() {
            let program = description.lines().find_map(|l| l.trim().strip_prefix("program = ")).ok_or("The failed service remains unverified; inspect Details before retrying.")?;
            if owned_release(root, Path::new(program))? != executable || !launchctl(&["bootout", &target])?.0.success() {
                return Err("The failed activation could not be safely stopped. The previous configuration remains saved for recovery.".into());
            }
        } else if loaded.code() != Some(113) { return Err("The failed activation state is unknown. Inspect Details before retrying.".into()); }
        if let (Some(original), Some(previous)) = rollback {
            write_service_file(&path, &original)?;
            if !launchctl(&["bootstrap", &domain, path.to_str().ok_or("Invalid service path.")?])?.0.success() || wait_for_service(endpoint, &previous).await.is_err() {
                return Err("The update failed and the previous service could not be verified. Its runtime, models and configuration remain saved for recovery.".into());
            }
            return Err(format!("{error} The previous service was restored and verified; retry the update later."));
        }
        return Err(error);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    #[test]
    fn staged_update_keeps_the_previous_managed_release_selected_until_activation() {
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path();
        let previous = release_binary(root, VERSION);
        let staged = release_binary(root, "0.40.22");
        for path in [&previous, &staged] {
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, "test binary").unwrap();
        }
        assert_eq!(managed_binary(root), previous);
        write_service_file(&root.join(ACTIVE_MANAGED_VERSION), b"0.40.22").unwrap();
        assert_eq!(managed_binary(root), staged);
        assert!(previous.is_file());
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn healthy_socket_cannot_claim_another_selected_executable() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let endpoint = format!("http://{}", listener.local_addr().unwrap());
        listener.set_nonblocking(true).unwrap();
        let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let stopping = stop.clone();
        let server = std::thread::spawn(move || {
            while !stopping.load(std::sync::atomic::Ordering::SeqCst) {
                if let Ok((mut socket, _)) = listener.accept() {
                    socket.set_nonblocking(false).unwrap();
                    socket.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
                    let mut bytes = [0; 2048]; let _ = socket.read(&mut bytes);
                    let body = r#"{"version":"0.40.0"}"#;
                    write!(socket, "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
                } else { std::thread::sleep(Duration::from_millis(5)); }
            }
        });
        let directory = tempfile::tempdir().unwrap();
        let other = directory.path().join("ollama"); fs::write(&other, "another selected installation").unwrap();
        let mismatch = verify_selected_server(&endpoint, &other).await;
        let matched = verify_selected_server(&endpoint, &std::env::current_exe().unwrap()).await;
        stop.store(true, std::sync::atomic::Ordering::SeqCst); server.join().unwrap();
        assert!(mismatch.is_err(), "A healthy unrelated listener cannot represent the selected installation");
        assert!(matched.is_ok(), "The actual listening executable must match");
    }
    #[tokio::test]
    #[ignore = "downloads the official macOS package and starts an isolated real Ollama service"]
    async fn official_package_installs_and_serves_without_a_package_manager() {
        if !cfg!(target_os = "macos") { panic!("macOS qualification only"); }
        let directory = std::env::var_os("ASSISTANT_TEST_OLLAMA_INSTALL_ROOT").map(PathBuf::from).unwrap_or_else(|| tempfile::Builder::new().prefix("avatar-ollama-install-").tempdir().unwrap().keep());
        println!("Ollama installation evidence: {}", directory.display());
        fs::create_dir_all(&directory).unwrap();
        let progress_path = directory.join(format!("download-progress-{}.jsonl", std::process::id()));
        let mut options = fs::OpenOptions::new(); options.create_new(true).write(true);
        #[cfg(unix)] { use std::os::unix::fs::OpenOptionsExt; options.mode(0o600); }
        let progress = std::sync::Mutex::new(options.open(progress_path).unwrap());
        let binary = install_release_at(&directory, &|completed, total| {
            let mut file = progress.lock().unwrap();
            writeln!(file, "{}", serde_json::json!({"completed":completed,"total":total})).unwrap();
            file.flush().unwrap();
        }).await.unwrap();
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap(); drop(listener);
        let log = fs::File::create(directory.join("server.log")).unwrap();
        let mut child = crate::hidden_process::command(&binary).arg("serve").env("OLLAMA_HOST", address.to_string())
            .env("OLLAMA_MODELS", directory.join("models")).env("PATH", "/usr/bin:/bin:/usr/sbin:/sbin")
            .stdin(Stdio::null()).stdout(Stdio::from(log.try_clone().unwrap())).stderr(Stdio::from(log)).spawn().unwrap();
        let client = reqwest::Client::builder().timeout(Duration::from_secs(2)).build().unwrap();
        let mut proof = None;
        for _ in 0..40 {
            if let Ok(response) = client.get(format!("http://{address}/api/version")).send().await {
                if let Ok(value) = response.json::<serde_json::Value>().await { proof = Some(value); break; }
            }
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
        #[cfg(target_os = "macos")]
        let server = listening_process(&format!("http://{address}"));
        let verified = verify_selected_server(&format!("http://{address}"), &binary).await;
        let pid = child.id();
        let _ = child.kill(); let _ = child.wait();
        let value = proof.expect("installed Ollama must serve its real endpoint");
        assert_eq!(value["version"], VERSION);
        assert!(verified.is_ok(), "The native service must match its installed executable: {verified:?}");
        #[cfg(target_os = "macos")]
        {
            let server = server.expect("The native listening process must be inspectable");
            assert_eq!(server.pid as u32, pid, "The fixture must not reuse another service");
            assert_eq!(server.executable, fs::canonicalize(&binary).unwrap());
            assert!(listening_process(&format!("http://{address}")).is_err(), "The isolated service must be stopped");
        }
        fs::write(directory.join("qualification.json"), serde_json::json!({
            "version": value["version"], "executable": fs::canonicalize(&binary).unwrap(),
            "endpoint": format!("http://{address}"), "pid": pid, "selectedExecutableVerified": true,
            "fixtureStopped": true, "cleanMachineQualification": false
        }).to_string()).unwrap();
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    #[ignore = "starts isolated launchd jobs with real old and qualified Ollama packages"]
    async fn managed_service_update_replaces_loaded_program_and_restores_failed_activation() {
        let directory = tempfile::Builder::new().prefix("avatar-ollama-service-").tempdir().unwrap().keep();
        println!("Native service evidence: {}", directory.display());
        let root = directory.as_path().join("ollama");
        let old = root.join("releases/previous");
        let new = root.join("releases/qualified");
        let source = PathBuf::from(std::env::var_os("ASSISTANT_TEST_OLLAMA_QUALIFIED_ROOT").expect("qualified official package directory"));
        for (from, to) in [(Path::new("/Applications/Ollama.app/Contents/Resources"), &old), (source.as_path(), &new)] {
            assert!(crate::hidden_process::command("/usr/bin/ditto").arg(from).arg(to).status().unwrap().success());
        }
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let endpoint = format!("http://{}", listener.local_addr().unwrap()); drop(listener);
        let label = format!("app.openrtc.avatar.qualification.{}", uuid::Uuid::new_v4());
        let launch_dir = directory.as_path().join("agents");
        let models = directory.as_path().join("models");
        let models = models.to_str().unwrap();
        let domain = format!("gui/{}", String::from_utf8_lossy(&crate::hidden_process::command("/usr/bin/id").arg("-u").output().unwrap().stdout).trim());
        struct Cleanup(String);
        impl Drop for Cleanup { fn drop(&mut self) { let _ = crate::hidden_process::command("/bin/launchctl").args(["bootout", &self.0]).output(); } }
        let _cleanup = Cleanup(format!("{domain}/{label}"));
        install_launch_agent_at(&launch_dir, &label, &old.join("ollama"), &endpoint, Some(models), &root).await.unwrap();
        let wait_for = |expected: PathBuf| { let endpoint = endpoint.clone(); async move {
            for _ in 0..40 {
                if verify_selected_server(&endpoint, &expected).await.is_ok() { return true; }
                tokio::time::sleep(Duration::from_millis(250)).await;
            }
            false
        }};
        assert!(wait_for(old.join("ollama")).await, "real previous service must start");
        install_launch_agent_at(&launch_dir, &label, &new.join("ollama"), &endpoint, Some(models), &root).await.unwrap();
        assert!(wait_for(new.join("ollama")).await, "updating the saved plist must replace the actual loaded program");
        let client = reqwest::Client::builder().timeout(Duration::from_secs(3)).build().unwrap();
        let served: serde_json::Value = client.get(format!("{endpoint}/api/version")).send().await.unwrap().json().await.unwrap();
        assert_eq!(served["version"], "0.40.2", "actual official replacement must serve its version");
        let failing = root.join("releases/failing/ollama");
        fs::create_dir_all(failing.parent().unwrap()).unwrap();
        fs::write(&failing, "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo \"Warning: client version is 0.40.2\"; exit 0; fi\nexit 42\n").unwrap();
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&failing, fs::Permissions::from_mode(0o700)).unwrap();
        let failure = install_launch_agent_at(&launch_dir, &label, &failing, &endpoint, Some("must-not-replace-models"), &root).await.unwrap_err();
        assert!(failure.contains("previous service was restored and verified"), "known startup failure must restore the real prior service: {failure}");
        assert!(wait_for(new.join("ollama")).await, "rollback must run the actual previous executable");
        // Crash the actual owner after it publishes and loads the failing
        // candidate, while its real verification is still pending. The native
        // owner creates the backup; the fixture never supplies a recovery receipt.
        let interrupted = serde_json::json!({"directory":launch_dir,"label":label,"executable":failing,"endpoint":endpoint,"models":models,"root":root});
        let log = fs::File::create(directory.join("interrupted-owner.log")).unwrap();
        let mut owner = crate::hidden_process::command(std::env::current_exe().unwrap())
            .args(["--exact", "managed_ollama::tests::interrupted_managed_service_child", "--ignored", "--nocapture"])
            .env("ASSISTANT_TEST_OLLAMA_INTERRUPTED_JOB", interrupted.to_string())
            .stdin(Stdio::null()).stdout(Stdio::from(log.try_clone().unwrap())).stderr(Stdio::from(log)).spawn().unwrap();
        let mut admitted = false;
        for _ in 0..100 {
            if owner.try_wait().unwrap().is_some() { break; }
            let Ok((status, description)) = launchctl(&["print", &format!("{domain}/{label}")]) else { break; };
            if status.success() && description.lines().any(|line| line.trim().strip_prefix("program = ").is_some_and(|program| Path::new(program)==fs::canonicalize(&failing).unwrap())) {
                admitted = true; break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        let _ = owner.kill(); let _ = owner.wait();
        assert!(admitted, "the real owner must publish and load the candidate before being interrupted");
        let recovery = install_launch_agent_at(&launch_dir, &label, &failing, &endpoint, Some("must-not-replace-models"), &root).await.unwrap_err();
        assert!(recovery.contains("previous service was restored and verified"), "retry after a crash must retain the last verified backup: {recovery}");
        assert!(wait_for(new.join("ollama")).await, "restart recovery must run the verified previous executable");
        let path = launch_dir.join(format!("{label}.plist"));
        let mut command = crate::hidden_process::command("/usr/bin/plutil"); command.args(["-convert", "json", "-o", "-"]).arg(&path);
        let (_, contents) = service_command(command).unwrap();
        let saved: serde_json::Value = serde_json::from_str(&contents).unwrap();
        assert_eq!(saved["EnvironmentVariables"]["OLLAMA_MODELS"], models, "activation must preserve the user's model directory");
        let external = Path::new("/Applications/Ollama.app/Contents/Resources/ollama");
        let refused = install_launch_agent_at(&launch_dir, &label, external, &endpoint, Some(models), &root).await.unwrap_err();
        assert!(refused.contains("externally owned"));
        assert!(wait_for(new.join("ollama")).await, "external ownership rejection must keep the managed service running");
        let proof = serde_json::json!({"version":served["version"], "replacementVerified":true, "knownFailureRollbackVerified":true, "interruptedOwnerRecoveryVerified":true, "modelDirectoryPreserved":true, "externalActivationRefused":true, "cleanMachineQualification":false});
        if let Some(output) = std::env::var_os("ASSISTANT_TEST_OLLAMA_SERVICE_RECEIPT") { fs::write(output, proof.to_string()).unwrap(); }
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    #[ignore = "subprocess entry for the real interrupted launchd-owner regression"]
    async fn interrupted_managed_service_child() {
        let input: serde_json::Value = serde_json::from_str(&std::env::var("ASSISTANT_TEST_OLLAMA_INTERRUPTED_JOB").expect("parent lifecycle test input")).unwrap();
        let result = install_launch_agent_at(Path::new(input["directory"].as_str().unwrap()), input["label"].as_str().unwrap(),
            Path::new(input["executable"].as_str().unwrap()), input["endpoint"].as_str().unwrap(), input["models"].as_str(), Path::new(input["root"].as_str().unwrap())).await;
        panic!("The parent should have interrupted the owner before verification settled: {result:?}");
    }

    #[test]
    fn inkling2_stop_parameters_strip_turn_internal_framing_tokens_and_preserve_eos() {
        let broken = serde_json::json!({
            "model_info": { "general.architecture": "inkling2_loop" },
            "parameters": concat!(
                "num_ctx                        65536\n",
                "stop                           \"<|message_system|>\"\n",
                "stop                           \"<|content_text|>\"\n",
                "stop                           \"<|end_message|>\"\n",
                "stop                           \"<|message_user|>\"\n",
                "stop                           \"<|message_model|>\"\n",
                "stop                           \"<|content_model_end_sampling|>\"\n",
                "stop                           \"<|message_user|><|content_text|>\"\n"
            )
        });
        assert_eq!(
            sanitized_stop_parameters(&broken),
            Some(vec![
                "<|message_system|>".to_string(),
                "<|message_user|>".to_string(),
                "<|content_model_end_sampling|>".to_string(),
            ])
        );

        let already_fixed = serde_json::json!({
            "model_info": { "general.architecture": "inkling2_loop" },
            "parameters": concat!(
                "num_ctx                        65536\n",
                "stop                           \"<|message_system|>\"\n",
                "stop                           \"<|message_user|>\"\n",
                "stop                           \"<|content_model_end_sampling|>\"\n"
            )
        });
        assert_eq!(sanitized_stop_parameters(&already_fixed), None);

        let qwen = serde_json::json!({
            "model_info": { "general.architecture": "qwen3" },
            "parameters": "stop                           \"<|im_start|>\"\nstop                           \"<|im_end|>\"\n"
        });
        assert_eq!(sanitized_stop_parameters(&qwen), None);
    }

    type Calls = Vec<(String, serde_json::Value)>;

    /// A loopback Ollama that answers each request from `reply(request line, body)`.
    fn fake_ollama(
        reply: impl Fn(&str, &serde_json::Value) -> (u16, serde_json::Value) + Send + 'static,
    ) -> (String, impl FnOnce() -> Calls) {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let endpoint = format!("http://{}", listener.local_addr().unwrap());
        listener.set_nonblocking(true).unwrap();
        let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let stopping = stop.clone();
        let server = std::thread::spawn(move || {
            let mut calls = Calls::new();
            while !stopping.load(std::sync::atomic::Ordering::SeqCst) {
                let Ok((mut socket, _)) = listener.accept() else { std::thread::sleep(Duration::from_millis(5)); continue; };
                socket.set_nonblocking(false).unwrap();
                socket.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
                let mut buf = vec![0u8; 8192];
                let n = socket.read(&mut buf).unwrap_or(0);
                let request = String::from_utf8_lossy(&buf[..n]).to_string();
                let line = request.lines().next().unwrap_or("").to_string();
                let body: serde_json::Value = serde_json::from_str(request.split_once("\r\n\r\n").map(|(_, b)| b).unwrap_or("")).unwrap_or_default();
                let (status, reply) = reply(&line, &body);
                calls.push((line, body));
                let reply = reply.to_string();
                let _ = write!(socket, "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{reply}", reply.len());
            }
            calls
        });
        (endpoint, move || {
            stop.store(true, std::sync::atomic::Ordering::SeqCst);
            server.join().unwrap()
        })
    }

    #[tokio::test]
    async fn load_repairs_broken_stops_in_place_without_a_context_override() {
        let model = "hf.co/ggml-org/Inkling-2-Mini-GGUF:IQ4_NL";
        let (endpoint, stop) = fake_ollama(move |line, _| (200, if line.starts_with("POST /api/show ") {
            serde_json::json!({
                "model_info": { "general.architecture": "inkling2_loop" },
                "parameters": "stop \"<|content_text|>\"\nstop \"<|message_user|>\"\nstop \"<|content_model_end_sampling|>\"\n"
            })
        } else if line.starts_with("GET /api/ps ") {
            serde_json::json!({"models": [{"name": model, "context_length": 65536}]})
        } else {
            serde_json::json!({"status": "success", "done": true})
        }));
        load_model_at(model, &endpoint, false, None, None).await.unwrap();
        let calls = stop();
        let create = &calls.iter().find(|(line, _)| line.starts_with("POST /api/create ")).unwrap().1;
        assert_eq!((create["from"].as_str(), create["model"].as_str()), (Some(model), Some(model)));
        assert_eq!(create["parameters"], serde_json::json!({"stop": ["<|message_user|>", "<|content_model_end_sampling|>"]}));
        let load = &calls.iter().rev().find(|(line, _)| line.starts_with("POST /api/generate ")).unwrap().1;
        assert_eq!(load, &serde_json::json!({"model": model, "prompt": "", "stream": false}));
    }

    #[tokio::test]
    async fn load_fails_when_ollama_serves_less_than_hermes_needs_or_cannot_generate() {
        let (endpoint, stop) = fake_ollama(|line, body| (200, if line.starts_with("GET /api/ps ") {
            serde_json::json!({"models": [{"name": "gemma4:latest", "context_length": 4096}]})
        } else if line.starts_with("POST /api/chat ") && body["model"] == "broken:1b" {
            serde_json::json!({"done": true, "eval_count": 1, "message": {"content": ""}})
        } else {
            serde_json::json!({"done": true, "eval_count": 2, "message": {"content": "OK"}})
        }));
        let small = load_model_at("gemma4", &endpoint, true, Some(600), None).await.unwrap_err();
        assert!(small.contains("4096") && small.contains("OLLAMA_CONTEXT_LENGTH=65536"), "{small}");
        let empty = load_model_at("broken:1b", &endpoint, true, None, None).await.unwrap_err();
        assert!(empty.contains("could not generate"), "{empty}");
        let calls = stop();
        let chat = &calls.iter().find(|(line, _)| line.starts_with("POST /api/chat ")).unwrap().1;
        assert_eq!(chat["keep_alive"], 600);
        assert_eq!(chat["options"], serde_json::json!({"num_predict": 8}));
        assert!(calls.iter().all(|(line, _)| !line.starts_with("POST /api/create ")));
    }

    #[test]
    fn started_servers_get_the_hermes_window_and_managed_ones_a_quantized_cache() {
        assert_eq!(serving_env(true, true), vec![
            ("OLLAMA_CONTEXT_LENGTH", "65536".to_string()),
            ("OLLAMA_FLASH_ATTENTION", "1".to_string()),
            ("OLLAMA_KV_CACHE_TYPE", "q8_0".to_string()),
        ]);
        assert_eq!(serving_env(false, false), vec![("OLLAMA_CONTEXT_LENGTH", "65536".to_string())]);
        assert_eq!(serving_env(false, true), Vec::new());
    }

    #[test]
    fn an_older_activated_managed_release_is_below_the_minimum() {
        let root = tempfile::tempdir().unwrap();
        for version in ["0.40.19", "0.41.0"] {
            let binary = release_binary(root.path(), version);
            fs::create_dir_all(binary.parent().unwrap()).unwrap();
            fs::write(binary, "").unwrap();
        }
        fs::write(root.path().join(ACTIVE_MANAGED_VERSION), "0.40.19").unwrap();
        assert_eq!(managed_binary(root.path()), release_binary(root.path(), VERSION));
        fs::write(root.path().join(ACTIVE_MANAGED_VERSION), "0.41.0").unwrap();
        assert_eq!(managed_binary(root.path()), release_binary(root.path(), "0.41.0"));
    }

    #[test]
    fn capped_gpu_layers_keep_full_gpu_when_the_model_fits_and_offload_the_rest() {
        let info = serde_json::json!({
            "general.architecture": "qwen3",
            "qwen3.block_count": 36,
            "qwen3.attention.head_count": 32,
            "qwen3.attention.head_count_kv": 8,
            "qwen3.attention.key_length": 128,
            "qwen3.attention.value_length": 128,
        });
        // 65536 tokens * 36 layers * 8 kv heads * 256 * 2 bytes = 9 GiB.
        assert_eq!(context_cache_bytes(&info, CONTEXT), Some(9 * GIB));
        assert_eq!(capped_gpu_layers(5 * GIB, 9 * GIB, 36, 16 * GIB), None);
        let layers = capped_gpu_layers(5 * GIB, 9 * GIB, 36, 8 * GIB).unwrap();
        assert_eq!(layers, ((8 * GIB - GPU_RUNTIME_OVERHEAD_BYTES) as u128 * 36 / (14 * GIB) as u128) as u64);
        assert!(layers > 0 && layers < 36);
        assert_eq!(capped_gpu_layers(5 * GIB, 9 * GIB, 36, GPU_RUNTIME_OVERHEAD_BYTES / 2), Some(0));
    }

    #[test]
    fn hybrid_models_cache_only_their_full_attention_layers() {
        let mut info = serde_json::json!({
            "general.architecture": "qwen35", "qwen35.block_count": 64, "qwen35.embedding_length": 5120,
            "qwen35.attention.head_count": 24, "qwen35.attention.head_count_kv": 4,
            "qwen35.attention.key_length": 256, "qwen35.attention.value_length": 256,
        });
        let dense = context_cache_bytes(&info, CONTEXT).unwrap();
        info["qwen35.full_attention_interval"] = serde_json::json!(4);
        assert_eq!(context_cache_bytes(&info, CONTEXT).unwrap() * 4, dense);
    }

    #[test]
    fn sliding_window_layers_cache_only_their_window() {
        // Inkling 2 Mini: 24 layers, 20 sliding-window (1024 tokens) and 4 full-attention.
        let pattern: Vec<bool> = (0..24).map(|layer| layer % 6 != 5).collect();
        let info = serde_json::json!({
            "general.architecture": "inkling2_loop", "inkling2_loop.block_count": 24,
            "inkling2_loop.attention.head_count": [24], "inkling2_loop.attention.head_count_kv": [8],
            "inkling2_loop.attention.key_length": 128, "inkling2_loop.attention.value_length": 128,
            "inkling2_loop.attention.sliding_window": 1024, "inkling2_loop.attention.sliding_window_pattern": pattern,
        });
        let per_token = 8 * 256 * 2;
        assert_eq!(context_cache_bytes(&info, CONTEXT), Some(65_536 * 4 * per_token + 1024 * 20 * per_token));
        // About 1.1 GiB, so the 16.7 GiB model fits a 21.6 GiB budget without offloading layers.
        assert_eq!(capped_gpu_layers(16_700 << 20, context_cache_bytes(&info, CONTEXT).unwrap(), 24, 21_600 << 20), None);
    }

    #[tokio::test]
    async fn vram_capped_model_keeps_the_source_tag_unless_it_exceeds_the_cap() {
        // 256K in its own configuration: four times the 64K cache.
        let (endpoint, stop) = fake_ollama(|line, body| {
            let info = serde_json::json!({
                "general.architecture": "qwen3", "qwen3.block_count": 36, "qwen3.attention.head_count": 32,
                "qwen3.attention.head_count_kv": 8, "qwen3.attention.key_length": 128, "qwen3.attention.value_length": 128,
            });
            if line.starts_with("GET /api/tags ") {
                let digest = "0123456789abcdef".repeat(4);
                (200, serde_json::json!({"models": [
                    {"name": "qwen3:8b", "size": 5 * GIB, "digest": digest},
                    {"name": "long:8b", "size": 5 * GIB, "digest": digest},
                ]}))
            } else if line.starts_with("POST /api/show ") && body["model"] == "qwen3:8b" {
                (200, serde_json::json!({"model_info": info}))
            } else if line.starts_with("POST /api/show ") && body["model"] == "long:8b" {
                (200, serde_json::json!({"model_info": info, "parameters": "num_ctx 262144\n"}))
            } else if line.starts_with("POST /api/show ") {
                (404, serde_json::json!({"error": "not found"}))
            } else {
                (200, serde_json::json!({"status": "success"}))
            }
        });
        assert_eq!(prepare_vram_capped_model_at("qwen3:8b", 16 * GIB, &endpoint).await.unwrap(), "qwen3:8b");
        let layers = capped_gpu_layers(5 * GIB, 9 * GIB, 36, 8 * GIB).unwrap();
        let capped = format!("avatar-qwen3-8b:0123456789ab-g{layers}");
        assert_eq!(prepare_vram_capped_model_at("qwen3:8b", 8 * GIB, &endpoint).await.unwrap(), capped);
        // An earlier copy resolves to its installed source instead of being copied again.
        assert_eq!(prepare_vram_capped_model_at("avatar-qwen3-8b:0123456789ab-64k", 8 * GIB, &endpoint).await.unwrap(), capped);
        assert_eq!(prepare_vram_capped_model_at("avatar-gone:0123456789ab-64k", 8 * GIB, &endpoint).await.unwrap(), "avatar-gone:0123456789ab-64k");
        // A source configured past 64K needs a 64K copy even when every layer then fits.
        assert_eq!(prepare_vram_capped_model_at("long:8b", 16 * GIB, &endpoint).await.unwrap(), "avatar-long-8b:0123456789ab-g37");
        let creates: Vec<_> = stop().into_iter().filter(|(line, _)| line.starts_with("POST /api/create ")).map(|(_, body)| body).collect();
        assert_eq!(creates[0]["from"], "qwen3:8b");
        assert_eq!(creates[0]["model"], capped);
        assert_eq!(creates[0]["parameters"], serde_json::json!({"num_ctx": 65536, "num_gpu": layers}));
        assert_eq!(creates.last().unwrap()["parameters"]["num_gpu"], 37);
    }

    #[tokio::test]
    async fn a_larger_server_window_moves_the_route_to_a_64k_copy_that_stays() {
        use std::sync::atomic::{AtomicBool, Ordering};
        let loaded = std::sync::Arc::new(AtomicBool::new(false));
        let created = AtomicBool::new(false);
        let resident = loaded.clone();
        let (endpoint, stop) = fake_ollama(move |line, body| {
            if line.starts_with("GET /api/tags ") {
                (200, serde_json::json!({"models": [{"name": "qwen3:8b", "size": 5 * GIB, "digest": "0123456789abcdef".repeat(4)}]}))
            } else if line.starts_with("GET /api/ps ") {
                let models = if resident.load(Ordering::SeqCst) {
                    serde_json::json!([{"name": "qwen3:8b", "context_length": 131_072}])
                } else { serde_json::json!([]) };
                (200, serde_json::json!({"models": models}))
            } else if line.starts_with("POST /api/show ") && body["model"] == "qwen3:8b" {
                (200, serde_json::json!({"model_info": {
                    "general.architecture": "qwen3", "qwen3.block_count": 36, "qwen3.attention.head_count": 32,
                    "qwen3.attention.head_count_kv": 8, "qwen3.attention.key_length": 128, "qwen3.attention.value_length": 128,
                }}))
            } else if line.starts_with("POST /api/show ") && created.load(Ordering::SeqCst) {
                (200, serde_json::json!({"parameters": "num_ctx 65536\nnum_gpu 37\n"}))
            } else if line.starts_with("POST /api/show ") {
                (404, serde_json::json!({"error": "not found"}))
            } else {
                created.store(true, Ordering::SeqCst);
                (200, serde_json::json!({"status": "success"}))
            }
        });
        // 5 GiB of weights fits 16 GiB with a 64K cache (9 GiB) but not with a 128K one (18 GiB).
        let route = || prepare_vram_capped_model_at("qwen3:8b", 16 * GIB, &endpoint);
        assert_eq!(route().await.unwrap(), "qwen3:8b");
        loaded.store(true, Ordering::SeqCst);
        let copy = "avatar-qwen3-8b:0123456789ab-g37";
        assert_eq!(route().await.unwrap(), copy);
        // The copy replaces the source in memory; the route must not flip back.
        loaded.store(false, Ordering::SeqCst);
        assert_eq!(route().await.unwrap(), copy);
        assert_eq!(stop().iter().filter(|(line, _)| line.starts_with("POST /api/create ")).count(), 1);
    }

    #[test]
    fn automatic_selection_reserves_memory_storage_and_never_uses_a_large_alias() {
        for (ram, available, disk, gpu, expected) in [
            (8, 8, 30, true, None),
            (16, 16, 30, true, Some("qwen3.5:4b")),
            (32, 32, 30, true, Some("qwen3:8b")),
            (32, 6, 30, true, None),
            (32, 32, 30, false, None),
            (16, 8, 30, true, None),
            (4, 4, 30, true, None), (32, 3, 30, true, None), (32, 32, 1, true, None),
        ] {
            let choices = candidates(ram * GIB, available * GIB, disk * GIB, gpu);
            assert_eq!(choices.first().map(|c| c.model), expected);
            assert!(choices.iter().all(|c| c.parameters_billions <= 8.0 && !c.model.ends_with(":latest")));
        }
    }
}
