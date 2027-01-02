use serde::de::DeserializeOwned;
use tauri::{plugin::PluginApi, AppHandle, Runtime};

use crate::{
    CaptureRequest, CaptureResult, CaptureState, Error, Result, TranscriptionRequest,
    TranscriptionResult,
};

pub struct LocalAudio<R: Runtime>(#[allow(dead_code)] AppHandle<R>);

pub fn init<R: Runtime, C: DeserializeOwned>(
    app: &AppHandle<R>,
    _api: PluginApi<R, C>,
) -> Result<LocalAudio<R>> {
    Ok(LocalAudio(app.clone()))
}

impl<R: Runtime> LocalAudio<R> {
    pub async fn voice_exchange(&self, _: &str, _: serde_json::Value) -> Result<serde_json::Value> {
        Err(crate::Error::UnsupportedDesktop)
    }

    pub fn call_control(&self, _request: crate::CallControlRequest) -> Result<serde_json::Value> {
        Err(Error::UnsupportedDesktop)
    }
    pub fn prepare_playback(&self) -> Result<serde_json::Value> {
        Ok(serde_json::json!({ "configured": false }))
    }
    pub fn start_capture(&self, _request: CaptureRequest) -> Result<CaptureState> {
        Err(Error::UnsupportedDesktop)
    }

    pub fn stop_capture(&self) -> Result<CaptureResult> {
        Err(Error::UnsupportedDesktop)
    }

    pub fn cancel_capture(&self) -> Result<CaptureState> {
        Err(Error::UnsupportedDesktop)
    }

    pub fn stop_and_transcribe(
        &self,
        _request: TranscriptionRequest,
    ) -> Result<TranscriptionResult> {
        Err(Error::UnsupportedDesktop)
    }

    pub fn partial_and_transcribe(
        &self,
        _request: TranscriptionRequest,
    ) -> Result<TranscriptionResult> {
        Err(Error::UnsupportedDesktop)
    }
}
