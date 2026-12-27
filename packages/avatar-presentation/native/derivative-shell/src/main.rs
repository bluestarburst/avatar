fn main() {
    let identity = assistant_desktop::NativeProductIdentity::namespaced(
        "app.openrtc.assistant.avatar",
        7347,
        7348,
    )
    .expect("validated separate derivative native identity");
    assistant_desktop::run_with_native_composition(
        tauri::generate_context!(),
        identity,
        |builder| builder.plugin(tauri_plugin_assistant_avatar_overlay::init_with_host(Some(tauri_plugin_assistant_avatar_overlay::SpeechSettingsHost {
            read: assistant_desktop::tts_auto_response, toggle: assistant_desktop::toggle_tts_auto_response,
        }), None)),
    );
}
