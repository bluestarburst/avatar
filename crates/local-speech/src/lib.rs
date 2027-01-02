use std::{
    fs::File,
    path::{Path, PathBuf},
    sync::{atomic::{AtomicBool, Ordering}, Mutex},
};

use bzip2::read::BzDecoder;
use futures_util::StreamExt;
use serde::Serialize;
use sha2::{Digest as _, Sha256};
#[cfg(not(any(target_os = "ios", target_os = "android")))]
use sherpa_onnx::{OfflineMoonshineModelConfig, OfflineRecognizer, OfflineRecognizerConfig};

#[cfg(not(any(target_os = "ios", target_os = "android")))]
pub mod voice_call;
use tauri::{Emitter, Manager};
use tokio::io::AsyncWriteExt;

const MODEL_ID: &str = "sherpa-onnx-moonshine-tiny-en-int8";
const MODEL_URL: &str =
    "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-moonshine-tiny-en-int8.tar.bz2";
const MODEL_SHA256: &str = "d5fe6ec4334fef36255b2a4010412cad4c007e33103fec62fb5d17cad88086f2";
const MODEL_ARCHIVE_BYTES: u64 = 107_600_538;
const MODEL_LICENSE: &str = "MIT";
const MAX_CAPTURE_SECONDS: usize = 120;
const MIN_SPEECH_SECONDS: f32 = 0.18;

static DOWNLOAD_CANCELLED: AtomicBool = AtomicBool::new(false);

struct PartialCapture {
    sample_rate: u32,
    samples: Vec<f32>,
}

static PARTIAL_CAPTURE: Mutex<Option<PartialCapture>> = Mutex::new(None);

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SpeechModelStatus {
    pub model_id: &'static str,
    pub installed: bool,
    pub ready: bool,
    pub archive_bytes: u64,
    pub sha256: &'static str,
    pub license: &'static str,
    pub language: &'static str,
    pub message: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct SpeechModelProgress {
    model_id: &'static str,
    state: &'static str,
    downloaded_bytes: u64,
    total_bytes: u64,
    message: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SpeechTranscript {
    pub text: String,
    pub sample_rate: u32,
    pub sample_count: usize,
}

pub fn status(app: &tauri::AppHandle) -> Result<SpeechModelStatus, String> {
    let directory = model_directory(app)?;
    let ready = required_model_paths(&directory)
        .iter()
        .all(|path| path.is_file());
    Ok(SpeechModelStatus {
        model_id: MODEL_ID,
        installed: directory.is_dir(),
        ready,
        archive_bytes: MODEL_ARCHIVE_BYTES,
        sha256: MODEL_SHA256,
        license: MODEL_LICENSE,
        language: "en",
        message: if ready {
            "Moonshine Tiny INT8 is ready for fully local transcription.".into()
        } else {
            "Download Moonshine Tiny INT8 to enable push-to-talk.".into()
        },
    })
}

pub async fn install(app: tauri::AppHandle) -> Result<SpeechModelStatus, String> {
    if status(&app)?.ready {
        return status(&app);
    }
    DOWNLOAD_CANCELLED.store(false, Ordering::Release);
    let root = speech_models_root(&app)?;
    tokio::fs::create_dir_all(&root)
        .await
        .map_err(|error| format!("create speech model directory: {error}"))?;
    let archive = root.join(format!("{MODEL_ID}.partial"));
    let response = reqwest::Client::new()
        .get(MODEL_URL)
        .send()
        .await
        .map_err(|error| format!("download speech model: {error}"))?
        .error_for_status()
        .map_err(|error| format!("download speech model: {error}"))?;
    let reported_total = response.content_length().unwrap_or(MODEL_ARCHIVE_BYTES);
    if reported_total != MODEL_ARCHIVE_BYTES {
        return Err(format!(
            "speech model size changed: expected {MODEL_ARCHIVE_BYTES}, server reported {reported_total}"
        ));
    }
    let mut output = tokio::fs::File::create(&archive)
        .await
        .map_err(|error| format!("create speech model download: {error}"))?;
    let mut hasher = Sha256::new();
    let mut downloaded = 0_u64;
    let mut stream = response.bytes_stream();
    while let Some(chunk) = stream.next().await {
        if DOWNLOAD_CANCELLED.load(Ordering::Acquire) {
            drop(output);
            let _ = tokio::fs::remove_file(&archive).await;
            emit_progress(
                &app,
                "cancelled",
                downloaded,
                "Speech model download cancelled.",
            );
            return Err("speech model download cancelled".into());
        }
        let chunk = chunk.map_err(|error| format!("download speech model: {error}"))?;
        downloaded = downloaded.saturating_add(chunk.len() as u64);
        if downloaded > MODEL_ARCHIVE_BYTES {
            drop(output);
            let _ = tokio::fs::remove_file(&archive).await;
            return Err("speech model download exceeded its declared size".into());
        }
        hasher.update(&chunk);
        output
            .write_all(&chunk)
            .await
            .map_err(|error| format!("write speech model download: {error}"))?;
        emit_progress(
            &app,
            "downloading",
            downloaded,
            "Downloading local speech model.",
        );
    }
    output
        .flush()
        .await
        .map_err(|error| format!("flush speech model download: {error}"))?;
    drop(output);
    if downloaded != MODEL_ARCHIVE_BYTES {
        let _ = tokio::fs::remove_file(&archive).await;
        return Err(format!(
            "speech model download was incomplete: expected {MODEL_ARCHIVE_BYTES}, got {downloaded}"
        ));
    }
    let digest = format!("{:x}", hasher.finalize());
    if digest != MODEL_SHA256 {
        let _ = tokio::fs::remove_file(&archive).await;
        return Err("speech model checksum did not match the pinned manifest".into());
    }
    emit_progress(
        &app,
        "verifying",
        downloaded,
        "Speech model checksum verified.",
    );
    let extraction_root = root.join(format!("{MODEL_ID}.extracting"));
    let target = model_directory(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        extract_archive(&archive, &extraction_root, &target)
    })
    .await
    .map_err(|error| format!("join speech model extraction: {error}"))??;
    emit_progress(&app, "ready", downloaded, "Local speech model is ready.");
    status(&app)
}

pub fn cancel_install() {
    DOWNLOAD_CANCELLED.store(true, Ordering::Release);
}

/// Start a new incremental push-to-talk capture for live partial text.
pub fn partial_begin() {
    *PARTIAL_CAPTURE.lock().unwrap_or_else(|error| error.into_inner()) =
        Some(PartialCapture { sample_rate: 0, samples: Vec::new() });
}

/// Forget the incremental capture without transcribing it.
pub fn partial_cancel() {
    *PARTIAL_CAPTURE.lock().unwrap_or_else(|error| error.into_inner()) = None;
}

/// Append the next microphone chunk and return text for everything captured so far.
pub fn partial_append(
    app: &tauri::AppHandle,
    sample_rate: u32,
    samples: Vec<f32>,
) -> Result<SpeechTranscript, String> {
    if !(8_000..=96_000).contains(&sample_rate) {
        return Err("microphone sample rate is unsupported".into());
    }
    if samples.iter().any(|sample| !sample.is_finite()) {
        return Err("microphone samples contain invalid values".into());
    }
    if !status(app)?.ready {
        return Err("local speech model is not installed".into());
    }
    let count = {
        let mut guard = PARTIAL_CAPTURE.lock().unwrap_or_else(|error| error.into_inner());
        let capture = guard.get_or_insert_with(|| PartialCapture { sample_rate, samples: Vec::new() });
        if !capture.samples.is_empty() && capture.sample_rate != sample_rate {
            return Err("microphone sample rate changed during partial transcription".into());
        }
        capture.sample_rate = sample_rate;
        if capture.samples.len() + samples.len() > sample_rate as usize * MAX_CAPTURE_SECONDS {
            return Err(format!("push-to-talk capture exceeds {MAX_CAPTURE_SECONDS} seconds"));
        }
        capture.samples.extend_from_slice(&samples);
        capture.samples.len()
    };
    if count < (sample_rate as f32 * MIN_SPEECH_SECONDS) as usize {
        return Ok(SpeechTranscript { text: String::new(), sample_rate, sample_count: count });
    }
    let audio = {
        let guard = PARTIAL_CAPTURE.lock().unwrap_or_else(|error| error.into_inner());
        guard.as_ref().map(|capture| capture.samples.clone()).unwrap_or_default()
    };
    match transcribe_with_native_runtime(app, sample_rate, audio) {
        Ok(result) => Ok(result),
        Err(error) if error == "no speech was detected" => {
            Ok(SpeechTranscript { text: String::new(), sample_rate, sample_count: count })
        }
        Err(error) => Err(error),
    }
}

pub fn transcribe(
    app: &tauri::AppHandle,
    sample_rate: u32,
    samples: Vec<f32>,
) -> Result<SpeechTranscript, String> {
    validate_capture(sample_rate, &samples)?;
    if !status(app)?.ready {
        return Err("local speech model is not installed".into());
    }
    transcribe_with_native_runtime(app, sample_rate, samples)
}

fn validate_capture(sample_rate: u32, samples: &[f32]) -> Result<(), String> {
    if !(8_000..=96_000).contains(&sample_rate) {
        return Err("microphone sample rate is unsupported".into());
    }
    if samples.len() > sample_rate as usize * MAX_CAPTURE_SECONDS {
        return Err(format!(
            "push-to-talk capture exceeds {MAX_CAPTURE_SECONDS} seconds"
        ));
    }
    if samples.len() < (sample_rate as f32 * MIN_SPEECH_SECONDS) as usize {
        return Err("no speech was detected".into());
    }
    if samples.iter().any(|sample| !sample.is_finite()) {
        return Err("microphone samples contain invalid values".into());
    }
    Ok(())
}

pub fn mobile_model_directory(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let directory = model_directory(app)?;
    if !required_model_paths(&directory)
        .iter()
        .all(|path| path.is_file())
    {
        return Err("local speech model is not installed".into());
    }
    Ok(directory)
}

#[cfg(not(any(target_os = "ios", target_os = "android")))]
fn transcribe_with_native_runtime(
    app: &tauri::AppHandle,
    sample_rate: u32,
    samples: Vec<f32>,
) -> Result<SpeechTranscript, String> {
    let mut config = OfflineRecognizerConfig::default();
    let directory = model_directory(app)?;
    config.model_config.moonshine = OfflineMoonshineModelConfig {
        preprocessor: Some(path_string(&directory.join("preprocess.onnx"))?),
        encoder: Some(path_string(&directory.join("encode.int8.onnx"))?),
        uncached_decoder: Some(path_string(&directory.join("uncached_decode.int8.onnx"))?),
        cached_decoder: Some(path_string(&directory.join("cached_decode.int8.onnx"))?),
        merged_decoder: None,
    };
    config.model_config.tokens = Some(path_string(&directory.join("tokens.txt"))?);
    config.model_config.num_threads = 2;
    let recognizer = OfflineRecognizer::create(&config)
        .ok_or_else(|| "failed to initialize the local Moonshine recognizer".to_string())?;
    let stream = recognizer.create_stream();
    stream.accept_waveform(sample_rate as i32, &samples);
    recognizer.decode(&stream);
    let text = stream
        .get_result()
        .map(|result| result.text.trim().to_string())
        .unwrap_or_default();
    if text.is_empty() {
        return Err("no speech was detected".into());
    }
    Ok(SpeechTranscript {
        text,
        sample_rate,
        sample_count: samples.len(),
    })
}

#[cfg(any(target_os = "ios", target_os = "android"))]
fn transcribe_with_native_runtime(
    _app: &tauri::AppHandle,
    _sample_rate: u32,
    _samples: Vec<f32>,
) -> Result<SpeechTranscript, String> {
    Err("mobile transcription must use the native local-audio bridge".into())
}

fn extract_archive(archive: &Path, extraction_root: &Path, target: &Path) -> Result<(), String> {
    if extraction_root.exists() {
        std::fs::remove_dir_all(extraction_root)
            .map_err(|error| format!("clear partial speech model extraction: {error}"))?;
    }
    std::fs::create_dir_all(extraction_root)
        .map_err(|error| format!("create speech model extraction directory: {error}"))?;
    let decoder = BzDecoder::new(
        File::open(archive).map_err(|error| format!("open speech model archive: {error}"))?,
    );
    let mut archive_reader = tar::Archive::new(decoder);
    for entry in archive_reader
        .entries()
        .map_err(|error| format!("read speech model archive: {error}"))?
    {
        let mut entry = entry.map_err(|error| format!("read speech model entry: {error}"))?;
        entry
            .unpack_in(extraction_root)
            .map_err(|error| format!("extract speech model entry: {error}"))?;
    }
    let extracted = extraction_root.join(MODEL_ID);
    if !required_model_paths(&extracted)
        .iter()
        .all(|path| path.is_file())
    {
        return Err("speech model archive did not contain the required Moonshine files".into());
    }
    if target.exists() {
        return Err("speech model target already exists but is incomplete".into());
    }
    std::fs::rename(&extracted, target)
        .map_err(|error| format!("activate speech model: {error}"))?;
    std::fs::remove_dir(extraction_root)
        .map_err(|error| format!("remove empty speech model extraction directory: {error}"))?;
    std::fs::remove_file(archive)
        .map_err(|error| format!("remove verified speech model archive: {error}"))?;
    Ok(())
}

fn speech_models_root(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|directory| directory.join("speech-models"))
        .map_err(|error| format!("resolve Assistant app data directory: {error}"))
}

fn model_directory(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(speech_models_root(app)?.join(MODEL_ID))
}

fn required_model_paths(directory: &Path) -> [PathBuf; 6] {
    [
        directory.join("LICENSE"),
        directory.join("preprocess.onnx"),
        directory.join("encode.int8.onnx"),
        directory.join("uncached_decode.int8.onnx"),
        directory.join("cached_decode.int8.onnx"),
        directory.join("tokens.txt"),
    ]
}

#[cfg(not(any(target_os = "ios", target_os = "android")))]
fn path_string(path: &Path) -> Result<String, String> {
    path.to_str()
        .map(ToOwned::to_owned)
        .ok_or_else(|| "speech model path is not valid UTF-8".into())
}

fn emit_progress(app: &tauri::AppHandle, state: &'static str, downloaded: u64, message: &str) {
    let _ = app.emit(
        "assistant://speech-model-progress",
        SpeechModelProgress {
            model_id: MODEL_ID,
            state,
            downloaded_bytes: downloaded,
            total_bytes: MODEL_ARCHIVE_BYTES,
            message: message.into(),
        },
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn manifest_is_pinned_and_capture_is_bounded() {
        assert_eq!(MODEL_SHA256.len(), 64);
        assert_eq!(MODEL_ARCHIVE_BYTES, 107_600_538);
        assert_eq!(MODEL_LICENSE, "MIT");
        assert_eq!(MAX_CAPTURE_SECONDS, 120);
    }

    #[test]
    fn accepts_supported_finite_capture_at_duration_boundaries() {
        for sample_rate in [8_000, 16_000, 48_000, 96_000] {
            let minimum = (sample_rate as f32 * MIN_SPEECH_SECONDS) as usize;
            assert_eq!(validate_capture(sample_rate, &vec![0.1; minimum]), Ok(()));
        }
        assert_eq!(
            validate_capture(8_000, &vec![0.1; 8_000_usize * MAX_CAPTURE_SECONDS],),
            Ok(())
        );
    }

    #[test]
    fn rejects_unsupported_sample_rates() {
        assert_eq!(
            validate_capture(7_999, &vec![0.1; 8_000]).unwrap_err(),
            "microphone sample rate is unsupported"
        );
        assert_eq!(
            validate_capture(96_001, &vec![0.1; 96_001]).unwrap_err(),
            "microphone sample rate is unsupported"
        );
    }

    #[test]
    fn rejects_short_oversized_and_non_finite_capture() {
        let sample_rate = 8_000;
        let minimum = (sample_rate as f32 * MIN_SPEECH_SECONDS) as usize;
        assert_eq!(
            validate_capture(sample_rate, &vec![0.1; minimum - 1]).unwrap_err(),
            "no speech was detected"
        );
        assert_eq!(
            validate_capture(
                sample_rate,
                &vec![0.1; sample_rate as usize * MAX_CAPTURE_SECONDS + 1],
            )
            .unwrap_err(),
            "push-to-talk capture exceeds 120 seconds"
        );
        let mut samples = vec![0.1; minimum];
        samples[minimum / 2] = f32::NAN;
        assert_eq!(
            validate_capture(sample_rate, &samples).unwrap_err(),
            "microphone samples contain invalid values"
        );
    }
}
