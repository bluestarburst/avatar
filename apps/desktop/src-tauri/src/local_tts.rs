//! Client-local response playback. Hermes owns TTS configuration and normalization;
//! Speech providers own inference. This module owns preferences and cancellable audio only.
use std::{
    fs,
    io::{BufRead, BufReader, Write},
    path::PathBuf,
    process::{Child, Stdio},
    sync::Mutex,
    time::{Duration, Instant},
};
use crate::hidden_process::Command;
use tauri::{AppHandle, Emitter, Manager};
use wait_timeout::ChildExt;

static OWNER: Mutex<Playback> = Mutex::new(Playback {
    generation: 0,
    child: None,
});
static SETTINGS: Mutex<()> = Mutex::new(());
static REFERENCE_CHOICE: Mutex<Option<(String, PathBuf)>> = Mutex::new(None);

const HERMES_MAX_SPEECH_CHARS: usize = 800;
const POCKET_FADE_MS: f64 = 8.0;

#[derive(Clone, Copy, Default, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
#[derive(PartialEq)]
pub enum VoiceModel { Omnivoice, #[default] Pocket }
impl VoiceModel {
    fn id(self) -> &'static str { match self { Self::Omnivoice => "omnivoice", Self::Pocket => "pocket" } }
    fn model_file(self) -> &'static str { match self { Self::Omnivoice => "model/model.safetensors", Self::Pocket => "model/languages/english/model.safetensors" } }
}

/// The speech engine's own virtual environment interpreter (uv venv layout).
fn runtime_python(directory: &std::path::Path) -> PathBuf {
    if cfg!(target_os = "windows") { directory.join("runtime").join("Scripts").join("python.exe") }
    else { directory.join("runtime").join("bin").join("python") }
}

/// Voice helpers are console programs; a desktop host must not flash a console per reply.
/// Pocket TTS's own built-in voice: no reference clip, nothing bundled.
pub const BUILTIN_VOICE_ID: &str = "builtin-voice-v1";
pub const BUILTIN_VOICE_NAME: &str = "Built-in voice";

#[derive(Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceSetup {
    #[serde(default)]
    pub model: VoiceModel,
    pub installed: bool,
    pub stage: String,
    pub state: String,
    pub message: String,
    #[serde(default)]
    pub voice_name: String,
    #[serde(default)]
    pub reference_text: String,
    #[serde(default)]
    pub default_voice: bool,
}
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceReferenceChoice { pub selection_id: String, pub name: String }

pub fn voice_setup(app: &AppHandle, model: VoiceModel) -> Result<VoiceSetup, String> {
    let directory = root_for(app, model)?;
    let reference = fs::read(directory.join("reference.json")).ok()
        .and_then(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).ok());
    let is_default = reference.as_ref().map(|value| value["voiceMode"] == "preset").unwrap_or(model == VoiceModel::Pocket);
    let installed = runtime_python(&directory).is_file()
        && directory.join("reference.json").is_file()
        && directory.join(model.model_file()).is_file();
    let mut status = fs::read(directory.join("installation.json")).ok()
        .and_then(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).ok())
        .and_then(|value| serde_json::from_value::<VoiceSetup>(serde_json::json!({
            "installed": installed, "stage": value["stage"], "state": value["state"], "message": value["message"],
        })).ok())
        .unwrap_or(VoiceSetup { model, installed, stage:"reference".into(), state:"idle".into(),
            message: if installed { "Voice installed." } else if model == VoiceModel::Pocket { "The built-in voice is selected. Install local voice when you want spoken replies." } else { "OmniVoice speaks with a reference clip. Choose one, then install." }.into(),
            voice_name: String::new(), reference_text: String::new(), default_voice: is_default });
    status.model = model;
    status.installed = installed;
    status.default_voice = is_default;
    status.voice_name = reference.as_ref().and_then(|value| value["voice"].as_str())
        .unwrap_or(if model == VoiceModel::Pocket { BUILTIN_VOICE_NAME } else { "" }).into();
    status.reference_text = reference.as_ref().and_then(|value| value["text"].as_str()).unwrap_or("").into();
    Ok(status)
}

pub fn choose_voice_reference(app: &AppHandle) -> Result<Option<VoiceReferenceChoice>, String> {
    use tauri_plugin_dialog::DialogExt;
    let Some(selected) = app.dialog().file().add_filter("Audio", &["wav", "mp3", "m4a", "flac", "ogg"])
        .blocking_pick_file() else { return Ok(None); };
    let path = selected.into_path().map_err(|_| "The selected audio file is unavailable.")?;
    let metadata = fs::metadata(&path).map_err(|_| "The selected audio file is unavailable.")?;
    if !metadata.is_file() || metadata.len() == 0 || metadata.len() > 25 * 1024 * 1024 {
        return Err("Choose a reference audio file under 25 MiB.".into());
    }
    let selection_id = uuid::Uuid::new_v4().to_string();
    let name = path.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or("Voice reference".into());
    *REFERENCE_CHOICE.lock().map_err(|_| "Voice selection is unavailable.")? = Some((selection_id.clone(), path));
    Ok(Some(VoiceReferenceChoice { selection_id, name }))
}

pub fn install_voice(app: &AppHandle, selection_id: String, transcript: String, model: VoiceModel) -> Result<VoiceSetup, String> {
    if !crate::native_product_identity::current().permits_runtime_installation()
        || !cfg!(any(target_os = "macos", target_os = "windows")) {
        return Err("Local voice installation is available on a macOS or Windows host.".into());
    }
    let _owner = crate::assistant_setup::configuration_owner()?;
    let builtin = selection_id == BUILTIN_VOICE_ID;
    if builtin && model != VoiceModel::Pocket {
        return Err("OmniVoice speaks with a reference clip. Choose one first.".into());
    }
    if !builtin && (transcript.trim().is_empty() || transcript.chars().count() > 10_000) {
        return Err("Enter the words spoken in the reference clip, under 10,000 characters.".into());
    }
    let directory = write_assets(app, model)?;
    let (python, uv) = crate::hermes_backend::speech_installer_tools(app)?;
    let mut command = crate::hidden_process::command(&python);
    command.arg(directory.join("omnivoice_install.py"))
        .arg("--engine").arg(model.id())
        .arg("--root").arg(&directory).arg("--python").arg(python).arg("--uv").arg(uv);
    // Held until the installer exits: it reads the transcript file.
    let _transcript = if builtin {
        command.arg("--builtin");
        None
    } else {
        let audio = REFERENCE_CHOICE.lock().map_err(|_| "Voice selection is unavailable.")?
            .as_ref().filter(|(id, _)| *id == selection_id).map(|(_, path)| path.clone())
            .ok_or("Choose reference audio on this desktop before installing a voice.")?;
        let mut text = tempfile::NamedTempFile::new_in(&directory).map_err(|e| e.to_string())?;
        text.write_all(transcript.trim().as_bytes()).map_err(|e| e.to_string())?;
        text.as_file().sync_all().map_err(|e| e.to_string())?;
        command.arg("--audio").arg(audio).arg("--transcript").arg(text.path()).arg("--voice-name").arg("Custom voice");
        Some(text)
    };
    command.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null());
    #[cfg(unix)] command.process_group(0);
    let mut child = command.spawn().map_err(|_| "Voice setup could not start. Retry Assistant setup.")?;
    let Some(stdout) = child.stdout.take() else {
        cancel_child(&mut child);
        return Err("Voice setup progress is unavailable. Retry voice setup.".into());
    };
    let progress_app = app.clone();
    let progress = std::thread::spawn(move || {
        let mut latest = None;
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            if let Ok(value) = serde_json::from_str::<VoiceSetup>(&line) {
                let _ = progress_app.emit("assistant-voice-setup", &value);
                latest = Some(value);
            }
        }
        latest
    });
    let outcome = child.wait_timeout(Duration::from_secs(1800));
    if !matches!(&outcome, Ok(Some(_))) { cancel_child(&mut child); }
    let latest = progress.join().ok().flatten();
    match outcome {
        Ok(Some(status)) if status.success() => voice_setup(app, model),
        Ok(None) => Err("Voice setup timed out. Retry to resume the download.".into()),
        Err(_) => Err("Voice setup was interrupted. Retry to resume.".into()),
        Ok(Some(_)) => Err(latest.filter(|value| value.state == "error").map(|value| value.message)
            .unwrap_or("Voice setup did not finish. Retry to resume.".into())),
    }
}
struct Playback {
    generation: u64,
    child: Option<Child>,
}
#[derive(Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Preferences {
    pub auto_response: bool,
}
impl Default for Preferences {
    fn default() -> Self {
        Self {
            auto_response: true,
        }
    }
}

fn root(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("speech/omnivoice"))
}
fn root_for(app: &AppHandle, model: VoiceModel) -> Result<PathBuf, String> {
    Ok(app.path().app_data_dir().map_err(|e| e.to_string())?.join("speech").join(model.id()))
}
fn read_preferences(app: &AppHandle) -> Result<Preferences, String> {
    let path = root(app)?.join("preferences.json");
    match fs::read(path) {
        Ok(bytes) => {
            serde_json::from_slice(&bytes).map_err(|_| "Speech preferences are invalid.".into())
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Preferences::default()),
        Err(e) => Err(e.to_string()),
    }
}
pub fn preferences(app: &AppHandle) -> Result<Preferences, String> {
    let _guard = SETTINGS
        .lock()
        .map_err(|_| "Speech preferences lock failed.")?;
    read_preferences(app)
}
pub fn set_preferences(app: &AppHandle, enabled: Option<bool>) -> Result<Preferences, String> {
    let guard = SETTINGS
        .lock()
        .map_err(|_| "Speech preferences lock failed.")?;
    let current = read_preferences(app)?;
    let next = Preferences {
        auto_response: enabled.unwrap_or(!current.auto_response),
    };
    let directory = root(app)?;
    fs::create_dir_all(&directory).map_err(|e| e.to_string())?;
    let temporary = directory.join(format!("preferences-{}.tmp", uuid::Uuid::new_v4()));
    let mut file = fs::File::create(&temporary).map_err(|e| e.to_string())?;
    file.write_all(&serde_json::to_vec(&next).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;
    file.sync_all().map_err(|e| e.to_string())?;
    fs::rename(temporary, directory.join("preferences.json")).map_err(|e| e.to_string())?;
    if !next.auto_response {
        stop()?;
    }
    // Native listeners can run synchronously and read these preferences. Finish
    // the atomic write and playback cancellation before notifying them.
    drop(guard);
    app.emit("assistant-tts-preferences", &next)
        .map_err(|e| e.to_string())?;
    Ok(next)
}

fn write_assets(app: &AppHandle, model: VoiceModel) -> Result<PathBuf, String> {
    let directory = root_for(app, model)?;
    fs::create_dir_all(&directory).map_err(|e| e.to_string())?;
    for (name, data) in [
        (
            "omnivoice_provider.py",
            include_str!("omnivoice_provider.py"),
        ),
        ("hermes_tts.py", include_str!("hermes_tts.py")),
        ("omnivoice_install.py", include_str!("omnivoice_install.py")),
    ] {
        let path = directory.join(name);
        if fs::read_to_string(&path).ok().as_deref() != Some(data) {
            let temporary = directory.join(format!("{name}.tmp"));
            fs::write(&temporary, data).map_err(|e| e.to_string())?;
            fs::rename(temporary, path).map_err(|e| e.to_string())?;
        }
    }
    Ok(directory)
}
fn assets(app: &AppHandle, model: VoiceModel) -> Result<PathBuf, String> {
    let directory = write_assets(app, model)?;
    if !runtime_python(&directory).is_file()
        || !directory.join("reference.json").is_file()
        || !directory.join(model.model_file()).is_file()
    {
        return Err("Install a local voice in Assistant Settings using reference audio and its transcript.".into());
    }
    Ok(directory)
}
fn helper(
    app: &AppHandle,
    operation: &str,
    model: VoiceModel,
    home: Option<&std::path::Path>,
) -> Result<Command, String> {
    let directory = assets(app, model)?;
    let (python, source, default_home) = crate::hermes_backend::speech_runtime(app)?;
    let mut command = crate::hidden_process::command(python);
    command
        .arg(directory.join("hermes_tts.py"))
        .arg(operation)
        .arg("--provider").arg(model.id())
        .arg("--source")
        .arg(source)
        .arg("--home")
        .arg(home.unwrap_or(&default_home))
        .arg("--root")
        .arg(directory)
        .stdin(Stdio::null());
    Ok(command)
}
fn checked(mut command: Command) -> Result<(), String> {
    let log = tempfile::tempfile().map_err(|e| e.to_string())?;
    command
        .stdout(log.try_clone().map_err(|e| e.to_string())?)
        .stderr(log.try_clone().map_err(|e| e.to_string())?);
    let mut child = command.spawn().map_err(|e| e.to_string())?;
    let status = child
        .wait_timeout(Duration::from_secs(600))
        .map_err(|e| e.to_string())?;
    if status.is_none() {
        let _ = child.kill();
        let _ = child.wait();
        return Err("Local voice preparation timed out.".into());
    }
    if !status.unwrap().success() {
        use std::io::{Read, Seek};
        let mut log = log;
        let _ = log.rewind();
        let mut bytes = String::new();
        let _ = log.take(8192).read_to_string(&mut bytes);
        return Err(format!("Local voice preparation failed: {bytes}"));
    }
    Ok(())
}
pub fn prepare(app: &AppHandle, model: VoiceModel) -> Result<(), String> {
    let _owner = crate::assistant_setup::runtime_configuration_reader()?;
    let directory = assets(app, model)?;
    speech_request(app, &directory, model, serde_json::json!({"operation":"prepare"}), || Ok(()))?;
    let (_, _, home) = crate::hermes_backend::speech_runtime(app)?;
    let companion = home.join("profiles/assistant-companion");
    if companion.join("config.yaml").is_file() {
        checked(helper(app, "configure", model, Some(&companion))?)?;
    }
    // Switching engines releases the other warm model before loading this one.
    let other_model = match model { VoiceModel::Omnivoice => VoiceModel::Pocket, VoiceModel::Pocket => VoiceModel::Omnivoice };
    let other = root_for(app, other_model)?;
    if runtime_python(&other).is_file() && other.join("omnivoice_provider.py").is_file() {
        write_assets(app, other_model)?;
        let mut release = crate::hidden_process::command(runtime_python(&other));
        release.arg("-I").arg(other.join("omnivoice_provider.py")).arg("shutdown");
        checked(release)?;
    }
    let mut command = crate::hidden_process::command(runtime_python(&directory));
    command
        .arg("-I")
        .arg(directory.join("omnivoice_provider.py"))
        .arg("prepare");
    checked(command)
}
/// Ends a child started in its own process group, and everything it started.
pub(crate) fn cancel_child(child: &mut Child) {
    #[cfg(unix)]
    {
        let _ = crate::hidden_process::command("/bin/kill")
            .args(["-TERM", "--", &format!("-{}", child.id())])
            .status();
    }
    // Hermes renders through cmd.exe; stop the whole helper tree, not only its root.
    #[cfg(windows)]
    {
        let mut taskkill = crate::hidden_process::command("taskkill");
        taskkill.args(["/F", "/T", "/PID", &child.id().to_string()])
            .stdout(Stdio::null()).stderr(Stdio::null());
        let _ = taskkill.status();
    }
    let _ = child.kill();
    let _ = child.wait();
}
pub fn begin() -> Result<u64, String> {
    let mut owner = OWNER.lock().map_err(|_| "Speech playback lock failed.")?;
    owner.generation += 1;
    if let Some(mut child) = owner.child.take() {
        cancel_child(&mut child);
    }
    Ok(owner.generation)
}
pub fn stop() -> Result<(), String> {
    begin().map(|_| ())
}
/// Serialize automatic admission with preference changes, including tray actions.
pub fn admit(app: &AppHandle, automatic: bool) -> Result<u64, String> {
    let _guard = SETTINGS
        .lock()
        .map_err(|_| "Speech preferences lock failed.")?;
    if automatic && !read_preferences(app)?.auto_response {
        return Err("Automatic speech is disabled.".into());
    }
    begin()
}
fn wait_child(generation: u64) -> Result<(), String> {
    let started = Instant::now();
    loop {
        {
            let mut owner = OWNER.lock().map_err(|_| "Speech playback lock failed.")?;
            if owner.generation != generation {
                return Err("Speech playback cancelled.".into());
            }
            if let Some(child) = owner.child.as_mut() {
                if let Some(status) = child.try_wait().map_err(|e| e.to_string())? {
                    owner.child = None;
                    return if status.success() {
                        Ok(())
                    } else {
                        Err("Local speech failed. See the selected voice's playback.log.".into())
                    };
                }
            }
        }
        if started.elapsed() > Duration::from_secs(600) {
            stop()?;
            return Err("Local speech timed out.".into());
        }
        std::thread::sleep(Duration::from_millis(30));
    }
}
fn ensure_generation(generation: u64) -> Result<(), String> {
    let owner = OWNER.lock().map_err(|_| "Speech playback lock failed.")?;
    if owner.generation != generation {
        return Err("Speech playback cancelled.".into());
    }
    Ok(())
}

fn terminal_punctuation(text: &str) -> String {
    let text = text.trim();
    if text.is_empty() {
        return String::new();
    }
    let last = text.chars().last().unwrap_or(' ');
    if ".!?,;:-\u{2013}\u{2014}".contains(last) {
        return text.into();
    }
    format!("{text}.")
}

fn split_pocket_speech_text(text: &str, maximum: usize) -> Vec<String> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }
    if trimmed.chars().count() <= maximum {
        return vec![terminal_punctuation(trimmed)];
    }
    let mut packed = Vec::new();
    let mut current = String::new();
    for sentence in split_sentences(trimmed) {
        let normalized = terminal_punctuation(sentence.trim());
        if normalized.is_empty() {
            continue;
        }
        if normalized.chars().count() > maximum {
            if !current.is_empty() {
                packed.push(current);
                current = String::new();
            }
            for part in split_words(&normalized, maximum) {
                if !part.is_empty() {
                    packed.push(terminal_punctuation(&part));
                }
            }
            continue;
        }
        let candidate = if current.is_empty() {
            normalized.clone()
        } else {
            format!("{current} {normalized}")
        };
        if candidate.chars().count() <= maximum {
            current = candidate;
            continue;
        }
        if !current.is_empty() {
            packed.push(current);
        }
        current = normalized;
    }
    if !current.is_empty() {
        packed.push(current);
    }
    let mut chunks = Vec::new();
    for piece in packed {
        if piece.chars().count() <= maximum {
            chunks.push(piece);
        } else {
            for part in split_words(&piece, maximum) {
                if !part.is_empty() {
                    chunks.push(terminal_punctuation(&part));
                }
            }
        }
    }
    chunks
}

fn split_sentences(text: &str) -> Vec<String> {
  let mut sentences = Vec::new();
    let mut current = String::new();
    for ch in text.chars() {
        current.push(ch);
        if ".!?。！？".contains(ch) {
            sentences.push(std::mem::take(&mut current));
            current.clear();
        }
    }
    if !current.trim().is_empty() {
        sentences.push(current);
    }
    sentences
}

fn split_words(text: &str, maximum: usize) -> Vec<String> {
    let mut parts = Vec::new();
    let mut current = String::new();
    for word in text.split_whitespace() {
        let candidate = if current.is_empty() {
            word.to_string()
        } else {
            format!("{current} {word}")
        };
        if candidate.chars().count() <= maximum {
            current = candidate;
            continue;
        }
        if !current.is_empty() {
            parts.push(current);
        }
        current = word.into();
    }
    if !current.is_empty() {
        parts.push(current);
    }
    parts
}

fn fade_wav_tail(path: &PathBuf, fade_ms: f64) -> Result<(), String> {
    let mut bytes = fs::read(path).map_err(|e| e.to_string())?;
    if bytes.len() < 44 || &bytes[0..4] != b"RIFF" || &bytes[8..12] != b"WAVE" {
        return Ok(());
    }
    let sample_rate = u32::from_le_bytes(bytes[24..28].try_into().map_err(|_| "Invalid WAV.")?);
    let channels = u16::from_le_bytes(bytes[22..24].try_into().map_err(|_| "Invalid WAV.")?) as usize;
    let bits = u16::from_le_bytes(bytes[34..36].try_into().map_err(|_| "Invalid WAV.")?);
    if bits != 16 || channels == 0 {
        return Ok(());
    }
    let data_start = bytes.windows(4).position(|window| window == b"data")
        .map(|index| index + 8).ok_or("Invalid WAV.")?;
    if data_start >= bytes.len() {
        return Ok(());
    }
    let pcm = &mut bytes[data_start..];
    let frame = channels * 2;
    let samples = pcm.len() / frame;
    let fade_samples = ((sample_rate as f64 * fade_ms / 1000.0).round() as usize).clamp(1, samples);
    for index in 0..fade_samples {
        let gain = 1.0 - (index + 1) as f64 / fade_samples as f64;
        let at = samples - fade_samples + index;
        let offset = at * frame;
        if offset + 1 >= pcm.len() {
            break;
        }
        for channel in 0..channels {
            let sample_offset = offset + channel * 2;
            let value = i16::from_le_bytes([pcm[sample_offset], pcm[sample_offset + 1]]);
            let faded = (value as f64 * gain).round() as i16;
            pcm[sample_offset..sample_offset + 2].copy_from_slice(&faded.to_le_bytes());
        }
    }
    fs::write(path, bytes).map_err(|e| e.to_string())
}

// Reuse Hermes imports between sentences. One in-flight request owns both
// pipes. A cancelled or failed helper is discarded before another can read it.
struct SpeechHelper {
    runtime: (PathBuf, PathBuf, PathBuf),
    model: VoiceModel,
    child: Child,
    replies: std::sync::mpsc::Receiver<String>,
}

impl Drop for SpeechHelper {
    fn drop(&mut self) {
        if !matches!(self.child.try_wait(), Ok(Some(_))) {
            cancel_child(&mut self.child);
        }
    }
}

static SPEECH_HELPER: Mutex<Option<SpeechHelper>> = Mutex::new(None);

fn speech_request(
    app: &AppHandle,
    directory: &std::path::Path,
    model: VoiceModel,
    request: serde_json::Value,
    check_cancelled: impl Fn() -> Result<(), String>,
) -> Result<(), String> {
    use std::sync::mpsc::{channel, RecvTimeoutError};
    let mut slot = SPEECH_HELPER.lock().map_err(|_| "Speech helper lock failed.")?;
    check_cancelled()?;
    let runtime = crate::hermes_backend::speech_runtime(app)?;
    let mut reusable = slot.take().filter(|worker| worker.runtime == runtime && worker.model == model);
    if reusable.as_mut().is_some_and(|worker| !matches!(worker.child.try_wait(), Ok(None))) {
        reusable = None;
    }
    let mut worker = match reusable {
        Some(worker) => worker,
        None => {
            let log = fs::OpenOptions::new().create(true).append(true).open(directory.join("playback.log"))
                .map_err(|e| e.to_string())?;
            let mut command = helper(app, "serve", model, None)?;
            command.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(log);
            #[cfg(unix)]
            command.process_group(0);
            let mut child = command.spawn().map_err(|e| e.to_string())?;
            let output = child.stdout.take().expect("piped speech output");
            let (send, replies) = channel();
            std::thread::spawn(move || {
                for line in BufReader::new(output).lines().map_while(Result::ok) {
                    if send.send(line).is_err() { break; }
                }
            });
            SpeechHelper { runtime, model, child, replies }
        }
    };
    let input = worker.child.stdin.as_mut().ok_or("Speech helper closed.")?;
    writeln!(input, "{request}").and_then(|_| input.flush()).map_err(|e| e.to_string())?;
    let deadline = Instant::now() + Duration::from_secs(120);
    loop {
        check_cancelled()?;
        if Instant::now() >= deadline { return Err("Local speech generation timed out.".into()); }
        match worker.replies.recv_timeout(Duration::from_millis(50)) {
            Ok(line) => {
                let response: serde_json::Value = serde_json::from_str(&line)
                    .map_err(|_| "Invalid speech helper response.")?;
                if response["success"] != true || response["provider"] != model.id() {
                    return Err("Hermes did not confirm the selected voice.".into());
                }
                *slot = Some(worker);
                return Ok(());
            }
            Err(RecvTimeoutError::Timeout) => continue,
            Err(RecvTimeoutError::Disconnected) => return Err("Local speech generation failed. See playback.log.".into()),
        }
    }
}

fn synthesize_chunk(
    app: &AppHandle,
    directory: &std::path::Path,
    model: VoiceModel,
    text: &str,
    speed: f64,
    output: &PathBuf,
    check_cancelled: impl Fn() -> Result<(), String>,
) -> Result<(), String> {
    speech_request(app, directory, model, serde_json::json!({
        "operation": "generate", "text": text, "speed": speed, "output": output,
    }), check_cancelled)
}

#[cfg(target_os = "macos")]
fn play_output(app: &AppHandle, output: &PathBuf, request_id: &str, generation: u64) -> Result<(), String> {
    let mut player = crate::hidden_process::command("/usr/bin/afplay");
    player.arg(output);
    start_child(player, generation)?;
    emit_speech_envelope(app, output);
    app.emit("assistant-tts-playing", request_id)
        .map_err(|e| e.to_string())?;
    wait_child(generation)
}

#[cfg(target_os = "windows")]
fn play_output(app: &AppHandle, output: &PathBuf, request_id: &str, generation: u64) -> Result<(), String> {
    let root = std::env::var_os("SystemRoot").map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(r"C:\Windows"));
    let mut player = crate::hidden_process::command(root.join("System32").join("WindowsPowerShell").join("v1.0").join("powershell.exe"));
    player.args(["-NoProfile", "-NonInteractive", "-Command",
            "(New-Object System.Media.SoundPlayer $env:ASSISTANT_TTS_WAV).PlaySync()"])
        .env("ASSISTANT_TTS_WAV", output)
        .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    start_child(player, generation)?;
    emit_speech_envelope(app, output);
    app.emit("assistant-tts-playing", request_id)
        .map_err(|e| e.to_string())?;
    wait_child(generation)
}

/// Frames per second of the lip-sync envelope sent to the avatar.
const SPEECH_ENVELOPE_RATE: usize = 30;

/// Loudness of a 16-bit PCM WAV, `SPEECH_ENVELOPE_RATE` frames per second, 0..=1,
/// normalised to the loud end of the clip.
fn wav_envelope(bytes: &[u8]) -> Option<Vec<f32>> {
    if bytes.len() < 44 || &bytes[0..4] != b"RIFF" || &bytes[8..12] != b"WAVE" {
        return None;
    }
    let channels = u16::from_le_bytes(bytes[22..24].try_into().ok()?) as usize;
    let sample_rate = u32::from_le_bytes(bytes[24..28].try_into().ok()?) as usize;
    let bits = u16::from_le_bytes(bytes[34..36].try_into().ok()?);
    if bits != 16 || channels == 0 || sample_rate == 0 {
        return None;
    }
    let data = bytes.windows(4).position(|w| w == b"data")? + 8;
    let pcm = bytes.get(data..)?;
    let frame_bytes = channels * 2;
    let window = (sample_rate / SPEECH_ENVELOPE_RATE).max(1);
    let mut frames = Vec::new();
    for chunk in pcm.chunks(window * frame_bytes).take(SPEECH_ENVELOPE_RATE * 600) {
        let mut sum = 0.0f64;
        let mut count = 0usize;
        for sample in chunk.chunks_exact(2) {
            let value = i16::from_le_bytes([sample[0], sample[1]]) as f64 / 32768.0;
            sum += value * value;
            count += 1;
        }
        frames.push(if count == 0 { 0.0 } else { (sum / count as f64).sqrt() as f32 });
    }
    let mut sorted = frames.clone();
    sorted.sort_by(|a, b| a.total_cmp(b));
    let peak = sorted.get(sorted.len() * 95 / 100).or(sorted.last()).copied().unwrap_or(0.0);
    if peak <= 1e-4 {
        return Some(vec![0.0; frames.len()]);
    }
    Some(frames.into_iter().map(|v| ((v / peak).min(1.0) * 100.0).round() / 100.0).collect())
}

/// Tell the avatar how loud this clip is over time, so it can lip-sync while
/// the system player plays it. Best effort: speech never waits on the avatar.
fn emit_speech_envelope(app: &AppHandle, output: &PathBuf) {
    if let Some(envelope) = fs::read(output).ok().and_then(|bytes| wav_envelope(&bytes)) {
        let _ = app.emit("assistant-avatar-speech", serde_json::json!({ "envelope": envelope, "rate": SPEECH_ENVELOPE_RATE }));
    }
}

fn start_child(mut command: Command, generation: u64) -> Result<(), String> {
    let mut owner = OWNER.lock().map_err(|_| "Speech playback lock failed.")?;
    if owner.generation != generation {
        return Err("Speech playback cancelled.".into());
    }
    #[cfg(unix)]
    command.process_group(0);
    owner.child = Some(command.spawn().map_err(|e| e.to_string())?);
    Ok(())
}
static SPEECH_RENDER: Mutex<()> = Mutex::new(());
static REMOTE_SPEECH: std::sync::LazyLock<Mutex<std::collections::HashMap<String, std::sync::Arc<std::sync::atomic::AtomicBool>>>> =
    std::sync::LazyLock::new(|| Mutex::new(std::collections::HashMap::new()));

pub fn admit_render(request_id: &str) -> Result<std::sync::Arc<std::sync::atomic::AtomicBool>, String> {
    if uuid::Uuid::parse_str(request_id).is_err() { return Err("Invalid speech request.".into()); }
    let mut requests = REMOTE_SPEECH.lock().map_err(|_| "Speech requests are unavailable.")?;
    // Allow one active synthesis plus one prefetched next sentence so mobile
    // can pipeline sentence N+1 while sentence N finishes playing.
    if requests.len() >= 2 || requests.contains_key(request_id) {
        return Err("Host voice is busy. Try again when speech finishes.".into());
    }
    let cancelled = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    requests.insert(request_id.into(), cancelled.clone());
    Ok(cancelled)
}
pub fn cancel_render(request_id: &str) -> Result<(), String> {
    if let Some(cancelled) = REMOTE_SPEECH.lock().map_err(|_| "Speech requests are unavailable.")?.get(request_id) {
        cancelled.store(true, std::sync::atomic::Ordering::SeqCst);
    }
    Ok(())
}
struct RenderRequest(String);
impl Drop for RenderRequest {
    fn drop(&mut self) { if let Ok(mut requests) = REMOTE_SPEECH.lock() { requests.remove(&self.0); } }
}

/// Hermes synthesizes the host's configured voice; only the requesting client plays it.
pub fn render(
    app: &AppHandle, text: String, speed: f64, request_id: String, model: VoiceModel,
    cancelled: std::sync::Arc<std::sync::atomic::AtomicBool>,
) -> Result<Vec<u8>, String> {
    let admitted = Instant::now();
    let _request = RenderRequest(request_id);
    let check_cancelled = || {
        if cancelled.load(std::sync::atomic::Ordering::SeqCst) {
            Err("Speech request cancelled.".into())
        } else {
            Ok(())
        }
    };
    let wait_deadline = Instant::now() + Duration::from_secs(30);
    let _render = loop {
        check_cancelled()?;
        match SPEECH_RENDER.try_lock() {
            Ok(guard) => break guard,
            Err(std::sync::TryLockError::WouldBlock) => {
                if Instant::now() >= wait_deadline {
                    return Err("Host voice is busy. Try again when speech finishes.".into());
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            Err(std::sync::TryLockError::Poisoned(poisoned)) => break poisoned.into_inner(),
        }
    };
    let queued_ms = admitted.elapsed().as_millis();
    let _configuration = crate::assistant_setup::runtime_configuration_reader()?;
    if text.trim().is_empty() || text.chars().count() > 20_000 || !(0.5..=2.0).contains(&speed) {
        return Err("Invalid speech request.".into());
    }
    check_cancelled()?;
    if !voice_setup(app, model)?.installed { return Err("Set up this voice on your host first.".into()); }
    let directory = assets(app, model)?;
    let temporary = tempfile::tempdir_in(&directory).map_err(|e| e.to_string())?;
    let chunks = if model == VoiceModel::Pocket || text.chars().count() > HERMES_MAX_SPEECH_CHARS {
        split_pocket_speech_text(&text, HERMES_MAX_SPEECH_CHARS)
    } else {
        vec![text]
    };
    if chunks.is_empty() {
        return Err("Invalid speech request.".into());
    }
    let mut wavs = Vec::with_capacity(chunks.len());
    for (index, chunk) in chunks.iter().enumerate() {
        check_cancelled()?;
        let output = temporary.path().join(format!("chunk-{index}.wav"));
        if let Err(error) = synthesize_chunk(app, &directory, model, chunk, speed, &output, &check_cancelled) {
            if !cancelled.load(std::sync::atomic::Ordering::SeqCst) {
                if let Ok(mut log) = fs::OpenOptions::new().create(true).append(true).open(directory.join("playback.log")) {
                    let _ = writeln!(log, "[render error] {error}");
                }
            }
            return Err(error);
        }
        if index + 1 < chunks.len() {
            fade_wav_tail(&output, POCKET_FADE_MS)?;
        }
        wavs.push(output);
    }
    let combined = concatenate_wavs(&wavs)?;
    if combined.len() < 44 || combined.len() > 8 * 1024 * 1024 {
        return Err("Host speech audio exceeds its size limit.".into());
    }
    if let Ok(mut log) = fs::OpenOptions::new().create(true).append(true).open(directory.join("playback.log")) {
        let _ = writeln!(log, "[host render] queued_ms={queued_ms} total_ms={} bytes={}",
            admitted.elapsed().as_millis(), combined.len());
    }
    Ok(combined)
}

fn concatenate_wavs(paths: &[PathBuf]) -> Result<Vec<u8>, String> {
    if paths.is_empty() {
        return Err("Hermes did not return speech audio.".into());
    }
    if paths.len() == 1 {
        return fs::read(&paths[0]).map_err(|e| e.to_string());
    }
    let first = fs::read(&paths[0]).map_err(|e| e.to_string())?;
    if first.len() < 44 {
        return Err("Host speech audio could not be read.".into());
    }
    let data_start = first.windows(4).position(|window| window == b"data")
        .map(|index| index + 8).ok_or("Invalid WAV.")?;
    let mut pcm = first[data_start..].to_vec();
    for path in paths.iter().skip(1) {
        let bytes = fs::read(path).map_err(|e| e.to_string())?;
        let offset = bytes.windows(4).position(|window| window == b"data")
            .map(|index| index + 8).ok_or("Invalid WAV.")?;
        pcm.extend_from_slice(&bytes[offset..]);
    }
    let mut header = first[..data_start].to_vec();
    let data_len = pcm.len() as u32;
    header[data_start - 4..data_start].copy_from_slice(&data_len.to_le_bytes());
    let riff_len = (header.len() + pcm.len() - 8) as u32;
    header[4..8].copy_from_slice(&riff_len.to_le_bytes());
    let mut combined = header;
    combined.extend_from_slice(&pcm);
    Ok(combined)
}

pub fn play(
    app: &AppHandle,
    text: String,
    speed: f64,
    request_id: String,
    generation: u64,
    model: VoiceModel,
) -> Result<(), String> {
    let _render = SPEECH_RENDER.try_lock().map_err(|_| "Host voice is busy. Try again when speech finishes.")?;
    let _configuration = crate::assistant_setup::runtime_configuration_reader()?;
    if text.trim().is_empty()
        || text.chars().count() > 20_000
        || !(0.5..=2.0).contains(&speed)
        || uuid::Uuid::parse_str(&request_id).is_err()
    {
        return Err("Invalid speech request.".into());
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        return Err("Local voice native playback is currently available on macOS and Windows.".into());
    }
    let directory = assets(app, model)?;
    let temporary = tempfile::tempdir_in(&directory).map_err(|e| e.to_string())?;
  let chunks = if model == VoiceModel::Pocket {
        split_pocket_speech_text(&text, HERMES_MAX_SPEECH_CHARS)
    } else if text.chars().count() > HERMES_MAX_SPEECH_CHARS {
        split_pocket_speech_text(&text, HERMES_MAX_SPEECH_CHARS)
    } else {
        vec![text]
    };
    if chunks.is_empty() {
        return Err("Invalid speech request.".into());
    }
    let mut prefetch: Option<std::thread::JoinHandle<Result<PathBuf, String>>> = None;
    for (index, chunk) in chunks.iter().enumerate() {
        ensure_generation(generation)?;
        let output = temporary.path().join(format!("chunk-{index}.wav"));
        let wav = if let Some(handle) = prefetch.take() {
            handle.join().map_err(|_| "Speech playback cancelled.".to_string())??
        } else {
            synthesize_chunk(app, &directory, model, chunk, speed, &output, || ensure_generation(generation))?;
            if !output.is_file() {
                return Err("Hermes did not return local speech audio.".into());
            }
            output
        };
        if index + 1 < chunks.len() {
            let next = temporary.path().join(format!("chunk-{}.wav", index + 1));
            let chunk_text = chunks[index + 1].clone();
            let directory = directory.clone();
            let app = app.clone();
            prefetch = Some(std::thread::spawn(move || {
                synthesize_chunk(&app, &directory, model, &chunk_text, speed, &next, || ensure_generation(generation))?;
                if !next.is_file() {
                    return Err("Hermes did not return local speech audio.".into());
                }
                Ok(next)
            }));
        }
        if index + 1 < chunks.len() {
            fade_wav_tail(&wav, POCKET_FADE_MS)?;
        }
        ensure_generation(generation)?;
        play_output(app, &wav, &request_id, generation)?;
    }
    Ok(())
}

#[cfg(test)]
mod speech_chunk_tests {
    use super::*;

    #[test]
    fn wav_envelope_follows_loudness_at_thirty_frames_per_second() {
        let rate = 24_000usize;
        let mut wav = Vec::new();
        let samples: Vec<i16> = (0..rate).map(|i| if i < rate / 2 { 0 } else { ((i as f64 * 0.3).sin() * 12_000.0) as i16 }).collect();
        let data_len = (samples.len() * 2) as u32;
        wav.extend_from_slice(b"RIFF");
        wav.extend_from_slice(&(36 + data_len).to_le_bytes());
        wav.extend_from_slice(b"WAVEfmt ");
        wav.extend_from_slice(&16u32.to_le_bytes());
        wav.extend_from_slice(&1u16.to_le_bytes());
        wav.extend_from_slice(&1u16.to_le_bytes());
        wav.extend_from_slice(&(rate as u32).to_le_bytes());
        wav.extend_from_slice(&((rate * 2) as u32).to_le_bytes());
        wav.extend_from_slice(&2u16.to_le_bytes());
        wav.extend_from_slice(&16u16.to_le_bytes());
        wav.extend_from_slice(b"data");
        wav.extend_from_slice(&data_len.to_le_bytes());
        for s in &samples {
            wav.extend_from_slice(&s.to_le_bytes());
        }
        let envelope = wav_envelope(&wav).expect("16-bit WAV");
        assert_eq!(envelope.len(), 30);
        assert!(envelope[..14].iter().all(|v| *v == 0.0), "silence keeps the mouth closed");
        assert!(envelope[16..].iter().all(|v| *v > 0.8), "speech opens it");
        assert!(wav_envelope(b"not a wav").is_none());
    }

    #[test]
    fn cancellation_and_completion_release_render_slots() {
        let first = uuid::Uuid::new_v4().to_string();
        let second = uuid::Uuid::new_v4().to_string();
        let third = uuid::Uuid::new_v4().to_string();
        let flag = admit_render(&first).unwrap();
        let active = RenderRequest(first.clone());
        let _queued = RenderRequest(second.clone());
        admit_render(&second).unwrap();
        assert!(admit_render(&third).is_err());
        cancel_render(&first).unwrap();
        assert!(flag.load(std::sync::atomic::Ordering::SeqCst));
        drop(active);
        let _next = RenderRequest(third.clone());
        admit_render(&third).unwrap();
    }

    #[test]
    fn split_pocket_speech_text_respects_hermes_limit() {
        let sentence = "This is a deliberately long sentence with enough words to consume space in the Hermes pocket speech chunk budget when repeated.";
        let text = (0..24)
            .map(|index| format!("{sentence} Index {index}."))
            .collect::<Vec<_>>()
            .join(" ");
        assert!(text.chars().count() > HERMES_MAX_SPEECH_CHARS);
        let chunks = split_pocket_speech_text(&text, HERMES_MAX_SPEECH_CHARS);
        assert!(chunks.len() > 1);
        assert!(chunks.iter().all(|chunk| chunk.chars().count() <= HERMES_MAX_SPEECH_CHARS));
    }
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;
    #[test]
    fn stop_terminates_owned_work_and_prevents_late_audio_admission() {
        let generation = begin().unwrap();
        let mut pending = crate::hidden_process::command("/bin/sleep");
        pending.arg("30");
        start_child(pending, generation).unwrap();
        stop().unwrap();
        assert!(wait_child(generation).unwrap_err().contains("cancelled"));
        let directory = tempfile::tempdir().unwrap();
        let marker = directory.path().join("stale-playback");
        let mut stale = crate::hidden_process::command("/usr/bin/touch");
        stale.arg(&marker);
        assert!(start_child(stale, generation)
            .unwrap_err()
            .contains("cancelled"));
        assert!(!marker.exists());
        let current = begin().unwrap();
        start_child(crate::hidden_process::command("/usr/bin/true"), current).unwrap();
        wait_child(current).unwrap();
    }
}
