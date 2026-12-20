use tauri::{command, AppHandle, Runtime};

use crate::{CaptureRequest, CaptureResult, CaptureState, LocalAudioExt, Result};

#[command]
pub(crate) async fn call_control<R: Runtime>(app: AppHandle<R>, request: crate::CallControlRequest) -> Result<serde_json::Value> {
    app.local_audio().call_control(request)
}

/// Puts the iOS audio session in speech playback mode before Web Audio starts.
#[command]
pub(crate) async fn prepare_playback<R: Runtime>(app: AppHandle<R>) -> Result<serde_json::Value> {
    app.local_audio().prepare_playback()
}

#[command]
pub(crate) async fn start_capture<R: Runtime>(
    app: AppHandle<R>,
    request: CaptureRequest,
) -> Result<CaptureState> {
    app.local_audio().start_capture(request)
}

#[command]
pub(crate) async fn stop_capture<R: Runtime>(app: AppHandle<R>) -> Result<CaptureResult> {
    app.local_audio().stop_capture()
}

#[command]
pub(crate) async fn cancel_capture<R: Runtime>(app: AppHandle<R>) -> Result<CaptureState> {
    app.local_audio().cancel_capture()
}
