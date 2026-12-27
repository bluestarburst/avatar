fn main() {
    // The E2E harness embeds a run-specific Vite bundle. Force Tauri's asset
    // codegen to refresh instead of reusing a non-E2E incremental build.
    println!("cargo:rerun-if-env-changed=ASSISTANT_NATIVE_APP_E2E_BUILD_ID");
    emit_public_openrtc_build_setting("VITE_OPENRTC_API_KEY", "ASSISTANT_OPENRTC_API_KEY");
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            "assistant_mobile_health",
            "assistant_mobile_result_media",
            "assistant_open_received_report",
            "assistant_mobile_files_receive",
            "assistant_mobile_files_write",
            "assistant_mobile_files_open",
            "assistant_mobile_platform",
            "assistant_mobile_voice_stream",
            "assistant_mobile_e2e_event",
            "assistant_mobile_e2e_runtime_config",
            "assistant_mobile_device_debug_event",
            "assistant_mobile_pairing_load",
            "assistant_mobile_pairing_store",
            "assistant_mobile_pairing_delete",
            "assistant_mobile_conversation_workspace",
            "assistant_mobile_tiny_model_wiring",
            "assistant_mobile_history_replica",
            "assistant_mobile_tts_resources",
            "assistant_mobile_speech_status",
            "assistant_mobile_speech_install",
            "assistant_mobile_speech_cancel_install",
            "assistant_mobile_speech_transcribe",
        ]),
    ))
    .expect("failed to run Tauri build script");
}

/// The OpenRTC public key is already in the WebView bundle, so pass only that
/// same publishable value to the native plugin at compile time. Account tokens
/// are supplied at runtime through OpenRTC's auth-context API.
fn emit_public_openrtc_build_setting(source: &str, target: &str) {
    println!("cargo:rerun-if-env-changed={source}");
    let value = std::env::var(source)
        .ok()
        .filter(|value| !value.trim().is_empty())
        .or_else(|| read_dotenv_value(source));
    if let Some(value) = value {
        println!("cargo:rustc-env={target}={value}");
    }
}

fn read_dotenv_value(key: &str) -> Option<String> {
    let manifest = std::path::PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").ok()?);
    let dotenv = manifest.join("../../..").join(".env");
    println!("cargo:rerun-if-changed={}", dotenv.display());
    let contents = std::fs::read_to_string(dotenv).ok()?;
    contents.lines().find_map(|line| {
        let line = line.trim();
        let value = line.strip_prefix(&format!("{key}="))?.trim();
        (!value.is_empty() && !value.starts_with('#')).then(|| value.trim_matches('"').to_string())
    })
}
