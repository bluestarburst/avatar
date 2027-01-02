use serde::de::DeserializeOwned;
use tauri::{
    plugin::{PluginApi, PluginHandle},
    AppHandle, Runtime,
};

use crate::{
    CaptureRequest, CaptureResult, CaptureState, Result, TranscriptionRequest, TranscriptionResult,
};

#[cfg(target_os = "ios")]
tauri::ios_plugin_binding!(init_plugin_local_audio);

pub struct LocalAudio<R: Runtime>(PluginHandle<R>);

pub fn init<R: Runtime, C: DeserializeOwned>(
    _app: &AppHandle<R>,
    api: PluginApi<R, C>,
) -> Result<LocalAudio<R>> {
    #[cfg(target_os = "android")]
    let handle =
        api.register_android_plugin("dev.openrtc.avatar.localaudio", "LocalAudioPlugin")?;
    #[cfg(target_os = "ios")]
    let handle = api.register_ios_plugin(init_plugin_local_audio)?;
    Ok(LocalAudio(handle))
}

impl<R: Runtime> LocalAudio<R> {
    // Private native commands. These never cross the WebView event bridge.
    pub async fn voice_exchange(&self, command: &str, payload: serde_json::Value) -> Result<serde_json::Value> {
        #[cfg(target_os = "ios")]
        { self.0.run_mobile_plugin_async(command, payload).await.map_err(Into::into) }
        #[cfg(not(target_os = "ios"))]
        { let _ = (command, payload); Err(crate::Error::UnsupportedDesktop) }
    }

    pub fn call_control(&self, request: crate::CallControlRequest) -> Result<serde_json::Value> {
        #[cfg(target_os = "ios")]
        { self.0.run_mobile_plugin("callControl", request).map_err(Into::into) }
        #[cfg(not(target_os = "ios"))]
        { let _ = request; Err(crate::Error::UnsupportedDesktop) }
    }
    pub fn prepare_playback(&self) -> Result<serde_json::Value> {
        #[cfg(target_os = "ios")]
        { self.0.run_mobile_plugin("preparePlayback", ()).map_err(Into::into) }
        // Android WebView playback is not muted by a session category.
        #[cfg(not(target_os = "ios"))]
        { Ok(serde_json::json!({ "configured": false })) }
    }
    pub fn start_capture(&self, request: CaptureRequest) -> Result<CaptureState> {
        self.0
            .run_mobile_plugin("startCapture", request)
            .map_err(Into::into)
    }

    pub fn stop_capture(&self) -> Result<CaptureResult> {
        self.0
            .run_mobile_plugin("stopCapture", ())
            .map_err(Into::into)
    }

    pub fn cancel_capture(&self) -> Result<CaptureState> {
        self.0
            .run_mobile_plugin("cancelCapture", ())
            .map_err(Into::into)
    }

    pub fn stop_and_transcribe(
        &self,
        request: TranscriptionRequest,
    ) -> Result<TranscriptionResult> {
        self.0
            .run_mobile_plugin("stopAndTranscribe", request)
            .map_err(Into::into)
    }

    pub fn partial_and_transcribe(
        &self,
        request: TranscriptionRequest,
    ) -> Result<TranscriptionResult> {
        self.0
            .run_mobile_plugin("partialAndTranscribe", request)
            .map_err(Into::into)
    }
}
