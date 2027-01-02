#[cfg(all(
    target_os = "ios",
    any(debug_assertions, feature = "physical-device-debug")
))]
mod device_debug;
mod openrtc_device_signer;
mod native_call;
mod transport_trust;
mod result_media;
mod files;

#[tauri::command]
async fn assistant_open_received_report(app: tauri::AppHandle, report: assistant_result_media_store::reports::MarkdownReport, bytes: Vec<u8>) -> Result<(), String> {
    use tauri::Manager;
    use tauri_plugin_opener::OpenerExt;
    let directory = app.path().app_local_data_dir().map_err(|_| "Report storage is unavailable.")?.join("tool-result-reports");
    let path = tauri::async_runtime::spawn_blocking(move || {
        assistant_result_media_store::reports::import_verified_bytes(&directory, &report, &bytes)?;
        assistant_result_media_store::reports::verified_open_path(&directory, &report)
    }).await.map_err(|_| "Report verification failed.")??;
    app.opener().open_path(path.to_string_lossy(), None::<&str>).map_err(|_| "Could not open the report. Choose an app that opens Markdown files.".to_string())
}

#[tauri::command]
fn assistant_mobile_health() -> &'static str {
    "ok"
}

#[tauri::command]
fn assistant_mobile_platform() -> &'static str {
    if cfg!(target_os = "ios") {
        "ios"
    } else if cfg!(target_os = "android") {
        "android"
    } else {
        "desktop"
    }
}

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

/// `keyring` intentionally requires applications to select their credential
/// backend. iOS has no default backend, so wire its signed, app-scoped
/// Protected Data store before the WebView can request its device signing identity.
#[cfg(target_os = "ios")]
fn configure_ios_credential_store() -> Result<(), String> {
    use apple_native_keyring_store::protected::Store;

    let store =
        Store::new().map_err(|error| format!("initialize iOS credential store: {error}"))?;
    keyring_core::set_default_store(store);
    Ok(())
}

#[tauri::command]
fn assistant_mobile_e2e_event(event: String) {
    eprintln!("[assistant-e2e][mobile] {event}");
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
        eprintln!("[assistant-e2e][mobile] {event}");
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
struct MobileE2eRuntimeConfig {
    device_id: String,
    display_name: String,
    role: String,
    phase: String,
    run_conversation_probe: bool,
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

fn native_e2e_run_conversation_probe(scenario: &str) -> Result<bool, String> {
    match scenario {
        "connection" | "harness-fleet" => Ok(false),
        "conversation" | "restart" | "two-client-sync" | "two-client-recovery" => Ok(true),
        _ => Err("native mobile E2E scenario is unsupported".into()),
    }
}

#[tauri::command]
fn assistant_mobile_e2e_runtime_config() -> Result<Option<MobileE2eRuntimeConfig>, String> {
    if std::env::var("VITE_ASSISTANT_E2E").ok().as_deref() != Some("1") {
        return Ok(None);
    }
    let required = |name: &str| {
        std::env::var(name)
            .ok()
            .filter(|value| !value.trim().is_empty())
            .ok_or_else(|| format!("{name} is required for native mobile E2E"))
    };
    let role = required("ASSISTANT_NATIVE_APP_E2E_CLIENT_ROLE")?;
    if !matches!(role.as_str(), "primary" | "secondary") {
        return Err("native mobile E2E role must be primary or secondary".into());
    }
    let phase =
        std::env::var("ASSISTANT_NATIVE_APP_E2E_CLIENT_PHASE").unwrap_or_else(|_| "initial".into());
    if !matches!(phase.as_str(), "initial" | "catchup") {
        return Err("native mobile E2E phase must be initial or catchup".into());
    }
    let scenario =
        std::env::var("ASSISTANT_NATIVE_APP_E2E_SCENARIO").unwrap_or_else(|_| "restart".into());
    let run_conversation_probe = native_e2e_run_conversation_probe(&scenario)?;
    Ok(Some(MobileE2eRuntimeConfig {
        device_id: required("ASSISTANT_NATIVE_APP_E2E_CLIENT_DEVICE_ID")?,
        display_name: required("ASSISTANT_NATIVE_APP_E2E_CLIENT_DISPLAY_NAME")?,
        role,
        phase,
        run_conversation_probe,
        open_rtc_auth: E2eOpenRtcAuth {
            user_id: required("ASSISTANT_NATIVE_APP_E2E_OPENRTC_USER_ID")?,
            assertion: required("ASSISTANT_NATIVE_APP_E2E_OPENRTC_ASSERTION")?,
            provider_id: std::env::var("ASSISTANT_NATIVE_APP_E2E_OPENRTC_PROVIDER_ID").ok(),
            expires_at_ms: required("ASSISTANT_NATIVE_APP_E2E_OPENRTC_EXPIRES_AT_MS")?
                .parse()
                .map_err(|_| "native mobile E2E OpenRTC expiry must be an integer")?,
        },
    }))
}

#[tauri::command]
fn assistant_mobile_device_debug_event(event: String) -> Result<(), String> {
    #[cfg(all(
        target_os = "ios",
        any(debug_assertions, feature = "physical-device-debug")
    ))]
    {
        return device_debug::record_frontend_event(&event);
    }
    #[cfg(not(all(
        target_os = "ios",
        any(debug_assertions, feature = "physical-device-debug")
    )))]
    {
        let _ = event;
        Err("device debug bridge is disabled outside instrumented iOS builds".to_string())
    }
}

#[tauri::command]
fn assistant_mobile_pairing_load(
    app: tauri::AppHandle,
    slot: String,
) -> Result<Option<serde_json::Value>, String> {
    use tauri::Manager;
    let app_data_dir = app
        .path()
        .app_local_data_dir()
        .map_err(|error| error.to_string())?;
    pairing_store::webview_slot(&slot)?;
    pairing_store::load(&app_data_dir, &slot)
}

#[tauri::command]
fn assistant_mobile_pairing_store(
    app: tauri::AppHandle,
    slot: String,
    value: serde_json::Value,
) -> Result<(), String> {
    use tauri::Manager;
    let app_data_dir = app
        .path()
        .app_local_data_dir()
        .map_err(|error| error.to_string())?;
    pairing_store::webview_slot(&slot)?;
    pairing_store::store(&app_data_dir, &slot, &value)
}

#[tauri::command]
fn assistant_mobile_pairing_delete(app: tauri::AppHandle, slot: String) -> Result<(), String> {
    use tauri::Manager;
    let app_data_dir = app
        .path()
        .app_local_data_dir()
        .map_err(|error| error.to_string())?;
    pairing_store::webview_slot(&slot)?;
    pairing_store::delete(&app_data_dir, &slot)
}

#[tauri::command]
async fn assistant_mobile_conversation_workspace(
    app: tauri::AppHandle,
    request: assistant_conversation_store::WorkspaceRepositoryRequest,
) -> Result<assistant_conversation_store::WorkspaceRepositoryResponse, String> {
    tauri::async_runtime::spawn_blocking(move || {
        assistant_conversation_store::execute_workspace_client(&app, request)
    })
    .await
    .map_err(|error| error.to_string())?
}

/// Replicated history. The device identity, the computers that
/// accepted it and the keychain marks are read here from the native credential
/// store; a replication request never carries keys, anchors or roster entries.
#[tauri::command]
async fn assistant_mobile_history_replica(
    app: tauri::AppHandle,
    request: assistant_conversation_store::replica_store::ReplicaRequest,
) -> Result<serde_json::Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        use tauri::Manager;
        let app_data_dir = app.path().app_local_data_dir().map_err(|error| error.to_string())?;
        assistant_conversation_store::execute_replica(&app, request, true, |_| {
            use assistant_conversation_store::replica_store::{
                signing_identity, ClientEnrollment, CredentialSlotMarks, RosterSeed,
            };
            let identity = pairing_store::load(&app_data_dir, "identity")?;
            let (device_id, signing_key, public_key) = match &identity {
                Some(identity) => {
                    let (device, key, public) = signing_identity(identity, None).map_err(|error| error.to_string())?;
                    (Some(device), Some(key), Some(public))
                }
                None => (None, None, None),
            };
            let client_enrollment = match (pairing_store::load(&app_data_dir, "host")?, device_id, public_key) {
                (Some(host), Some(device_id), Some(public_key)) => {
                    let host_device_id = host["hostDeviceId"].as_str().unwrap_or_default().to_owned();
                    if host_device_id.is_empty() || !host["hostSigningPublicKey"].is_object() {
                        return Err("The stored host enrollment is incomplete.".into());
                    }
                    let mut computers = vec![RosterSeed {
                        device_id: host_device_id,
                        signing_public_key: host["hostSigningPublicKey"].clone(),
                        display_name: "Desktop".into(),
                    }];
                    let others = pairing_store::load(&app_data_dir, "computers")?;
                    for computer in others.as_ref().and_then(|value| value["computers"].as_array()).into_iter().flatten() {
                        let device = computer["hostDeviceId"].as_str().unwrap_or_default();
                        if !device.is_empty() && computer["hostSigningPublicKey"].is_object() {
                            computers.push(RosterSeed {
                                device_id: device.to_owned(),
                                signing_public_key: computer["hostSigningPublicKey"].clone(),
                                display_name: "Desktop".into(),
                            });
                        }
                    }
                    Some(ClientEnrollment {
                        local: RosterSeed { device_id, signing_public_key: public_key, display_name: "iPhone".into() },
                        computers,
                    })
                }
                _ => None,
            };
            let (load_dir, store_dir) = (app_data_dir.clone(), app_data_dir.clone());
            Ok(assistant_conversation_store::ReplicaCredentials {
                signing_key,
                marks: Box::new(CredentialSlotMarks {
                    load: Box::new(move || pairing_store::load(&load_dir, "history-marks")),
                    store: Box::new(move |marks| pairing_store::store(&store_dir, "history-marks", marks)),
                }),
                client_enrollment,
            })
        })
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
async fn assistant_mobile_harness_store(
    app: tauri::AppHandle,
    request: assistant_harness_fleet_store::HarnessStoreRequest,
) -> Result<assistant_harness_fleet_store::HarnessStoreResponse, String> {
    tauri::async_runtime::spawn_blocking(move || {
        assistant_harness_fleet_store::execute(&app, request)
    })
    .await
    .map_err(|error| error.to_string())?
}

/// True only in a debug simulator build launched with the
/// `assistant-tiny-model-wiring` argument. Release builds compile it to false.
#[tauri::command]
fn assistant_mobile_tiny_model_wiring() -> bool {
    tauri_plugin_local_llm::wiring_requested()
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct ClientTtsResources { physical_bytes: Option<u64>, available_bytes: Option<u64> }

#[tauri::command]
fn assistant_mobile_tts_resources() -> ClientTtsResources {
    #[cfg(target_os = "ios")]
    {
        unsafe extern "C" {
            fn sysctlbyname(name: *const std::ffi::c_char, old: *mut std::ffi::c_void,
                len: *mut usize, new: *mut std::ffi::c_void, newlen: usize) -> std::ffi::c_int;
            fn os_proc_available_memory() -> u64;
        }
        let mut physical = 0_u64;
        let mut length = std::mem::size_of::<u64>();
        let status = unsafe { sysctlbyname(c"hw.memsize".as_ptr(), (&mut physical as *mut u64).cast(),
            &mut length, std::ptr::null_mut(), 0) };
        let available = unsafe { os_proc_available_memory() };
        ClientTtsResources { physical_bytes: (status == 0).then_some(physical), available_bytes: (available > 0).then_some(available) }
    }
    #[cfg(not(target_os = "ios"))]
    ClientTtsResources { physical_bytes: None, available_bytes: None }
}

#[tauri::command]
fn assistant_mobile_speech_status(
    app: tauri::AppHandle,
) -> Result<assistant_local_speech::SpeechModelStatus, String> {
    assistant_local_speech::status(&app)
}

#[tauri::command]
async fn assistant_mobile_speech_install(
    app: tauri::AppHandle,
) -> Result<assistant_local_speech::SpeechModelStatus, String> {
    assistant_local_speech::install(app).await
}

#[tauri::command]
fn assistant_mobile_speech_cancel_install() {
    assistant_local_speech::cancel_install();
}

#[tauri::command]
async fn assistant_mobile_speech_transcribe(
    app: tauri::AppHandle,
) -> Result<assistant_local_speech::SpeechTranscript, String> {
    use tauri_plugin_local_audio::LocalAudioExt as _;

    let model_directory = assistant_local_speech::mobile_model_directory(&app)?;
    let result = app
        .local_audio()
        .stop_and_transcribe(tauri_plugin_local_audio::TranscriptionRequest {
            model_directory: model_directory
                .to_str()
                .ok_or_else(|| "speech model path is not valid UTF-8".to_string())?
                .to_string(),
        })
        .map_err(|error| error.to_string())?;
    Ok(assistant_local_speech::SpeechTranscript {
        text: result.text,
        sample_rate: result.sample_rate,
        sample_count: result.sample_count,
    })
}

#[tauri::command]
async fn assistant_mobile_speech_partial(
    app: tauri::AppHandle,
) -> Result<assistant_local_speech::SpeechTranscript, String> {
    use tauri_plugin_local_audio::LocalAudioExt as _;

    let model_directory = assistant_local_speech::mobile_model_directory(&app)?;
    let result = app
        .local_audio()
        .partial_and_transcribe(tauri_plugin_local_audio::TranscriptionRequest {
            model_directory: model_directory
                .to_str()
                .ok_or_else(|| "speech model path is not valid UTF-8".to_string())?
                .to_string(),
        })
        .map_err(|error| error.to_string())?;
    Ok(assistant_local_speech::SpeechTranscript {
        text: result.text,
        sample_rate: result.sample_rate,
        sample_count: result.sample_count,
    })
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    use assistant_native_transport_trust::openrtc_device::{
        CredentialBackend, DeferredBackend, DeviceCredentials, FileBackend,
    };
    use std::sync::Arc;
    let openrtc_store = Arc::new(DeferredBackend::default());
    let openrtc_plugin_state =
        openrtc_tauri_plugin::OpenRtcTauriState::new(assistant_openrtc_config())
            .with_projected_stream_intake()
            .with_native_device_key_signer(Arc::new(
                openrtc_device_signer::AssistantOpenRtcDeviceSigner(DeviceCredentials::new(
                    openrtc_store.clone(),
                )),
            ));
    tauri::Builder::default()
        .manage(result_media::MediaState::default())
        .setup(move |app| {
            use tauri::Manager;
            let app_data_dir = app.path().app_local_data_dir()?;
            let backend: Arc<dyn CredentialBackend> = if transport_trust::uses_os_store() {
                Arc::new(openrtc_device_signer::OpenRtcKeyringBackend)
            } else {
                Arc::new(FileBackend::new(transport_trust::openrtc_device_root(
                    &app_data_dir,
                )?))
            };
            openrtc_store
                .configure(backend)
                .map_err(std::io::Error::other)?;
            #[cfg(target_os = "ios")]
            configure_ios_credential_store()?;
            #[cfg(all(
                target_os = "ios",
                any(debug_assertions, feature = "physical-device-debug")
            ))]
            device_debug::start()?;
            if std::env::var("VITE_ASSISTANT_E2E").ok().as_deref() == Some("1") {
                let launch_instance_id =
                    std::env::var("ASSISTANT_NATIVE_APP_E2E_LAUNCH_INSTANCE_ID")
                        .unwrap_or_else(|_| "untracked".to_string());
                let ready_event = serde_json::json!({
                    "kind": "native-ready",
                    "launchInstanceId": launch_instance_id,
                });
                eprintln!("[assistant-e2e][mobile] {ready_event}");
            }
            Ok(())
        })
        .plugin(tauri_plugin_local_audio::init())
        .plugin(tauri_plugin_local_llm::init())
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_in_app_browser::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(openrtc_tauri_plugin::init_with_state(openrtc_plugin_state))
        .invoke_handler(tauri::generate_handler![
            result_media::assistant_mobile_result_media,
            assistant_open_received_report,
            files::assistant_mobile_files_receive,
            files::assistant_mobile_files_write,
            files::assistant_mobile_files_open,
            assistant_mobile_health,
            assistant_mobile_platform,
            native_call::assistant_mobile_voice_stream,
            assistant_mobile_e2e_event,
            assistant_mobile_e2e_runtime_config,
            openrtc_get_transport_trust_identity,
            openrtc_sign_transport_trust_challenge,
            assistant_mobile_device_debug_event,
            assistant_mobile_pairing_load,
            assistant_mobile_pairing_store,
            assistant_mobile_pairing_delete,
            assistant_mobile_conversation_workspace,
            assistant_mobile_history_replica,
            assistant_mobile_harness_store,
            assistant_mobile_tiny_model_wiring,
            assistant_mobile_tts_resources,
            assistant_mobile_speech_status,
            assistant_mobile_speech_install,
            assistant_mobile_speech_cancel_install,
            assistant_mobile_speech_transcribe,
            assistant_mobile_speech_partial
        ])
        .run(tauri::generate_context!())
        .expect("error while running assistant mobile app");
}

#[cfg(test)]
mod tests {
    use super::{native_e2e_openrtc_data_dir, native_e2e_run_conversation_probe};

    #[test]
    fn native_e2e_requires_an_absolute_isolated_openrtc_directory() {
        assert_eq!(
            native_e2e_openrtc_data_dir(false, Some("/ignored")).unwrap(),
            None
        );
        assert!(native_e2e_openrtc_data_dir(true, None).is_err());
        assert!(native_e2e_openrtc_data_dir(true, Some("relative")).is_err());
        assert_eq!(
            native_e2e_openrtc_data_dir(true, Some("/tmp/mobile-a"))
                .unwrap()
                .unwrap(),
            std::path::PathBuf::from("/tmp/mobile-a"),
        );
    }

    #[test]
    fn native_e2e_connection_scenario_does_not_start_a_conversation_probe() {
        assert!(!native_e2e_run_conversation_probe("connection").unwrap());
        assert!(!native_e2e_run_conversation_probe("harness-fleet").unwrap());
        for scenario in [
            "conversation",
            "restart",
            "two-client-sync",
            "two-client-recovery",
        ] {
            assert!(
                native_e2e_run_conversation_probe(scenario).unwrap(),
                "{scenario} must retain the conversation probe",
            );
        }
        assert!(native_e2e_run_conversation_probe("unknown").is_err());
    }
}
mod pairing_store;
