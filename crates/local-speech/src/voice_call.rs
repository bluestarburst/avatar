//! Parakeet Unified INT8 (English) + Silero VAD for Hermes continuous voice (not composer PTT).
use std::{
    fs::File,
    path::{Path, PathBuf},
    sync::atomic::{AtomicBool, Ordering},
};

use bzip2::read::BzDecoder;
use futures_util::StreamExt;
use serde::Serialize;
use sha2::{Digest as _, Sha256};
use sherpa_onnx::{
    OfflineRecognizer, OfflineRecognizerConfig, OfflineTransducerModelConfig, VadModelConfig,
    VoiceActivityDetector,
};
use tauri::{Emitter, Manager};
use tokio::io::AsyncWriteExt;

pub const PARAKEET_MODEL_ID: &str = "sherpa-onnx-nemo-parakeet-unified-en-0.6b-int8-non-streaming";
const PARAKEET_URL: &str = "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-nemo-parakeet-unified-en-0.6b-int8-non-streaming.tar.bz2";
// k2-fsa re-uploads these assets; the pin is the one published on 2026-12-25.
const PARAKEET_SHA256: &str = "b27b56caa981ab573c6768ba1fb54a00775b34634ac69d8950059f0b3f790eeb";
const PARAKEET_ARCHIVE_BYTES: u64 = 501_143_838;

pub const SILERO_VAD_ID: &str = "silero-vad";
const SILERO_URL: &str =
    "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad.onnx";
const SILERO_SHA256: &str = "9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6";
const SILERO_BYTES: u64 = 643_854;

static DOWNLOAD_CANCELLED: AtomicBool = AtomicBool::new(false);

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceCallSpeechStatus {
    pub parakeet_model_id: &'static str,
    pub silero_model_id: &'static str,
    pub installed: bool,
    pub ready: bool,
    pub parakeet_archive_bytes: u64,
    pub parakeet_sha256: &'static str,
    pub message: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct VoiceCallSpeechProgress {
    state: &'static str,
    downloaded_bytes: u64,
    total_bytes: u64,
    message: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceCallTranscript {
    pub text: String,
    pub sample_rate: u32,
    pub sample_count: usize,
}

pub fn models_root_from_app_data(app_data: &Path) -> PathBuf {
    app_data.join("speech-models")
}

pub fn models_root(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|directory| models_root_from_app_data(&directory))
        .map_err(|error| format!("resolve Assistant app data directory: {error}"))
}

pub fn parakeet_directory(root: &Path) -> PathBuf {
    root.join(PARAKEET_MODEL_ID)
}

pub fn silero_model_path(root: &Path) -> PathBuf {
    root.join(SILERO_VAD_ID).join("silero_vad.onnx")
}

pub fn status_at(root: &Path) -> VoiceCallSpeechStatus {
    let ready = parakeet_ready(&parakeet_directory(root)) && silero_model_path(root).is_file();
    VoiceCallSpeechStatus {
        parakeet_model_id: PARAKEET_MODEL_ID,
        silero_model_id: SILERO_VAD_ID,
        installed: root.is_dir(),
        ready,
        parakeet_archive_bytes: PARAKEET_ARCHIVE_BYTES,
        parakeet_sha256: PARAKEET_SHA256,
        message: if ready {
            "Parakeet and Silero VAD are ready for local voice calls.".into()
        } else {
            "Download Parakeet and Silero VAD to enable hands-free voice.".into()
        },
    }
}

pub fn status(app: &tauri::AppHandle) -> Result<VoiceCallSpeechStatus, String> {
    Ok(status_at(&models_root(app)?))
}

pub fn cancel_install() {
    DOWNLOAD_CANCELLED.store(true, Ordering::Release);
}

pub async fn install(app: tauri::AppHandle) -> Result<VoiceCallSpeechStatus, String> {
    let root = models_root(&app)?;
    if status_at(&root).ready {
        return Ok(status_at(&root));
    }
    DOWNLOAD_CANCELLED.store(false, Ordering::Release);
    tokio::fs::create_dir_all(&root)
        .await
        .map_err(|error| format!("create voice speech model directory: {error}"))?;
    if !silero_model_path(&root).is_file() {
        download_verified_file(
            &app,
            SILERO_URL,
            &root.join(SILERO_VAD_ID).join("silero_vad.onnx.partial"),
            &silero_model_path(&root),
            SILERO_BYTES,
            SILERO_SHA256,
        )
        .await?;
    }
    if !parakeet_ready(&parakeet_directory(&root)) {
        download_parakeet_archive(&app, &root).await?;
    }
    // The model this one replaced.
    let _ = tokio::fs::remove_dir_all(root.join("sherpa-onnx-nemo-parakeet-tdt-0.6b-ultra-int8")).await;
    emit_progress(&app, "ready", PARAKEET_ARCHIVE_BYTES, "Voice speech models are ready.");
    Ok(status_at(&root))
}

pub fn prepare(app: &tauri::AppHandle) -> Result<VoiceCallSpeechStatus, String> {
    let root = models_root(app)?;
    let current = status_at(&root);
    if current.ready {
        return Ok(current);
    }
    Err(current.message)
}

/// Transcribe mono PCM16 LE at `sample_rate` Hz (normalized to 16 kHz for Parakeet).
#[cfg(not(any(target_os = "ios", target_os = "android")))]
pub fn transcribe_pcm(
    root: &Path,
    sample_rate: u32,
    pcm16: &[i16],
) -> Result<VoiceCallTranscript, String> {
    if !status_at(root).ready {
        return Err("voice call speech models are not installed".into());
    }
    if pcm16.is_empty() {
        return Err("no speech was detected".into());
    }
    let mut floats = pcm16
        .iter()
        .map(|sample| *sample as f32 / i16::MAX as f32)
        .collect::<Vec<_>>();
    normalize_quiet_speech(&mut floats);
    let (rate, samples) = resample_to_16k(sample_rate, &floats)?;
    let text = decode_parakeet(&parakeet_directory(root), rate, &samples)?;
    if text.trim().is_empty() {
        return Err("no speech was detected".into());
    }
    Ok(VoiceCallTranscript {
        text,
        sample_rate: rate,
        sample_count: samples.len(),
    })
}

#[cfg(any(target_os = "ios", target_os = "android"))]
pub fn transcribe_pcm(
    _root: &Path,
    _sample_rate: u32,
    _pcm16: &[i16],
) -> Result<VoiceCallTranscript, String> {
    Err("voice call speech is only available on desktop hosts".into())
}

/// Returns true on the first sample block where Silero detects speech after silence.
pub fn silero_speech_rising_edge(
    root: &Path,
    state: &mut SileroEdgeState,
    sample_rate: u32,
    pcm16: &[i16],
) -> Result<bool, String> {
    if pcm16.is_empty() {
        return Ok(false);
    }
    let previously = state.speaking;
    let floats = pcm16
        .iter()
        .map(|sample| *sample as f32 / i16::MAX as f32)
        .collect::<Vec<_>>();
    let speaking = {
        let detector = state.detector(root, sample_rate)?;
        detector.accept_waveform(&floats);
        detector.detected()
    };
    state.speaking = speaking;
    Ok(!previously && speaking)
}

pub struct SileroEdgeState {
    vad: Option<VoiceActivityDetector>,
    rate: u32,
    speaking: bool,
}

impl SileroEdgeState {
    pub fn new() -> Self {
        Self {
            vad: None,
            rate: 0,
            speaking: false,
        }
    }

    fn detector(
        &mut self,
        root: &Path,
        sample_rate: u32,
    ) -> Result<&VoiceActivityDetector, String> {
        if self.vad.is_none() || self.rate != sample_rate {
            self.vad = Some(create_silero_detector(root, sample_rate)?);
            self.rate = sample_rate;
            self.speaking = false;
        }
        Ok(self.vad.as_ref().expect("silero detector"))
    }
}

impl Default for SileroEdgeState {
    fn default() -> Self {
        Self::new()
    }
}

fn parakeet_ready(directory: &Path) -> bool {
    [
        "encoder.int8.onnx",
        "encoder.int8.weights",
        "decoder.int8.onnx",
        "joiner.int8.onnx",
        "tokens.txt",
    ]
    .iter()
    .all(|name| directory.join(name).is_file())
}

async fn download_parakeet_archive(app: &tauri::AppHandle, root: &Path) -> Result<(), String> {
    let archive = root.join(format!("{PARAKEET_MODEL_ID}.partial"));
    download_stream_to_archive(
        app,
        PARAKEET_URL,
        &archive,
        PARAKEET_ARCHIVE_BYTES,
        PARAKEET_SHA256,
    )
    .await?;
    let extraction_root = root.join(format!("{PARAKEET_MODEL_ID}.extracting"));
    let target = parakeet_directory(root);
    tauri::async_runtime::spawn_blocking(move || {
        extract_parakeet_archive(&archive, &extraction_root, &target)
    })
    .await
    .map_err(|error| format!("join parakeet model extraction: {error}"))??;
    Ok(())
}

async fn download_verified_file(
    app: &tauri::AppHandle,
    url: &str,
    partial: &Path,
    target: &Path,
    expected_bytes: u64,
    expected_sha256: &str,
) -> Result<(), String> {
    if let Some(parent) = target.parent() {
        tokio::fs::create_dir_all(parent)
            .await
            .map_err(|error| format!("create model directory: {error}"))?;
    }
    download_stream_to_archive(app, url, partial, expected_bytes, expected_sha256).await?;
    tokio::fs::rename(partial, target)
        .await
        .map_err(|error| format!("activate downloaded model: {error}"))
}

async fn download_stream_to_archive(
    app: &tauri::AppHandle,
    url: &str,
    archive: &Path,
    expected_bytes: u64,
    expected_sha256: &str,
) -> Result<(), String> {
    let response = reqwest::Client::new()
        .get(url)
        .send()
        .await
        .map_err(|error| format!("download voice speech model: {error}"))?
        .error_for_status()
        .map_err(|error| format!("download voice speech model: {error}"))?;
    let reported = response.content_length().unwrap_or(expected_bytes);
    if reported != expected_bytes {
        return Err(format!(
            "voice speech model size changed: expected {expected_bytes}, server reported {reported}"
        ));
    }
    let mut output = tokio::fs::File::create(archive)
        .await
        .map_err(|error| format!("create voice speech model download: {error}"))?;
    let mut hasher = Sha256::new();
    let mut downloaded = 0_u64;
    let mut stream = response.bytes_stream();
    while let Some(chunk) = stream.next().await {
        if DOWNLOAD_CANCELLED.load(Ordering::Acquire) {
            drop(output);
            let _ = tokio::fs::remove_file(archive).await;
            return Err("voice speech model download cancelled".into());
        }
        let chunk = chunk.map_err(|error| format!("download voice speech model: {error}"))?;
        downloaded = downloaded.saturating_add(chunk.len() as u64);
        if downloaded > expected_bytes {
            drop(output);
            let _ = tokio::fs::remove_file(archive).await;
            return Err("voice speech model download exceeded its declared size".into());
        }
        hasher.update(&chunk);
        output
            .write_all(&chunk)
            .await
            .map_err(|error| format!("write voice speech model download: {error}"))?;
        emit_progress(
            app,
            "downloading",
            downloaded,
            "Downloading voice speech models.",
        );
    }
    output
        .flush()
        .await
        .map_err(|error| format!("flush voice speech model download: {error}"))?;
    drop(output);
    if downloaded != expected_bytes {
        let _ = tokio::fs::remove_file(archive).await;
        return Err(format!(
            "voice speech model download was incomplete: expected {expected_bytes}, got {downloaded}"
        ));
    }
    let digest = format!("{:x}", hasher.finalize());
    if digest != expected_sha256 {
        let _ = tokio::fs::remove_file(archive).await;
        return Err("voice speech model checksum did not match the pinned manifest".into());
    }
    emit_progress(
        app,
        "verifying",
        downloaded,
        "Voice speech model checksum verified.",
    );
    Ok(())
}

fn extract_parakeet_archive(archive: &Path, extraction_root: &Path, target: &Path) -> Result<(), String> {
    if extraction_root.exists() {
        std::fs::remove_dir_all(extraction_root)
            .map_err(|error| format!("clear partial parakeet extraction: {error}"))?;
    }
    std::fs::create_dir_all(extraction_root)
        .map_err(|error| format!("create parakeet extraction directory: {error}"))?;
    let decoder = BzDecoder::new(File::open(archive).map_err(|error| format!("open parakeet archive: {error}"))?);
    let mut archive_reader = tar::Archive::new(decoder);
    for entry in archive_reader
        .entries()
        .map_err(|error| format!("read parakeet archive: {error}"))?
    {
        let mut entry = entry.map_err(|error| format!("read parakeet archive entry: {error}"))?;
        entry
            .unpack_in(extraction_root)
            .map_err(|error| format!("extract parakeet archive entry: {error}"))?;
    }
    let extracted = extraction_root.join(PARAKEET_MODEL_ID);
    if !parakeet_ready(&extracted) {
        return Err("parakeet archive did not contain the required model files".into());
    }
    if target.exists() {
        return Err("parakeet model target already exists but is incomplete".into());
    }
    std::fs::rename(&extracted, target)
        .map_err(|error| format!("activate parakeet model: {error}"))?;
    std::fs::remove_dir(extraction_root)
        .map_err(|error| format!("remove parakeet extraction directory: {error}"))?;
    std::fs::remove_file(archive)
        .map_err(|error| format!("remove verified parakeet archive: {error}"))?;
    Ok(())
}

fn create_silero_detector(root: &Path, sample_rate: u32) -> Result<VoiceActivityDetector, String> {
    let mut config = VadModelConfig::default();
    config.sample_rate = sample_rate as i32;
    config.num_threads = 1;
    config.silero_vad.model = Some(path_string(&silero_model_path(root))?);
    config.silero_vad.threshold = 0.5;
    config.silero_vad.min_speech_duration = 0.08;
    config.silero_vad.min_silence_duration = 0.25;
    VoiceActivityDetector::create(&config, 30.0)
        .ok_or_else(|| "failed to initialize Silero voice activity detection".to_string())
}

fn decode_parakeet(directory: &Path, sample_rate: u32, samples: &[f32]) -> Result<String, String> {
    let mut config = OfflineRecognizerConfig::default();
    config.model_config.transducer = OfflineTransducerModelConfig {
        encoder: Some(path_string(&directory.join("encoder.int8.onnx"))?),
        decoder: Some(path_string(&directory.join("decoder.int8.onnx"))?),
        joiner: Some(path_string(&directory.join("joiner.int8.onnx"))?),
    };
    config.model_config.tokens = Some(path_string(&directory.join("tokens.txt"))?);
    config.model_config.model_type = Some("nemo_transducer".into());
    config.model_config.num_threads = 4;
    let recognizer = OfflineRecognizer::create(&config)
        .ok_or_else(|| "failed to initialize Parakeet".to_string())?;
    let stream = recognizer.create_stream();
    stream.accept_waveform(sample_rate as i32, samples);
    recognizer.decode(&stream);
    Ok(stream
        .get_result()
        .map(|result| result.text.trim().to_string())
        .unwrap_or_default())
}

fn normalize_quiet_speech(samples: &mut [f32]) {
    let peak = samples
        .iter()
        .fold(0.0_f32, |peak, sample| peak.max(sample.abs()));
    if peak <= f32::EPSILON {
        return;
    }
    let target = 0.35_f32;
    if peak >= target {
        return;
    }
    let gain = (target / peak).min(12.0);
    for sample in samples {
        *sample = (*sample * gain).clamp(-1.0, 1.0);
    }
}

fn resample_to_16k(sample_rate: u32, samples: &[f32]) -> Result<(u32, Vec<f32>), String> {
    if sample_rate == 16_000 {
        return Ok((16_000, samples.to_vec()));
    }
    if !(8_000..=96_000).contains(&sample_rate) || samples.is_empty() {
        return Err("microphone sample rate is unsupported".into());
    }
    let target_rate = 16_000_u32;
    let output_len = ((samples.len() as u64 * target_rate as u64) / sample_rate as u64) as usize;
    let mut output = Vec::with_capacity(output_len.max(1));
    for index in 0..output_len.max(1) {
        let source = (index as f64 * sample_rate as f64 / target_rate as f64).floor() as usize;
        output.push(samples.get(source).copied().unwrap_or(0.0));
    }
    Ok((target_rate, output))
}

fn path_string(path: &Path) -> Result<String, String> {
    path.to_str()
        .map(ToOwned::to_owned)
        .ok_or_else(|| "speech model path is not valid UTF-8".into())
}

fn emit_progress(app: &tauri::AppHandle, state: &'static str, downloaded: u64, message: &str) {
    let _ = app.emit(
        "assistant://voice-call-speech-progress",
        VoiceCallSpeechProgress {
            state,
            downloaded_bytes: downloaded,
            total_bytes: PARAKEET_ARCHIVE_BYTES,
            message: message.into(),
        },
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn manifest_pins_parakeet_and_silero() {
        assert_eq!(PARAKEET_SHA256.len(), 64);
        assert_eq!(PARAKEET_ARCHIVE_BYTES, 501_143_838);
        assert_eq!(SILERO_BYTES, 643_854);
        assert_eq!(SILERO_SHA256.len(), 64);
    }

    #[test]
    fn normalizes_whisper_level_audio_without_clipping_nominal_speech() {
        let mut quiet = vec![0.03_f32; 16_000];
        normalize_quiet_speech(&mut quiet);
        assert!(quiet.iter().copied().fold(0.0_f32, f32::max) >= 0.3);
        // Gain stops at 12x so room noise is never lifted to speech level.
        let mut noise = vec![0.001_f32; 16_000];
        normalize_quiet_speech(&mut noise);
        assert!(noise.iter().copied().fold(0.0_f32, f32::max) < 0.02);
        let mut loud = vec![0.9_f32; 16_000];
        normalize_quiet_speech(&mut loud);
        assert!((loud[0] - 0.9).abs() < f32::EPSILON);
    }

    #[test]
    fn resamples_native_microphone_rates_to_parakeet_input() {
        let input = (0..48_000).map(|index| (index as f32 / 48_000.0).sin()).collect::<Vec<_>>();
        let (rate, resampled) = resample_to_16k(48_000, &input).unwrap();
        assert_eq!(rate, 16_000);
        assert_eq!(resampled.len(), 16_000);
    }
}