#[cfg(desktop)]
mod app_maintenance;
mod hidden_process;
#[cfg(desktop)]
mod agent_ctl;
mod avatar_motion;
mod avatar_mind;
mod avatar_free_time;
mod avatar_activity;
#[cfg(debug_assertions)]
#[doc(hidden)]
pub mod character_bench;
mod launch_at_login;
mod ctl_ui;
mod openrtc_installation;
mod self_config;
mod self_config_approval;
mod window_chrome;
mod native_product_identity;
pub use native_product_identity::NativeProductIdentity;
mod fabric_admin;
mod fabric_tools;
mod file_search;
mod file_changes;
mod file_devices;
mod file_vision;
mod hermes_backend;
mod call_speech_stream;
mod hermes_session_home_rebind;
mod dispatch_trace;
mod hermes_presentation;
mod hermes_desktop_admission;
pub use hermes_presentation::{bind_native_guidance_goal, stop_native_guidance, NativeHermesExecution, NativeHermesExecutionPhase, NativeHermesPresentationHost};
pub use hermes_backend::native_guidance_goal_control;
pub use hermes_backend::desktop_control as native_desktop_control;
mod avatar_presentation;
pub use avatar_presentation::{NativePresentationCaller, NativePresentationHandler};
mod hermes_result_media;
mod hermes_reports;
mod hermes_gateway;
mod hermes_management_process;
mod hermes_host_process;
mod hermes_retirement;
mod hermes_workspace;
mod llm_backend;
mod avatar_mode;
#[cfg(desktop)]
mod avatar_overlay;
mod developer_api;
mod t3_hermes;
mod managed_ollama;
mod fast_llama;
mod strata_engine;
mod managed_opencode;
mod inference_hosting;
mod inference_client;
mod ollama_residency;
mod vram_budget;
mod runtime_download;
mod runtime_installations;
mod assistant_setup;
mod local_tts;
mod oauth_callback;
use assistant_local_speech as local_speech;
use tauri::Manager;
mod computer_name;
mod device_identity;
mod device_state;
mod openrtc_device_signer;
mod pairing_identity;
mod transport_trust;
mod tool_result_images;

fn assistant_openrtc_config() -> openrtc_tauri_plugin::OpenRtcTauriConfig {
    let mut config = openrtc_tauri_plugin::OpenRtcTauriConfig::from_env();
    if config.api_key.trim().is_empty() {
        config.api_key = option_env!("ASSISTANT_OPENRTC_API_KEY")
            .unwrap_or_default()
            .to_string();
    }
    config.data_dir = native_e2e_openrtc_data_dir(
        std::env::var("VITE_ASSISTANT_E2E").ok().as_deref() == Some("1"),
        std::env::var("ASSISTANT_NATIVE_APP_E2E_OPENRTC_DATA_DIR")
            .ok()
            .as_deref(),
    )
    .expect("invalid native E2E OpenRTC data directory");
    config
}

fn native_e2e_openrtc_data_dir(
    e2e_enabled: bool,
    configured: Option<&str>,
) -> Result<Option<std::path::PathBuf>, String> {
    if !e2e_enabled {
        return Ok(None);
    }
    let Some(configured) = configured.map(str::trim).filter(|value| !value.is_empty()) else {
        return Err("ASSISTANT_NATIVE_APP_E2E_OPENRTC_DATA_DIR is required in native E2E".into());
    };
    let path = std::path::PathBuf::from(configured);
    if !path.is_absolute() {
        return Err("native E2E OpenRTC data directory must be absolute".into());
    }
    Ok(Some(path))
}

/// The avatar plugin uses these callbacks; preferences still have one native owner.
pub fn tts_auto_response(app: &tauri::AppHandle) -> Result<bool, String> {
    local_tts::preferences(app).map(|p| p.auto_response)
}
pub fn toggle_tts_auto_response(app: &tauri::AppHandle) -> Result<bool, String> {
    local_tts::set_preferences(app, None).map(|p| p.auto_response)
}
#[tauri::command]
fn assistant_desktop_tts_preferences(app: tauri::AppHandle, enabled: Option<bool>) -> Result<local_tts::Preferences, String> {
    if enabled.is_some() { local_tts::set_preferences(&app, enabled) } else { local_tts::preferences(&app) }
}
#[tauri::command]
fn assistant_desktop_tts_setup_status(app: tauri::AppHandle, model: Option<local_tts::VoiceModel>) -> Result<local_tts::VoiceSetup, String> { local_tts::voice_setup(&app, model.unwrap_or_default()) }
#[tauri::command]
async fn assistant_desktop_tts_choose_reference(app: tauri::AppHandle) -> Result<Option<local_tts::VoiceReferenceChoice>, String> {
    tauri::async_runtime::spawn_blocking(move || local_tts::choose_voice_reference(&app)).await.map_err(|e| e.to_string())?
}
#[tauri::command]
async fn assistant_desktop_tts_install(app: tauri::AppHandle, selection_id: String, transcript: String, model: Option<local_tts::VoiceModel>) -> Result<local_tts::VoiceSetup, String> {
    tauri::async_runtime::spawn_blocking(move || local_tts::install_voice(&app, selection_id, transcript, model.unwrap_or_default())).await.map_err(|e| e.to_string())?
}
#[tauri::command]
async fn assistant_desktop_tts_prepare(app: tauri::AppHandle, model: Option<local_tts::VoiceModel>) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || local_tts::prepare(&app, model.unwrap_or_default())).await.map_err(|e| e.to_string())?
}
#[tauri::command]
async fn assistant_desktop_tts_play(app: tauri::AppHandle, text: String, speed: f64, request_id: String, automatic: bool, model: Option<local_tts::VoiceModel>) -> Result<(), String> {
    let generation = local_tts::admit(&app, automatic)?;
    tauri::async_runtime::spawn_blocking(move || local_tts::play(&app, text, speed, request_id, generation, model.unwrap_or_default())).await.map_err(|e| e.to_string())?
}
#[tauri::command]
fn assistant_desktop_tts_stop(app: tauri::AppHandle) -> Result<(), String> {
    let _ = tauri::Emitter::emit(&app, "assistant-avatar-speech", serde_json::json!({ "stop": true }));
    local_tts::stop()
}

#[tauri::command]
async fn assistant_desktop_tts_render(app: tauri::AppHandle, text: String, speed: f64, request_id: String, model: local_tts::VoiceModel) -> Result<tauri::ipc::Response, String> {
    let cancelled = local_tts::admit_render(&request_id)?;
    let bytes = tauri::async_runtime::spawn_blocking(move || local_tts::render(&app, text, speed, request_id, model, cancelled)).await.map_err(|e| e.to_string())??;
    Ok(tauri::ipc::Response::new(bytes))
}
#[tauri::command]
fn assistant_desktop_tts_cancel_render(request_id: String) -> Result<(), String> { local_tts::cancel_render(&request_id) }

#[tauri::command]
async fn assistant_desktop_call_speech_speak(app: tauri::AppHandle, request_id: String, text: String) -> Result<String, String> {
    match call_speech_stream::speak(&app, request_id, text).await? {
        call_speech_stream::SpeakOutcome::Streamed => Ok("streamed".into()),
        call_speech_stream::SpeakOutcome::Fallback => Ok("fallback".into()),
    }
}

#[tauri::command]
fn assistant_desktop_call_speech_stop(request_id: Option<String>) -> Result<(), String> {
    call_speech_stream::stop(request_id.as_deref());
    Ok(())
}

#[tauri::command]
fn assistant_desktop_health() -> &'static str {
    "ok"
}

#[tauri::command]
fn assistant_desktop_e2e_event(event: String) {
    eprintln!("[assistant-e2e][desktop] {event}");
}

/// Writes one `ASSISTANT_DISPATCH_TRACE=1` line for a WebView-side stage and
/// returns whether tracing is on, so the caller can stop sending when it is off.
#[tauri::command]
fn assistant_desktop_dispatch_trace(stage: String, detail: String) -> bool {
    dispatch_trace::event(&stage, &detail)
}

#[tauri::command]
fn openrtc_get_transport_trust_identity(
    app: tauri::AppHandle,
) -> Result<assistant_native_transport_trust::TransportTrustIdentitySnapshot, String> {
    use tauri::Manager;
    let app_data_dir = app
        .path()
        .app_local_data_dir()
        .map_err(|error| error.to_string())?;
    let identity = transport_trust::identity(&app_data_dir);
    if std::env::var("VITE_ASSISTANT_E2E").ok().as_deref() == Some("1") {
        let event = match &identity {
            Ok(identity) => serde_json::json!({
                "kind": "transport-trust-provider",
                "backend": &identity.backend,
            }),
            Err(_) => serde_json::json!({
                "kind": "transport-trust-provider-error",
                "errorCode": "native_identity_unavailable",
            }),
        };
        eprintln!("[assistant-e2e][desktop] {event}");
    }
    identity
}

#[tauri::command]
fn openrtc_sign_transport_trust_challenge(
    app: tauri::AppHandle,
    challenge: String,
) -> Result<String, String> {
    use tauri::Manager;
    let app_data_dir = app
        .path()
        .app_local_data_dir()
        .map_err(|error| error.to_string())?;
    transport_trust::sign(&app_data_dir, &challenge)
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct DesktopE2eRuntimeConfig {
    revoke_device_id: Option<String>,
    open_rtc_auth: E2eOpenRtcAuth,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct E2eOpenRtcAuth {
    user_id: String,
    assertion: String,
    provider_id: Option<String>,
    expires_at_ms: u64,
}

#[tauri::command]
fn assistant_desktop_e2e_runtime_config() -> Option<DesktopE2eRuntimeConfig> {
    (std::env::var("VITE_ASSISTANT_E2E").ok().as_deref() == Some("1")).then(|| {
        let required = |name: &str| {
            std::env::var(name)
                .unwrap_or_else(|_| panic!("{name} is required for native desktop E2E"))
        };
        DesktopE2eRuntimeConfig {
            revoke_device_id: std::env::var("ASSISTANT_NATIVE_APP_E2E_REVOKE_DEVICE_ID")
                .ok()
                .filter(|value| !value.trim().is_empty()),
            open_rtc_auth: E2eOpenRtcAuth {
                user_id: required("ASSISTANT_NATIVE_APP_E2E_OPENRTC_USER_ID"),
                assertion: required("ASSISTANT_NATIVE_APP_E2E_OPENRTC_ASSERTION"),
                provider_id: std::env::var("ASSISTANT_NATIVE_APP_E2E_OPENRTC_PROVIDER_ID").ok(),
                expires_at_ms: required("ASSISTANT_NATIVE_APP_E2E_OPENRTC_EXPIRES_AT_MS")
                    .parse()
                    .expect("native desktop E2E OpenRTC expiry must be an integer"),
            },
        }
    })
}

#[tauri::command]
fn assistant_desktop_setup_status(app: tauri::AppHandle) -> Result<assistant_setup::SetupStatus, String> { assistant_setup::status(&app) }

#[tauri::command]
async fn assistant_desktop_setup_export(app: tauri::AppHandle) -> Result<bool, String> { assistant_setup::export_diagnostics(app).await }

#[tauri::command]
fn assistant_desktop_runtime_installations(app: tauri::AppHandle) -> Result<Vec<runtime_installations::Installation>, String> { runtime_installations::inventory(&app) }

#[tauri::command]
async fn assistant_desktop_runtime_select(app: tauri::AppHandle, runtime: runtime_installations::Runtime, selection: runtime_installations::Selection) -> Result<Vec<runtime_installations::Installation>, String> {
    runtime_installations::select(app, runtime, selection).await
}

#[tauri::command]
async fn assistant_desktop_managed_ollama_update(app: tauri::AppHandle) -> Result<String, String> {
    runtime_installations::update_managed_ollama(app).await
}

#[tauri::command]
async fn assistant_desktop_managed_opencode_update(app: tauri::AppHandle) -> Result<String, String> {
    runtime_installations::update_managed_opencode(app).await
}

#[tauri::command]
fn assistant_desktop_opencode_status(app: tauri::AppHandle) -> managed_opencode::Status {
    managed_opencode::status(&app)
}

#[tauri::command]
async fn assistant_desktop_inference_hosting_status(app: tauri::AppHandle) -> Result<inference_hosting::Status, String> {
    inference_hosting::status(&app)
}

#[tauri::command]
async fn assistant_desktop_inference_hosting_configure(
    app: tauri::AppHandle,
    settings: inference_hosting::Settings,
) -> Result<inference_hosting::Status, String> {
    inference_hosting::configure(&app, settings)
}

#[tauri::command]
async fn assistant_desktop_inference_proxy(
    app: tauri::AppHandle,
    sender_device_id: String,
    request: inference_hosting::ProxyRequest,
) -> Result<inference_hosting::ProxyResponse, String> {
    file_devices::enrolled(&app, &sender_device_id)?;
    developer_api::proxy_enrolled(&app, request).await
}

/// Launch at login for this computer; `enabled` changes it, otherwise it is read.
#[tauri::command]
fn assistant_desktop_launch_at_login(app: tauri::AppHandle, enabled: Option<bool>) -> Result<launch_at_login::LaunchAtLogin, String> {
    let identifier = app.config().identifier.clone();
    match enabled {
        Some(enabled) => launch_at_login::set(&identifier, enabled),
        None => Ok(launch_at_login::status(&identifier)),
    }
}

#[tauri::command]
async fn assistant_desktop_background_service(app: tauri::AppHandle, enabled: Option<bool>) -> Result<hermes_backend::BackgroundServiceStatus, String> {
    hermes_backend::background_service(app, enabled).await
}

#[tauri::command]
async fn assistant_desktop_setup_prepare(app: tauri::AppHandle, selected_model: Option<String>) -> Result<assistant_setup::SetupStatus, String> {
    assistant_setup::prepare(app, selected_model).await
}

#[tauri::command]
async fn assistant_desktop_ollama_start(app: tauri::AppHandle) -> Result<(), String> { llm_backend::ensure_serving(&app).await }

#[tauri::command]
async fn assistant_desktop_ollama_residency(app: tauri::AppHandle, enabled: Option<bool>) -> Result<bool, String> {
    ollama_residency::setting(&app, enabled).await
}

#[tauri::command]
async fn assistant_desktop_ollama_status(
    app: tauri::AppHandle,
    selected_model: Option<String>,
    inventory_only: Option<bool>,
) -> llm_backend::OllamaStatus {
    if inventory_only == Some(true) {
        llm_backend::ollama_inventory(&app, selected_model).await
    } else {
        llm_backend::status(&app, selected_model).await
    }
}

/// This computer's cap on GPU memory for local models. Saves it when `max_vram_percent` is set.
#[tauri::command]
async fn assistant_desktop_vram_budget(app: tauri::AppHandle, max_vram_percent: Option<u8>) -> Result<vram_budget::VramBudget, String> {
    vram_budget::setting(&app, max_vram_percent).await
}

/// Avatar llama.cpp: `status`, `install`, `download` (Hugging Face files), `serve` (a model) or `stop`.
#[tauri::command]
async fn assistant_desktop_fast_llama(app: tauri::AppHandle, operation: String, files: Option<Vec<fast_llama::ModelFile>>,
    request: Option<fast_llama::ServeRequest>, model: Option<String>) -> Result<serde_json::Value, String> {
    match (operation.as_str(), files, request, model) {
        ("status", None, None, None) => fast_llama::status(&app).await,
        ("install", None, None, None) => { fast_llama::install(&app).await?; fast_llama::status(&app).await }
        ("download", Some(files), None, None) => fast_llama::download(&app, files).await,
        ("serve", None, Some(request), None) => fast_llama::serve(&app, request).await,
        ("stop", None, None, None) => Ok(fast_llama::stop(&app).await),
        ("remove", None, None, Some(model)) => fast_llama::remove(&app, &model).await,
        _ => Err("Unknown Avatar llama.cpp request.".into()),
    }
}

/// Strata run by Avatar: `status`, `install`, `prepare` (download a catalog build), `serve`, `stop`, `remove`
/// or `limits` (RAM to leave for other apps and chats at once).
#[tauri::command]
async fn assistant_desktop_strata(app: tauri::AppHandle, operation: String, request: Option<strata_engine::Request>,
    model: Option<String>, limits: Option<strata_engine::Limits>) -> Result<serde_json::Value, String> {
    match (operation.as_str(), request, model) {
        ("limits", None, None) => strata_engine::set_limits(&app, limits.ok_or("Unknown Strata request.")?).await,
        ("status", None, None) => strata_engine::status(&app).await,
        ("install", None, None) => { strata_engine::install(&app).await?; strata_engine::status(&app).await }
        ("prepare", Some(request), None) => strata_engine::prepare(&app, request).await,
        ("serve", Some(request), None) => strata_engine::serve(&app, request).await,
        ("stop", None, None) => Ok(strata_engine::stop(&app).await),
        ("remove", None, Some(model)) => strata_engine::remove(&app, &model).await,
        _ => Err("Unknown Strata request.".into()),
    }
}

/// `model`, or an Ollama copy of it with fewer GPU layers, within the smaller of the
/// profile's `max_vram_gb` and this computer's GPU memory budget. The budget applies
/// to the model itself only when Avatar did not start the Ollama server with it.
#[tauri::command]
async fn assistant_desktop_ollama_vram_capped_model(app: tauri::AppHandle, model: String, max_vram_gb: Option<f64>) -> Result<String, String> {
    let profile_cap = match max_vram_gb {
        Some(gb) if !gb.is_finite() || !(1.0..=512.0).contains(&gb) => {
            return Err("A profile's GPU memory cap must be between 1 and 512 GB.".into());
        }
        Some(gb) => Some((gb * (1u64 << 30) as f64) as u64),
        None => None,
    };
    let cap = match (profile_cap, vram_budget::per_model_budget_bytes(&app).await) {
        (Some(profile), Some(host)) => Some(profile.min(host)),
        (profile, host) => profile.or(host),
    };
    match cap {
        Some(cap) => managed_ollama::prepare_vram_capped_model_at(&model, cap, &llm_backend::ollama_endpoint()).await,
        None => Ok(model),
    }
}

/// Installed Ollama tags with their size, quantization and configured context.
#[tauri::command]
async fn assistant_desktop_ollama_models() -> Result<Vec<llm_backend::OllamaModelDetail>, String> {
    llm_backend::model_details().await
}

/// Load a chosen Ollama model and check that Hermes gets its context window.
#[tauri::command]
async fn assistant_desktop_ollama_load_model(
    app: tauri::AppHandle, model: String, verify: Option<bool>, keep_alive_seconds: Option<i64>, context_tokens: Option<u64>,
) -> Result<(), String> {
    let loaded = managed_ollama::load_model_at(
        &model, &llm_backend::ollama_endpoint(), verify == Some(true), keep_alive_seconds, context_tokens,
    ).await;
    // Loading resets Ollama's unload timer; keep a pinned model pinned.
    ollama_residency::refresh(app);
    loaded
}

#[tauri::command]
async fn assistant_desktop_ollama_install(app: tauri::AppHandle) -> Result<(), String> {
    llm_backend::install(&app).await
}

#[tauri::command]
async fn assistant_desktop_ollama_pull(app: tauri::AppHandle, model: String) -> Result<(), String> {
    llm_backend::pull_model(app, model).await
}

#[tauri::command]
async fn assistant_desktop_ollama_delete_model(
    app: tauri::AppHandle,
    model: String,
) -> Result<llm_backend::OllamaDeleteModelResult, String> {
    llm_backend::delete_model(&app, model).await
}

#[tauri::command]
async fn assistant_desktop_avatar_mode(app: tauri::AppHandle, enabled: Option<bool>, here: Option<bool>, move_windows: Option<bool>) -> Result<avatar_mode::Status, String> {
    if let Some(here) = here { avatar_mode::set_here(app.clone(), here).await?; }
    if let Some(on) = move_windows { avatar_mode::set_move_windows(&app, on).await?; }
    match enabled { Some(enabled) => avatar_mode::set(app, enabled).await, None => Ok(avatar_mode::status(&app)) }
}

#[cfg(desktop)]
pub use avatar_overlay::{assistant_desktop_overlay_action, assistant_desktop_overlay_choose_vrm, assistant_desktop_overlay_settings};
#[tauri::command]
async fn assistant_desktop_developer_api_status(app: tauri::AppHandle) -> developer_api::Status {
    developer_api::status(app).await
}
#[tauri::command]
async fn assistant_desktop_developer_api_configure(app: tauri::AppHandle, settings: assistant_developer_api::Settings) -> Result<developer_api::Status, String> {
    developer_api::configure(app, settings).await
}
#[tauri::command]
async fn assistant_desktop_developer_api_issue_key(app: tauri::AppHandle, args: assistant_developer_api::IssueKey) -> Result<assistant_developer_api::IssuedKey, String> {
    developer_api::issue_key(app, args).await
}
#[tauri::command]
async fn assistant_desktop_developer_api_revoke_key(app: tauri::AppHandle, id: String) -> Result<developer_api::Status, String> {
    developer_api::revoke_key(app, id).await
}
#[tauri::command]
async fn assistant_desktop_developer_api_stop(app: tauri::AppHandle) -> Result<developer_api::Status, String> {
    developer_api::stop_sharing(app).await
}


#[tauri::command]
async fn assistant_desktop_hermes_status(app: tauri::AppHandle) -> Result<hermes_backend::HermesStatus, String> {
    tauri::async_runtime::spawn_blocking(move || hermes_backend::status(&app))
        .await
        .map_err(|_| "Hermes status check stopped unexpectedly.".to_string())
}

#[tauri::command]
async fn assistant_desktop_hermes_install(
    app: tauri::AppHandle,
    selected_model: Option<String>,
) -> Result<hermes_backend::HermesStatus, String> {
    hermes_backend::install(app, selected_model).await
}

#[tauri::command]
async fn assistant_desktop_hermes_auto_update(
    app: tauri::AppHandle,
) -> Result<hermes_backend::HermesUpdateOutcome, String> {
    hermes_backend::auto_update(app).await
}

#[tauri::command]
fn assistant_desktop_hermes_workspace(app: tauri::AppHandle) -> Result<Option<String>, String> {
    hermes_workspace::load(&app)
}

#[tauri::command]
async fn assistant_desktop_hermes_choose_workspace(
    app: tauri::AppHandle,
) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || hermes_workspace::choose(&app))
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
fn assistant_desktop_hermes_clear_workspace(app: tauri::AppHandle) -> Result<(), String> {
    hermes_workspace::clear(&app)
}

#[tauri::command]
async fn assistant_desktop_hermes_computer_use_capture(
    app: tauri::AppHandle,
    capture_id: String,
) -> Result<hermes_backend::HermesComputerUseCapture, String> {
    tauri::async_runtime::spawn_blocking(move || hermes_backend::read_computer_use_capture(&app, &capture_id))
        .await.map_err(|_| "Tool capture could not be saved.")?
}

#[tauri::command]
async fn assistant_desktop_tool_result_image(
    app: tauri::AppHandle,
    image: tool_result_images::ResultImage,
) -> Result<String, String> {
    use tauri::Manager;
    let directory = app.path().app_local_data_dir()
        .map_err(|_| "Tool result storage is unavailable.")?
        .join("tool-result-images");
    tauri::async_runtime::spawn_blocking(move || tool_result_images::data_url(&directory, &image))
        .await.map_err(|_| "Tool result image read failed.")?
}

#[tauri::command]
async fn assistant_desktop_read_report(app: tauri::AppHandle, report: assistant_result_media_store::reports::MarkdownReport) -> Result<Vec<u8>, String> {
    use tauri::Manager;
    let directory = app.path().app_local_data_dir().map_err(|_| "Report storage is unavailable.")?.join("tool-result-reports");
    tauri::async_runtime::spawn_blocking(move || assistant_result_media_store::reports::load(&directory, &report))
        .await.map_err(|_| "Report verification failed.")?
}

#[tauri::command]
async fn assistant_open_received_report(app: tauri::AppHandle, report: assistant_result_media_store::reports::MarkdownReport, bytes: Vec<u8>) -> Result<(), String> {
    use tauri::Manager;
    use tauri_plugin_opener::OpenerExt;
    let directory = app.path().app_local_data_dir().map_err(|_| "Report storage is unavailable.")?.join("tool-result-reports");
    let path = tauri::async_runtime::spawn_blocking(move || {
        assistant_result_media_store::reports::import_verified_bytes(&directory, &report, &bytes)?;
        assistant_result_media_store::reports::verified_open_path(&directory, &report)
    }).await.map_err(|_| "Report verification failed.")??;
    app.opener().open_path(path.to_string_lossy(), None::<&str>).map_err(|_| "Could not open the report. Set a default app for Markdown files.".to_string())
}

#[tauri::command]
async fn assistant_desktop_open_report(app: tauri::AppHandle, report: assistant_result_media_store::reports::MarkdownReport) -> Result<(), String> {
    use tauri::Manager;
    use tauri_plugin_opener::OpenerExt;
    let directory = app.path().app_local_data_dir().map_err(|_| "Report storage is unavailable.")?.join("tool-result-reports");
    let path = tauri::async_runtime::spawn_blocking(move || assistant_result_media_store::reports::verified_open_path(&directory, &report))
        .await.map_err(|_| "Report verification failed.")??;
    app.opener().open_path(path.to_string_lossy(), None::<&str>).map_err(|_| "Could not open the report. Set a default app for Markdown files.".to_string())
}

#[tauri::command]
async fn assistant_desktop_harness_start(
    app: tauri::AppHandle,
    selected_model: Option<String>,
) -> Result<(), String> {
    hermes_backend::start_after_setup(app, selected_model).await
}

#[tauri::command]
async fn assistant_desktop_harness_create_session(
    app: tauri::AppHandle,
    cwd: Option<String>,
    session_id: Option<String>,
    profile: Option<String>,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || hermes_backend::create_session(&app, cwd, session_id, profile))
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
async fn assistant_desktop_harness_prompt(
    app: tauri::AppHandle,
    session_id: String,
    cwd: Option<String>,
    input: String,
    request_id: String,
    conversation_id: Option<String>,
    conversation_persona: Option<String>,
    conversation_context: Option<serde_json::Value>,
    model_override: Option<serde_json::Value>,
) -> Result<serde_json::Value, String> {
    if session_id.starts_with("companion:")
        && std::env::var("ASSISTANT_HERMES_NATIVE_CONVERSATION_VERSION").as_deref() == Ok("1") {
        return hermes_backend::native_prompt_session(&app, session_id, cwd, input, request_id,
            conversation_id.ok_or("Native prompts require their original conversation identity.")?).await;
    }
    tauri::async_runtime::spawn_blocking(move || {
        hermes_backend::prompt_session(&app, session_id, cwd, input, request_id, conversation_persona, conversation_context, model_override)
            .map(serde_json::Value::String)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
async fn assistant_desktop_harness_observe_human(
    app: tauri::AppHandle, session_id: String, request_id: String, conversation_id: String,
) -> Result<serde_json::Value, String> {
    hermes_backend::native_observe_human(&app, session_id, request_id, conversation_id).await
}

#[tauri::command]
async fn assistant_desktop_harness_cancel(
    app: tauri::AppHandle,
    request_id: String,
    session_id: Option<String>,
    conversation_id: Option<String>,
) -> Result<serde_json::Value, String> {
    if let Some(session_id) = session_id.filter(|id| id.starts_with("companion:")) {
        if std::env::var("ASSISTANT_HERMES_NATIVE_CONVERSATION_VERSION").as_deref() == Ok("1") {
            return hermes_backend::native_cancel_prompt(&app, session_id, request_id,
                conversation_id.ok_or("Native cancellation requires the original conversation identity.")?).await;
        }
    }
    tauri::async_runtime::spawn_blocking(move || {
        hermes_backend::cancel_prompt(&app, &request_id).map(|_| serde_json::Value::Null)
    }).await.map_err(|error| error.to_string())?
}

#[tauri::command]
fn assistant_desktop_harness_respond_permission(
    app: tauri::AppHandle,
    request_id: i64,
    prompt_request_id: String,
    decision: hermes_backend::HermesPermissionDecision,
) -> Result<(), String> {
    hermes_backend::respond_to_permission(&app, &prompt_request_id, request_id, decision)
}

#[tauri::command]
async fn assistant_desktop_harness_memory(
    app: tauri::AppHandle,
    request: serde_json::Value,
) -> Result<serde_json::Value, String> {
    tauri::async_runtime::spawn_blocking(move || hermes_backend::memory_control(&app, request))
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
async fn assistant_desktop_hermes_management_request(
    app: tauri::AppHandle,
    method: String,
    path: String,
    profile: Option<String>,
    body: Option<serde_json::Value>,
    idempotency_key: Option<String>,
) -> Result<serde_json::Value, String> {
    hermes_backend::management_request(&app, method, path, profile, body, idempotency_key).await
}

#[tauri::command]
async fn assistant_desktop_hermes_gateway_probe(
    app: tauri::AppHandle,
    method: String,
    params: serde_json::Value,
) -> Result<serde_json::Value, String> {
    hermes_backend::gateway_probe(&app, method, params).await
}

#[tauri::command]
async fn assistant_desktop_hermes_gateway_control(
    app: tauri::AppHandle,
    method: String,
    params: serde_json::Value,
) -> Result<serde_json::Value, String> {
    hermes_backend::gateway_control(&app, method, params).await
}

#[tauri::command]
fn assistant_desktop_harness_stop() {
    hermes_backend::stop();
}

#[tauri::command]
fn assistant_desktop_speech_status(
    app: tauri::AppHandle,
) -> Result<local_speech::SpeechModelStatus, String> {
    local_speech::status(&app)
}

#[tauri::command]
async fn assistant_desktop_speech_install(
    app: tauri::AppHandle,
) -> Result<local_speech::SpeechModelStatus, String> {
    local_speech::install(app).await
}

#[tauri::command]
fn assistant_desktop_speech_cancel_install() {
    local_speech::cancel_install();
}

#[tauri::command]
fn assistant_desktop_voice_call_speech_status(
    app: tauri::AppHandle,
) -> Result<local_speech::voice_call::VoiceCallSpeechStatus, String> {
    local_speech::voice_call::status(&app)
}

#[tauri::command]
async fn assistant_desktop_voice_call_speech_install(
    app: tauri::AppHandle,
) -> Result<local_speech::voice_call::VoiceCallSpeechStatus, String> {
    local_speech::voice_call::install(app).await
}

#[tauri::command]
fn assistant_desktop_voice_call_speech_cancel_install() {
    local_speech::voice_call::cancel_install();
}

#[tauri::command]
async fn assistant_desktop_speech_transcribe(
    app: tauri::AppHandle,
    sample_rate: u32,
    samples: Vec<f32>,
) -> Result<local_speech::SpeechTranscript, String> {
    tauri::async_runtime::spawn_blocking(move || {
        local_speech::transcribe(&app, sample_rate, samples)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
fn assistant_desktop_speech_partial_begin() {
    local_speech::partial_begin();
}

#[tauri::command]
fn assistant_desktop_speech_partial_cancel() {
    local_speech::partial_cancel();
}

#[tauri::command]
async fn assistant_desktop_speech_partial_append(
    app: tauri::AppHandle,
    sample_rate: u32,
    samples: Vec<f32>,
) -> Result<local_speech::SpeechTranscript, String> {
    tauri::async_runtime::spawn_blocking(move || {
        local_speech::partial_append(&app, sample_rate, samples)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
async fn assistant_desktop_conversation_workspace(
    app: tauri::AppHandle,
    request: assistant_conversation_store::WorkspaceRepositoryRequest,
    remote_workspace: Option<bool>,
) -> Result<assistant_conversation_store::WorkspaceRepositoryResponse, String> {
    tauri::async_runtime::spawn_blocking(move || {
        if remote_workspace.unwrap_or_default()
            || native_product_identity::current().uses_client_workspace()
        {
            return assistant_conversation_store::execute_workspace_client(&app, request);
        }
        assistant_conversation_store::execute_workspace(&app, request)
    })
    .await
    .map_err(|error| error.to_string())?
}

/// Replicated history. The host's signing key and keychain marks
/// are resolved here from the OS credential store; the webview never sends
/// keys, anchors or roster entries.
#[tauri::command]
async fn assistant_desktop_history_replica(
    app: tauri::AppHandle,
    request: assistant_conversation_store::replica_store::ReplicaRequest,
) -> Result<serde_json::Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        use tauri::Manager;
        if native_product_identity::current().uses_client_workspace() {
            return Err("Replicated history is not available in this desktop product yet.".into());
        }
        let app_data_dir = app.path().app_local_data_dir().map_err(|error| error.to_string())?;
        assistant_conversation_store::execute_replica(&app, request, false, |connection| {
            use assistant_conversation_store::replica_store::{signing_identity, CredentialSlotMarks};
            let host = assistant_conversation_store::replica_host_device_id(connection)?
                .ok_or_else(|| "Conversation storage has no host yet.".to_string())?;
            let signing_key = pairing_identity::load(&app_data_dir, &host)?
                .map(|identity| signing_identity(&identity, Some(&host)).map(|(_, key, _)| key))
                .transpose()
                .map_err(|error| error.to_string())?;
            let (load_dir, store_dir) = (app_data_dir.clone(), app_data_dir.clone());
            let (load_host, store_host) = (host.clone(), host);
            Ok(assistant_conversation_store::ReplicaCredentials {
                signing_key,
                marks: Box::new(CredentialSlotMarks {
                    load: Box::new(move || pairing_identity::load_history_marks(&load_dir, &load_host)),
                    store: Box::new(move |marks| pairing_identity::store_history_marks(&store_dir, &store_host, marks)),
                }),
                client_enrollment: None,
            })
        })
    })
    .await
    .map_err(|error| error.to_string())?
}

#[cfg(desktop)]
#[tauri::command]
async fn assistant_desktop_app_maintenance(
    app: tauri::AppHandle,
    request: app_maintenance::Request,
    actor: Option<app_maintenance::Actor>,
) -> Result<app_maintenance::ResultStatus, String> {
    if !native_product_identity::current().permits_runtime_installation() || native_product_identity::current().uses_client_workspace() { return Err("This product does not host desktop updates.".into()); }
    app_maintenance::handle(app, request, actor).await
}

#[cfg(not(desktop))]
#[tauri::command]
async fn assistant_desktop_app_maintenance() -> Result<(), String> {
    Err("App updates are managed by the device’s app store.".into())
}

#[tauri::command]
async fn assistant_desktop_conversation_pairing(
    app: tauri::AppHandle,
    request: assistant_conversation_store::PairingRepositoryRequest,
) -> Result<assistant_conversation_store::PairingRepositoryResponse, String> {
    tauri::async_runtime::spawn_blocking(move || {
        if native_product_identity::current().uses_client_workspace() {
            return Err("Client-only product cannot open the host pairing repository".into());
        }
        assistant_conversation_store::execute_pairing(&app, request)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
async fn assistant_desktop_harness_store(
    app: tauri::AppHandle,
    request: assistant_harness_fleet_store::HarnessStoreRequest,
) -> Result<assistant_harness_fleet_store::HarnessStoreResponse, String> {
    tauri::async_runtime::spawn_blocking(move || {
        assistant_harness_fleet_store::execute(&app, request)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
fn assistant_desktop_pairing_identity_load(
    app: tauri::AppHandle,
    device_id: String,
) -> Result<Option<serde_json::Value>, String> {
    use tauri::Manager;
    let app_data_dir = app
        .path()
        .app_local_data_dir()
        .map_err(|error| error.to_string())?;
    pairing_identity::load(&app_data_dir, &device_id)
}

#[tauri::command]
fn assistant_desktop_pairing_identity_store(
    app: tauri::AppHandle,
    device_id: String,
    identity: serde_json::Value,
) -> Result<(), String> {
    use tauri::Manager;
    let app_data_dir = app
        .path()
        .app_local_data_dir()
        .map_err(|error| error.to_string())?;
    pairing_identity::store(&app_data_dir, &device_id, &identity)
}

#[tauri::command]
fn assistant_desktop_pairing_identity_delete(
    app: tauri::AppHandle,
    device_id: String,
) -> Result<(), String> {
    use tauri::Manager;
    let app_data_dir = app
        .path()
        .app_local_data_dir()
        .map_err(|error| error.to_string())?;
    pairing_identity::delete(&app_data_dir, &device_id)
}

#[tauri::command]
fn assistant_desktop_computer_name() -> Option<String> {
    computer_name::load()
}

#[tauri::command]
async fn assistant_desktop_device_identity_load(
    app: tauri::AppHandle,
    preferred_device_id: Option<String>,
    existing_only: Option<bool>,
) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        device_identity::resolve(
            &app,
            preferred_device_id.as_deref(),
            existing_only.unwrap_or(false),
        )
    }).await.map_err(|error| error.to_string())?
}

#[tauri::command]
async fn assistant_desktop_fabric_pending_approvals(
    app: tauri::AppHandle,
) -> Result<Vec<fabric_admin::FabricPendingApproval>, String> {
    fabric_admin::list(&app).await
}

/// Changes an agent asked `avatar` to make, waiting for the owner.
#[tauri::command]
fn assistant_desktop_self_config_pending_approvals() -> Vec<self_config_approval::PendingApproval> {
    self_config_approval::Broker::global().pending()
}

#[tauri::command]
fn assistant_desktop_self_config_decide_approval(id: String, allow: bool) -> Result<(), String> {
    self_config_approval::Broker::global().decide(&id, allow)
}

/// The window's answer to an `avatar ui` request.
#[tauri::command]
fn assistant_desktop_ctl_ui_reply(id: String, result: Option<serde_json::Value>, error: Option<String>) {
    ctl_ui::reply(&id, result, error);
}

#[tauri::command]
async fn assistant_desktop_fabric_status(
    app: tauri::AppHandle,
) -> Result<fabric_admin::FabricStatus, String> {
    fabric_admin::status(&app).await
}

#[tauri::command]
async fn assistant_desktop_fabric_decide_approval(
    app: tauri::AppHandle,
    subject_digest: String,
    allow: bool,
) -> Result<(), String> {
    fabric_admin::decide(&app, &subject_digest, allow).await
}

#[cfg(desktop)]
struct DesktopInstanceLock {
    _file: std::fs::File,
}

#[cfg(desktop)]
impl DesktopInstanceLock {
    fn acquire(app_data_dir: &std::path::Path) -> std::io::Result<Self> {
        std::fs::create_dir_all(app_data_dir)?;
        let path = app_data_dir.join("assistant-instance.lock");
        let mut options = std::fs::OpenOptions::new();
        options.read(true).write(true).create(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let file = options.open(path)?;
        fs2::FileExt::try_lock_exclusive(&file)?;
        Ok(Self { _file: file })
    }
}


#[cfg(desktop)]
impl Drop for DesktopInstanceLock {
    fn drop(&mut self) {
        // Release ownership explicitly. A concurrently spawned child can
        // briefly inherit the open file description before its exec closes it.
        let _ = fs2::FileExt::unlock(&self._file);
    }
}

#[cfg(feature = "standalone")]
pub fn run() {
    let context = tauri::generate_context!();
    let identity = NativeProductIdentity::standalone(&context.config().identifier)
        .expect("invalid standalone product context");
    run_standalone(context, identity);
}

#[cfg(feature = "standalone")]
pub fn run_standalone(context: tauri::Context<tauri::Wry>, identity: NativeProductIdentity) {
    // The single Assistant app carries the avatar overlay; Avatar mode decides
    // whether it is shown. The plugin itself shows nothing until activated.
    run_with_native_composition(context, identity, |builder| builder
        .manage(tauri_plugin_assistant_avatar_overlay::GuidanceControlHost {
            stop: |app, event| stop_native_guidance(app, NativeHermesExecution {
                phase: NativeHermesExecutionPhase::Started, run_id: event.run_id, session_id: event.session_id,
                device_id: event.device_id, profile_id: event.profile_id,
            }),
            desktop: native_desktop_control,
            bind_goal: |app, event| bind_native_guidance_goal(app, NativeHermesExecution {
                phase: NativeHermesExecutionPhase::Started, run_id: event.run_id, session_id: event.session_id,
                device_id: event.device_id, profile_id: event.profile_id,
            }),
            goal: native_guidance_goal_control,
        })
        .manage(NativeHermesPresentationHost {
            execution: std::sync::Arc::new(|app, event| {
                let _ = tauri_plugin_assistant_avatar_overlay::record_guidance_execution(app, tauri_plugin_assistant_avatar_overlay::GuidanceExecution {
                    schema_version: 1,
                    phase: if event.phase == NativeHermesExecutionPhase::Started { "started" } else { "ended" }.into(),
                    run_id: event.run_id, session_id: event.session_id, device_id: event.device_id, profile_id: event.profile_id,
                });
            }),
            request: Some(std::sync::Arc::new(|app| std::sync::Arc::new(move |caller: NativePresentationCaller, tool, arguments| {
                let app = app.clone();
                Box::pin(async move {
                    tauri_plugin_assistant_avatar_overlay::request_guidance_from_execution(&app,
                        tauri_plugin_assistant_avatar_overlay::GuidanceExecution {
                            schema_version: 1, phase: "started".into(), run_id: caller.run_id,
                            session_id: caller.session_id, device_id: caller.device_id, profile_id: caller.profile_id,
                        }, &tool, arguments).await
                })
            }))),
        })
        .plugin(tauri_plugin_assistant_avatar_overlay::init_with_host(Some(tauri_plugin_assistant_avatar_overlay::SpeechSettingsHost {
            read: tts_auto_response, toggle: toggle_tts_auto_response,
        }), Some(tauri_plugin_assistant_avatar_overlay::WindowPermission(avatar_mode::may_move_windows)))));
}

fn reveal_default_main_window(app: &tauri::AppHandle<tauri::Wry>) {
    use tauri::Manager;
    // Avatar shells keep the host WebView running while its chat window is
    // opt-in. Activation must respect that shell's initial visibility policy.
    if !app.config().app.windows.iter().any(|window| window.label == "main" && window.visible) {
        return;
    }
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

/// Reuse the single native backend with a build-selected shell and plugin composition.
pub fn run_with_native_composition(
    context: tauri::Context<tauri::Wry>,
    identity: NativeProductIdentity,
    configure_builder: impl FnOnce(tauri::Builder<tauri::Wry>) -> tauri::Builder<tauri::Wry>,
) {
    // Select the same versioned Hermes adapter for both desktop shells before
    // any runtime owner starts. Explicit 0 retains the rollback lane.
    if option_env!("ASSISTANT_HERMES_NATIVE_HARNESS_VERSION") == Some("1") {
        for name in ["ASSISTANT_HERMES_NATIVE_CONVERSATION_VERSION", "ASSISTANT_HERMES_NATIVE_HANDOFF_VERSION", "ASSISTANT_HERMES_NATIVE_GOALS_VERSION"] {
            std::env::set_var(name, "1");
        }
    }
    let context = window_chrome::configure(context);
    identity.validate_identifier(&context.config().identifier).expect("invalid native product context");
    identity.validate_directory_overrides(|variable| std::env::var_os(variable).is_some())
        .expect("invalid derivative directory override");
    native_product_identity::select(identity).expect("native product selection failed");
    use assistant_native_transport_trust::openrtc_device::{
        CredentialBackend, DeferredBackend, DeviceCredentials,
    };
    use std::sync::Arc;
    let openrtc_store = Arc::new(DeferredBackend::default());
    let mut openrtc_config = assistant_openrtc_config();
    let installation = openrtc_installation::select(
        openrtc_config.data_dir.is_none()
            && !openrtc_config.api_key.trim().is_empty()
            && !native_product_identity::current().uses_client_workspace(),
        &context.config().identifier,
    ).expect("OpenRTC installation is unavailable");
    let credential_namespace = installation.credential_namespace;
    if let Some(directory) = installation.directory {
        openrtc_config.data_dir = Some(directory);
    }
    let openrtc_plugin_state =
        openrtc_tauri_plugin::OpenRtcTauriState::new(openrtc_config)
            .with_projected_stream_intake()
            .with_native_device_key_signer(Arc::new(
                openrtc_device_signer::AssistantOpenRtcDeviceSigner(DeviceCredentials::new(
                    openrtc_store.clone(),
                )),
            ));
    let deterministic_e2e = std::env::var("VITE_ASSISTANT_E2E").ok().as_deref() == Some("1");
    let mut builder = tauri::Builder::default();
    // The native harness runs two isolated desktop hosts in one test process
    // group. Production instances share one app identity and Hermes home, so
    // only the harness may bypass the single-writer guard.
    #[cfg(desktop)]
    if !deterministic_e2e {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            reveal_default_main_window(app);
        }));
    }
    builder = builder
        .manage(oauth_callback::OAuthCallbackState::default())
        .manage(developer_api::State::default())
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_process::init())
        // Calls and dictation use this page's microphone. The person started them, and the
        // system's own microphone setting still decides, so the webview need not ask again.
        .on_permission_request(|webview, kind| match kind {
            tauri::webview::PermissionKind::Microphone if webview.label() == "main" => tauri::webview::PermissionResponse::Allow,
            _ => tauri::webview::PermissionResponse::Default,
        });
    if native_product_identity::current().is_baseline() {
        builder = builder.plugin(tauri_plugin_updater::Builder::new().build());
    }
    #[cfg(desktop)]
    let builder = builder.manage(app_maintenance::State::default());
    configure_builder(builder)
        .plugin(openrtc_tauri_plugin::init_with_state(openrtc_plugin_state))
        .setup(move |app| {
            use tauri::Manager;
            window_chrome::install(app)?;
            // A login launch starts quietly: the avatar overlay shows, the chat window waits.
            if launch_at_login::launched_at_login() {
                if let Some(window) = app.get_webview_window("main") { let _ = window.hide(); }
            }
            let headless_host = native_product_identity::current().is_headless_host();
            if std::env::var("VITE_ASSISTANT_E2E").ok().as_deref() != Some("1") {
                if native_product_identity::current().is_baseline() {
                    tauri::async_runtime::spawn(t3_hermes::refresh(app.handle().clone()));
                }
                if !headless_host {
                    tauri::async_runtime::spawn(developer_api::restore(app.handle().clone()));
                    tauri::async_runtime::spawn(inference_client::restore(app.handle().clone()));
                    // `present` waits on the main thread, so never restore from it.
                    let avatar_app = app.handle().clone();
                    tauri::async_runtime::spawn_blocking(move || avatar_mode::restore(&avatar_app));
                }
            }
            let app_data_dir = app.path().app_local_data_dir()?;
            #[cfg(desktop)]
            {
                // The plugin redirects ordinary second launches. This lock
                // also fences a simultaneous launch before either listener
                // has bound. The native harness has separate Hermes homes and
                // therefore claims a separate lock for each test host.
                let instance_dir = if deterministic_e2e {
                    std::env::var_os("ASSISTANT_E2E_HARNESS_DIR")
                        .map(std::path::PathBuf::from)
                        .filter(|path| path.is_absolute())
                        .ok_or_else(|| std::io::Error::other("Native E2E Hermes home is missing"))?
                } else {
                    // Hermes stores its profile in app_data_dir (Roaming on
                    // Windows), which differs from app_local_data_dir there.
                    app.path().app_data_dir()?
                };
                app.manage(DesktopInstanceLock::acquire(&instance_dir)?);
                hermes_backend::cleanup_stale_services(app.handle());
                if let Err(error) = agent_ctl::start(app.handle().clone()) {
                    eprintln!("[avatar] Control endpoint unavailable: {error}");
                }
                if !deterministic_e2e && !headless_host {
                    let llama_app = app.handle().clone();
                    // Only the engine that served last has a request saved.
                    tauri::async_runtime::spawn(async move {
                        strata_engine::resume(&llama_app).await;
                        fast_llama::resume(&llama_app).await;
                    });
                }
            }
            if !headless_host && (!deterministic_e2e || hermes_backend::e2e_real_hermes_root().is_some()) {
                ollama_residency::refresh(app.handle().clone());
            }
            let backend: Arc<dyn CredentialBackend> = if transport_trust::uses_os_store() {
                let service = &native_product_identity::current().openrtc_service;
                let service = match credential_namespace.as_deref() {
                    Some(generation) => format!("{service}.recovery.{generation}"),
                    None => service.clone(),
                };
                Arc::new(openrtc_device_signer::OpenRtcKeyringBackend { service })
            } else {
                Arc::new(openrtc_device_signer::file_backend(
                    transport_trust::openrtc_device_root(&app_data_dir)?,
                    credential_namespace.as_deref(),
                ))
            };
            openrtc_store.configure(backend)
                .map_err(std::io::Error::other)?;
            if cfg!(debug_assertions) {
                if let Err(error) = oauth_callback::start_debug_callback_server(app.handle().clone()) {
                    eprintln!("[assistant-auth] Debug callback server unavailable: {error}");
                }
            }
            if std::env::var("VITE_ASSISTANT_E2E").ok().as_deref() == Some("1") {
                use tauri::Manager;
                let window = app
                    .get_webview_window("main")
                    .ok_or_else(|| std::io::Error::other("native E2E main window is missing"))?;
                let launch_instance_id = std::env::var(
                    "ASSISTANT_NATIVE_APP_E2E_LAUNCH_INSTANCE_ID",
                )
                .unwrap_or_else(|_| "untracked".to_string());
                let ready_event = serde_json::json!({
                    "kind": "native-ready",
                    "launchInstanceId": launch_instance_id,
                });
                eprintln!("[assistant-e2e][desktop] {ready_event}");
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(std::time::Duration::from_secs(2)).await;
                    if let Err(error) = window.eval(
                        r##"window.__TAURI_INTERNALS__?.invoke("assistant_desktop_e2e_event", {
                          event: JSON.stringify({
                            kind: "webview-probe",
                            ts: new Date().toISOString(),
                            readyState: document.readyState,
                            scriptSources: [...document.scripts].map((script) => script.src),
                            hasAppMarkup: Boolean(document.querySelector("#app")?.childElementCount)
                          })
                        })"##,
                    ) {
                        eprintln!(
                            "[assistant-e2e][desktop] {{\"kind\":\"webview-probe-error\",\"message\":{error:?}}}"
                        );
                    }
                });
            }
            if !headless_host {
                file_search::start(app.handle().clone());
            }
            assistant_setup::launch(app.handle().clone());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            assistant_desktop_health,
            hermes_backend::assistant_desktop_background_profiles_apply,
            avatar_activity::assistant_desktop_activity_mark,
            file_search::assistant_desktop_files,
            file_search::assistant_desktop_files_choose,
            file_search::assistant_desktop_files_preview,
            file_search::assistant_desktop_files_open,
            file_devices::assistant_desktop_files_answer,
            file_devices::assistant_desktop_files_read,
            file_devices::assistant_desktop_files_receive,
            file_devices::assistant_desktop_files_write,
            file_devices::assistant_desktop_files_open_received,
            avatar_mind::assistant_desktop_mind_read,
            avatar_mind::assistant_desktop_mind_style,
            avatar_mind::assistant_desktop_mind_file,
            avatar_mind::assistant_desktop_mind_change,
            assistant_desktop_tts_preferences,
            assistant_desktop_tts_setup_status,
            assistant_desktop_tts_choose_reference,
            assistant_desktop_tts_install,
            assistant_desktop_tts_prepare,
            assistant_desktop_tts_play,
            assistant_desktop_tts_stop,
            assistant_desktop_tts_render,
            assistant_desktop_tts_cancel_render,
            assistant_desktop_call_speech_speak,
            assistant_desktop_call_speech_stop,
            oauth_callback::assistant_desktop_oauth_uses_loopback,
            oauth_callback::assistant_desktop_callback_server_status,
            oauth_callback::assistant_desktop_expect_oauth_callback,
            oauth_callback::assistant_desktop_take_oauth_callback,
            oauth_callback::assistant_desktop_cancel_oauth_callback,
            assistant_desktop_e2e_event,
            assistant_desktop_dispatch_trace,
            assistant_desktop_e2e_runtime_config,
            openrtc_get_transport_trust_identity,
            openrtc_sign_transport_trust_challenge,
            assistant_desktop_setup_status,
            assistant_desktop_setup_export,
            assistant_desktop_runtime_installations,
            assistant_desktop_runtime_select,
            assistant_desktop_managed_ollama_update,
            assistant_desktop_managed_opencode_update,
            assistant_desktop_opencode_status,
            assistant_desktop_inference_hosting_status,
            assistant_desktop_inference_hosting_configure,
            inference_client::assistant_desktop_inference_client,
            assistant_desktop_inference_proxy,
            assistant_desktop_background_service,
            assistant_desktop_launch_at_login,
            assistant_desktop_setup_prepare,
            assistant_desktop_ollama_start,
            assistant_desktop_ollama_residency,
            assistant_desktop_vram_budget,
            assistant_desktop_fast_llama,
            assistant_desktop_strata,
            assistant_desktop_ollama_vram_capped_model,
            assistant_desktop_ollama_status,
            assistant_desktop_ollama_install,
            assistant_desktop_ollama_pull,
            assistant_desktop_ollama_delete_model,
            assistant_desktop_hermes_status,
            assistant_desktop_hermes_install,
            assistant_desktop_hermes_auto_update,
            assistant_desktop_hermes_workspace,
            assistant_desktop_hermes_choose_workspace,
            assistant_desktop_hermes_clear_workspace,
            assistant_desktop_hermes_computer_use_capture,
            assistant_desktop_tool_result_image,
            assistant_desktop_open_report,
            assistant_desktop_read_report,
            assistant_open_received_report,
            assistant_desktop_harness_start,
            assistant_desktop_harness_create_session,
            assistant_desktop_harness_prompt,
            assistant_desktop_harness_cancel,
            assistant_desktop_harness_observe_human,
            assistant_desktop_harness_respond_permission,
            assistant_desktop_harness_memory,
            assistant_desktop_hermes_management_request,
            assistant_desktop_hermes_gateway_probe,
            assistant_desktop_hermes_gateway_control,
            assistant_desktop_harness_stop,
            assistant_desktop_speech_status,
            assistant_desktop_speech_install,
            assistant_desktop_speech_cancel_install,
            assistant_desktop_speech_transcribe,
            assistant_desktop_speech_partial_begin,
            assistant_desktop_speech_partial_cancel,
            assistant_desktop_speech_partial_append,
            assistant_desktop_voice_call_speech_status,
            assistant_desktop_voice_call_speech_install,
            assistant_desktop_voice_call_speech_cancel_install,
            assistant_desktop_conversation_workspace,
            device_state::assistant_desktop_device_state,
            device_state::assistant_desktop_device_capabilities,
            device_state::assistant_desktop_host_facts,
            assistant_desktop_history_replica,
            assistant_desktop_conversation_pairing,
            assistant_desktop_app_maintenance,
            assistant_desktop_harness_store,
            assistant_desktop_pairing_identity_load,
            assistant_desktop_pairing_identity_store,
            assistant_desktop_pairing_identity_delete,
            assistant_desktop_device_identity_load,
            assistant_desktop_computer_name,
            assistant_desktop_fabric_status,
            assistant_desktop_fabric_pending_approvals,
            assistant_desktop_self_config_pending_approvals,
            assistant_desktop_self_config_decide_approval,
            assistant_desktop_ctl_ui_reply,
            assistant_desktop_fabric_decide_approval,
            assistant_desktop_avatar_mode,
            assistant_desktop_overlay_settings,
            assistant_desktop_overlay_choose_vrm,
            assistant_desktop_overlay_action,
            assistant_desktop_ollama_load_model,
            assistant_desktop_ollama_models,
            t3_hermes::assistant_desktop_t3_hermes,
            assistant_desktop_developer_api_status,
            assistant_desktop_developer_api_configure,
            assistant_desktop_developer_api_issue_key,
            assistant_desktop_developer_api_revoke_key,
            assistant_desktop_developer_api_stop,
        ])
        .build(context)
        .expect("error while building assistant desktop app")
        .run(|app, event| {
            #[cfg(target_os = "macos")]
            if matches!(&event, tauri::RunEvent::Reopen { .. }) {
                reveal_default_main_window(app);
            }
            if let tauri::RunEvent::WindowEvent { label, event: tauri::WindowEvent::CloseRequested { api, .. }, .. } = &event {
                if label == "main" {
                    api.prevent_close();
                    if let Some(window) = app.get_webview_window(label) { let _ = window.hide(); }
                }
            }
            if matches!(event, tauri::RunEvent::Exit) {
                let _ = local_tts::stop();
                hermes_backend::stop();
            }
        });
}

#[cfg(test)]
mod tests {
    use super::native_e2e_openrtc_data_dir;

    #[test]
    fn native_e2e_requires_an_absolute_isolated_openrtc_directory() {
        assert_eq!(
            native_e2e_openrtc_data_dir(false, Some("/ignored")).unwrap(),
            None
        );
        assert!(native_e2e_openrtc_data_dir(true, None).is_err());
        assert!(native_e2e_openrtc_data_dir(true, Some("relative")).is_err());
        let absolute = std::env::temp_dir().join("desktop");
        assert_eq!(
            native_e2e_openrtc_data_dir(true, absolute.to_str())
                .unwrap()
                .unwrap(),
            absolute,
        );
    }

    #[cfg(desktop)]
    #[test]
    fn only_one_desktop_process_can_claim_a_hermes_home() {
        let directory = tempfile::tempdir().unwrap();
        let first = super::DesktopInstanceLock::acquire(directory.path()).unwrap();
        assert!(super::DesktopInstanceLock::acquire(directory.path()).is_err());
        drop(first);
        assert!(super::DesktopInstanceLock::acquire(directory.path()).is_ok());
    }
}
