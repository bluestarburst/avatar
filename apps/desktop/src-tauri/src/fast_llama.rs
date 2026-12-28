//! Avatar's own llama.cpp engine (`avatar-llama`).
//!
//! Avatar installs a pinned official llama.cpp build, keeps its model files,
//! and runs one `llama-server` for the model a profile's route picks. The server
//! is registered with Hermes as the `avatar-llama` custom endpoint, carrying the
//! window it serves, so Hermes budgets and compacts against it.
//!
//! Settings follow the hardware. llama.cpp's own fit places weights against the
//! GPU memory that is free when the server starts, keeping `margin_mib` free for
//! other programs (at least `MIN_MARGIN_MIB`, more when the computer's GPU cap
//! reserves more). While the server runs, a governor samples GPU and system
//! memory. When another program takes the GPU, it relaunches the server once no
//! reply is running, so fit moves weights off the GPU instead of the driver
//! paging them (which stalls generation); when the memory comes back it
//! relaunches again to regain the speed.
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    fs,
    path::{Path, PathBuf},
    process::Stdio,
    sync::atomic::{AtomicU64, Ordering},
    time::{Duration, Instant},
};
use tauri::{Emitter, Manager};

pub(crate) const ENGINE_ID: &str = "avatar-llama";
pub(crate) const BUILD: &str = "b13695";
const MIB: u64 = 1 << 20;
const GIB: u64 = 1 << 30;
/// Free GPU memory fit keeps for the desktop, browsers and other programs.
/// Below about 1.5 GB a Windows desktop's own use pushes a full card into
/// shared memory, where generation slows several times over.
const MIN_MARGIN_MIB: u64 = 1536;
/// Hermes' smallest working window.
pub(crate) const MIN_WINDOW: u32 = 65_536;
/// The smallest window fit may choose for a dense model before it moves layers to the CPU.
const FIT_MIN_WINDOW: u32 = MIN_WINDOW;
/// What a model's own draft head takes on the GPU, which fit does not count
/// (Qwen4 at 128K used 1.9 GB more than the target it was given).
const DRAFT_HEAD_MIB: u64 = 2048;
const DEFAULT_PORT: u16 = 18_480;
/// The governor relaunches after this much pressure, and only while idle.
const SAMPLE_EVERY: Duration = Duration::from_secs(5);
/// Output cap per request: far above a long reply, tool call or reasoning pass.
const MAX_OUTPUT_TOKENS: u32 = 32_768;
/// Free memory under this is pressure however the launch settled.
const PRESSURE_FREE_MIB: u64 = 400;
/// Windows lets other programs spill into shared memory, so free GPU memory
/// stops falling near 800 MiB; pressure is also a drop this far below the
/// level the launch settled at, while under `PRESSURE_CEILING_MIB`.
const PRESSURE_DROP_MIB: u64 = 512;
const PRESSURE_CEILING_MIB: u64 = 1024;
/// Samples after a launch that set its settled free memory.
const SETTLE_SAMPLES: u32 = 3;
const PRESSURE_SAMPLES: u32 = 2;
const RECOVERY_SAMPLES: u32 = 36;
const RECOVERY_GAIN_MIB: u64 = 2048;
/// With "Keep the model ready" off, Strata and Avatar llama.cpp give a model's RAM and GPU
/// memory back after this long without a request. The server stays up, and the next request
/// loads the model again.
pub(crate) const IDLE_UNLOAD_SECONDS: u64 = 1800;

struct Asset {
    name: &'static str,
    sha256: &'static str,
}

const WIN_CUDA: [Asset; 2] = [
    Asset { name: "llama-b13695-bin-win-cuda-13.5-x64.zip", sha256: "8f913762fbf66af164027daace7319003333bc7b74be0144a770b9421e74e743" },
    Asset { name: "cudart-llama-bin-win-cuda-13.5-x64.zip", sha256: "c2bf4cc202bfbaaa7a0b75f5082457c3811326947bb216059b72839d844e9cba" },
];
const WIN_VULKAN: [Asset; 1] = [
    Asset { name: "llama-b13695-bin-win-vulkan-x64.zip", sha256: "02d6602653136aaa0f5602f54f1219d04e06f83e2b648ba6be9bd49a82bc34dd" },
];
const MAC_ARM: [Asset; 1] = [
    Asset { name: "llama-b13695-bin-macos-arm64.tar.gz", sha256: "6fd0731855fa752580962f6521d225b200ae16c2bb3f7cbfe92edcd3f8ad4f98" },
];
const LINUX_CUDA: [Asset; 2] = [
    Asset { name: "llama-b13695-bin-ubuntu-cuda-13.5-x64.tar.gz", sha256: "c2f10528fc7c0b9c6996c5dcba26ac50d848059274cd1ced9b6feeb2cc6bb331" },
    Asset { name: "cudart-llama-b13695-bin-ubuntu-cuda-13.5-x64.tar.gz", sha256: "1fa2f53dcd5273c894fdcb96fb19d29f431bd7a173be554e5ed2c24184ffa15e" },
];
const LINUX_VULKAN: [Asset; 1] = [
    Asset { name: "llama-b13695-bin-ubuntu-vulkan-x64.tar.gz", sha256: "5559c388e0c56ff35d1c6e4a240de6983d0360d8decf200712adde40b0298dd4" },
];

const BACKEND_FILE: &str = "AVATAR_BACKEND";

fn backend_name(cuda13: bool) -> &'static str {
    if cfg!(target_os = "macos") { "metal" } else if cuda13 { "cuda13" } else { "vulkan" }
}

/// The official build for this computer: CUDA 13 where the NVIDIA driver runs it, else Vulkan or Metal.
fn assets(cuda13: bool) -> Option<&'static [Asset]> {
    if cfg!(all(target_os = "windows", target_arch = "x86_64")) {
        Some(if cuda13 { &WIN_CUDA } else { &WIN_VULKAN })
    } else if cfg!(all(target_os = "macos", target_arch = "aarch64")) {
        Some(&MAC_ARM)
    } else if cfg!(all(target_os = "linux", target_arch = "x86_64")) {
        Some(if cuda13 { &LINUX_CUDA } else { &LINUX_VULKAN })
    } else {
        None
    }
}

pub(crate) fn root(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    app.path().app_data_dir().map(|p| p.join(ENGINE_ID)).map_err(|e| e.to_string())
}

fn release_dir(root: &Path) -> PathBuf {
    root.join("releases").join(BUILD)
}

pub(crate) fn models_dir(root: &Path) -> PathBuf {
    root.join("models")
}

const SERVER: &str = if cfg!(windows) { "llama-server.exe" } else { "llama-server" };

fn find_server(dir: &Path) -> Option<PathBuf> {
    let direct = dir.join(SERVER);
    if direct.is_file() {
        return Some(direct);
    }
    fs::read_dir(dir).ok()?.flatten().filter(|e| e.path().is_dir()).find_map(|e| find_server(&e.path()))
}

pub(crate) fn server_binary(root: &Path) -> Option<PathBuf> {
    find_server(&release_dir(root))
}

/// Any build counts: `serve` replaces one from an earlier Avatar on the next load.
fn any_build_installed(root: &Path) -> bool {
    find_server(&root.join("releases")).is_some()
}

/// NVIDIA's driver reports the newest CUDA it runs in the `nvidia-smi` banner.
fn cuda_major() -> Option<u32> {
    let output = crate::hidden_process::command("nvidia-smi").stdin(Stdio::null()).stderr(Stdio::null()).output().ok()?;
    banner_cuda_major(&String::from_utf8_lossy(&output.stdout))
}

/// The CUDA major version in `nvidia-smi`'s banner: `CUDA Version: 13.0`, or `CUDA UMD Version: 13.5` on newer drivers.
fn banner_cuda_major(banner: &str) -> Option<u32> {
    let (_, rest) = banner.split_once("CUDA Version:").or_else(|| banner.split_once("CUDA UMD Version:"))?;
    rest.split_whitespace().next()?.split('.').next()?.parse().ok()
}

static INSTALL: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

pub(crate) async fn install(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let _owner = INSTALL.lock().await;
    let root = root(app)?;
    let cuda13 = tauri::async_runtime::spawn_blocking(cuda_major).await.ok().flatten().is_some_and(|major| major >= 13);
    let backend = backend_name(cuda13);
    // An install for another backend (a driver update made CUDA usable) is replaced.
    if let Some(binary) = server_binary(&root) {
        if fs::read_to_string(release_dir(&root).join(BACKEND_FILE)).is_ok_and(|saved| saved.trim() == backend) {
            return Ok(binary);
        }
    }
    let assets = assets(cuda13).ok_or("Avatar llama.cpp runs on 64-bit Windows and Linux and on Apple silicon Macs.")?;
    fs::create_dir_all(&root).map_err(|e| e.to_string())?;
    if fs2::available_space(&root).map_err(|e| e.to_string())? < 2 * GIB {
        return Err("Free at least 2 GB of storage to install Avatar llama.cpp, then retry.".into());
    }
    let client = reqwest::Client::builder().connect_timeout(Duration::from_secs(15)).timeout(Duration::from_secs(1800))
        .build().map_err(|e| e.to_string())?;
    let stage = tempfile::Builder::new().prefix("llama-stage-").tempdir_in(&root).map_err(|e| e.to_string())?;
    for asset in assets {
        let archive = root.join(format!("{}.part", asset.name));
        let url = format!("https://github.com/ggml-org/llama.cpp/releases/download/{BUILD}/{}", asset.name);
        crate::runtime_download::fetch(&client, &archive, &url, Some(asset.sha256), 2 * GIB, &|completed, total| {
            let _ = app.emit("assistant://component-download", json!({"component": "Avatar llama.cpp", "total": total, "completed": completed}));
        }).await?;
        let (from, to) = (archive.clone(), stage.path().to_owned());
        tauri::async_runtime::spawn_blocking(move || unpack(&from, &to)).await.map_err(|e| e.to_string())??;
        let _ = fs::remove_file(&archive);
    }
    find_server(stage.path()).ok_or("The downloaded llama.cpp build has no server. Retry setup.")?;
    fs::write(stage.path().join(BACKEND_FILE), backend).map_err(|e| e.to_string())?;
    let destination = release_dir(&root);
    fs::create_dir_all(destination.parent().unwrap()).map_err(|e| e.to_string())?;
    let _ = fs::remove_dir_all(&destination);
    fs::rename(stage.keep(), &destination).map_err(|e| e.to_string())?;
    let binary = server_binary(&root).ok_or("Avatar llama.cpp did not install. Retry setup.")?;
    remove_old_builds(&root);
    Ok(binary)
}

/// A build still in use keeps its files until the next install.
fn remove_old_builds(root: &Path) {
    for entry in fs::read_dir(root.join("releases")).into_iter().flatten().flatten() {
        if entry.path() != release_dir(root) { let _ = fs::remove_dir_all(entry.path()); }
    }
}

pub(crate) fn unpack(archive: &Path, stage: &Path) -> Result<(), String> {
    // Windows ships bsdtar, which reads both the zip and the tar.gz releases.
    let tar = if cfg!(windows) {
        PathBuf::from(std::env::var_os("SystemRoot").unwrap_or_else(|| "C:\\Windows".into())).join("System32").join("tar.exe")
    } else {
        PathBuf::from("tar")
    };
    let status = crate::hidden_process::command(tar).arg("-xf").arg(archive).arg("-C").arg(stage)
        .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).status()
        .map_err(|_| "The engine archive could not be unpacked.")?;
    if status.success() { Ok(()) } else { Err("The engine archive could not be unpacked. Retry setup.".into()) }
}

/// One model file to fetch from Hugging Face into the engine's model folder.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ModelFile {
    pub repo: String,
    pub path: String,
    /// The name it is stored under, e.g. a shared n-gram table saved as a build's second file.
    pub save_as: String,
    #[serde(default)]
    pub sha256: Option<String>,
}

fn valid_name(name: &str) -> bool {
    !name.is_empty() && name.len() <= 160 && name.ends_with(".gguf")
        && name.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

fn valid_file(file: &ModelFile) -> bool {
    let repo_ok = file.repo.split('/').count() == 2 && file.repo.len() <= 120
        && file.repo.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-' | b'/'));
    let path_ok = file.path.len() <= 240 && !file.path.contains("..") && file.path.ends_with(".gguf")
        && file.path.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-' | b'/'));
    let sha_ok = file.sha256.as_ref().is_none_or(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()));
    repo_ok && path_ok && sha_ok && valid_name(&file.save_as)
}

pub(crate) async fn download(app: &tauri::AppHandle, files: Vec<ModelFile>) -> Result<Value, String> {
    if files.is_empty() || files.len() > 8 || !files.iter().all(valid_file) {
        return Err("Choose model files from Hugging Face.".into());
    }
    let dir = models_dir(&root(app)?);
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let client = reqwest::Client::builder().connect_timeout(Duration::from_secs(15)).timeout(Duration::from_secs(6 * 3600))
        .build().map_err(|e| e.to_string())?;
    for file in &files {
        let destination = dir.join(&file.save_as);
        if destination.is_file() { continue; }
        let partial = dir.join(format!("{}.part", file.save_as));
        let url = format!("https://huggingface.co/{}/resolve/main/{}", file.repo, file.path);
        let label = file.save_as.clone();
        crate::runtime_download::fetch(&client, &partial, &url, file.sha256.as_deref(), 96 * GIB, &|completed, total| {
            let _ = app.emit("assistant://component-download", json!({"component": label, "total": total, "completed": completed}));
        }).await?;
        fs::rename(&partial, &destination).map_err(|e| e.to_string())?;
        for leftover in ["download.json", "download.lock"] {
            let _ = fs::remove_file(partial.with_extension(leftover));
        }
    }
    Ok(json!({"status": "ok", "models": installed_models(&dir)}))
}

/// Vision projectors are saved as `mmproj-<model>.gguf`, so they are never
/// listed as models and are removed with theirs.
const MMPROJ_PREFIX: &str = "mmproj-";

/// The model a file in the folder belongs to: any split part, or a vision projector.
fn file_owner(name: &str) -> String {
    let name = name.strip_prefix(MMPROJ_PREFIX).unwrap_or(name);
    let stem = name.trim_end_matches(".gguf");
    stem.rsplit_once("-of-").and_then(|(head, count)| {
        let (base, index) = head.rsplit_once('-')?;
        (index.len() == 5 && count.len() == 5 && index.bytes().chain(count.bytes()).all(|b| b.is_ascii_digit())).then(|| base.to_owned())
    }).unwrap_or_else(|| stem.to_owned())
}

/// Deletes `model`'s files, stopping the server first when it serves them.
pub(crate) async fn remove(app: &tauri::AppHandle, model: &str) -> Result<Value, String> {
    if model.is_empty() || !valid_name(&format!("{model}.gguf")) { return Err("Choose an Avatar llama.cpp model.".into()); }
    let dir = models_dir(&root(app)?);
    let files: Vec<PathBuf> = fs::read_dir(&dir).map_err(|e| e.to_string())?.flatten()
        .filter_map(|e| e.file_name().into_string().ok())
        .filter(|n| (n.ends_with(".gguf") || n.ends_with(".gguf.part")) && file_owner(n.trim_end_matches(".part")) == model)
        .map(|n| dir.join(n)).collect();
    if files.is_empty() { return Err(format!("{model} is not downloaded to Avatar llama.cpp.")); }
    let serving = RUNNING.lock().await.as_ref().is_some_and(|running| model_id(&running.request.file) == model);
    if serving { stop(app).await; }
    for file in files { fs::remove_file(&file).map_err(|e| format!("Could not remove {}: {e}", file.display()))?; }
    note("removed", model.to_owned());
    Ok(json!({"status": "ok", "models": installed_models(&dir)}))
}

/// A split GGUF's first part, `name-00001-of-00003.gguf`, and its part count.
fn split_parts(name: &str) -> Option<(&str, u32)> {
    let stem = name.strip_suffix(".gguf")?;
    let (head, count) = stem.rsplit_once("-of-")?;
    let (base, index) = head.rsplit_once('-')?;
    (index.len() == 5 && count.len() == 5 && index.parse::<u32>().ok()? == 1).then_some((base, count.parse().ok()?))
}

/// The model a served file answers to: its name without the split suffix.
pub(crate) fn model_id(name: &str) -> String {
    split_parts(name).map(|(base, _)| base.to_owned()).unwrap_or_else(|| name.trim_end_matches(".gguf").to_owned())
}

/// Complete models in the folder: single files and splits whose every part is there.
pub(crate) fn installed_models(dir: &Path) -> Vec<Value> {
    let Ok(entries) = fs::read_dir(dir) else { return Vec::new() };
    // Vision projectors are companions of a model, not models.
    let names: Vec<String> = entries.flatten().filter_map(|e| e.file_name().into_string().ok())
        .filter(|n| valid_name(n) && !n.starts_with(MMPROJ_PREFIX)).collect();
    let mut models: Vec<Value> = names.iter().filter_map(|name| {
        let parts: Vec<String> = match split_parts(name) {
            Some((base, count)) => (1..=count).map(|i| format!("{base}-{i:05}-of-{count:05}.gguf")).collect(),
            None if name.contains("-of-") => return None,
            None => vec![name.clone()],
        };
        let bytes = parts.iter().map(|p| fs::metadata(dir.join(p)).ok().map(|m| m.len())).sum::<Option<u64>>()?;
        Some(json!({"file": name, "model": model_id(name), "bytes": bytes}))
    }).collect();
    models.sort_by(|a, b| a["model"].as_str().cmp(&b["model"].as_str()));
    models
}

/// How a profile's route asks for a model. Model-specific choices come from
/// Avatar's curated catalog; memory-dependent ones are made here.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ServeRequest {
    /// File name of the model (first part of a split) in the model folder.
    pub file: String,
    /// The largest window to serve. Smaller is used only when the model cannot load at it.
    pub window: u32,
    /// `mtp` uses the model's own draft head; `dflash2` uses `draft`.
    #[serde(default)]
    pub spec: Option<String>,
    #[serde(default)]
    pub draft: Option<String>,
    #[serde(default)]
    pub draft_max: Option<u8>,
    /// Read lookup-table tensors (Qwen4's n-gram table) from disk on demand.
    #[serde(default)]
    pub lazy: bool,
    /// Dense models: let fit pick the largest window that stays on the GPU, at
    /// least `fit_min`, instead of moving layers to the CPU. `window` is then the
    /// target the KV cache type is chosen for. Without a graphics card there is
    /// nothing to fit, so `window` is served as asked and RAM stays free.
    #[serde(default)]
    pub fit_window: bool,
    /// KV cache type; unset means q8_0, or for `fit_window` q8_0 unless only q4_0 reaches `window`.
    #[serde(default)]
    pub kv: Option<String>,
    /// Vision projector file (`mmproj-…`) for image input.
    #[serde(default)]
    pub mmproj: Option<String>,
    /// The model's recommended sampling, used when a request does not set it.
    #[serde(default)]
    pub sampling: Option<Sampling>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Sampling {
    pub temperature: f32,
    pub top_p: f32,
    pub top_k: u32,
    pub min_p: f32,
}

impl Eq for Sampling {}

impl Sampling {
    pub(crate) fn valid(&self) -> bool {
        (0.0..=2.0).contains(&self.temperature) && (0.0..=1.0).contains(&self.top_p)
            && self.top_k <= 1000 && (0.0..=1.0).contains(&self.min_p)
    }
}

/// The llama-server arguments for a request on this computer.
/// `window` None lets fit choose the window, no smaller than `FIT_MIN_WINDOW`.
pub(crate) fn launch_args(request: &ServeRequest, models: &Path, window: Option<u32>, kv: &str, margin_mib: u64, port: u16, shares_cpu: bool, keep_ready: bool) -> Vec<String> {
    let mut args: Vec<String> = vec![
        "-m".into(), models.join(&request.file).to_string_lossy().into_owned(),
        "--alias".into(), model_id(&request.file),
        "--host".into(), "127.0.0.1".into(), "--port".into(), port.to_string(),
    ];
    match window {
        Some(window) => args.extend(["-c".into(), window.to_string()]),
        None => args.extend(["--fit-ctx".into(), FIT_MIN_WINDOW.to_string()]),
    }
    args.extend([
        // Two slots share one KV pool, so a teammate or Hermes' background review runs beside
        // the conversation instead of queuing behind it, and each keeps its prompt cache warm.
        // Saving idle slots to the RAM cache stalled streams; with two slots it rarely pays.
        "-np".into(), "2".into(), "--kv-unified".into(), "--no-cache-idle-slots".into(),
        // Hermes sends no max_tokens. Without a cap a looping thinking model holds a slot
        // until the window fills (one background review reached 92,826 tokens).
        "--n-predict".into(), MAX_OUTPUT_TOKENS.to_string(),
        "-fa".into(), "on".into(), "-ctk".into(), kv.into(), "-ctv".into(), kv.into(),
        "-b".into(), "4096".into(), "-ub".into(), "2048".into(),
        "--fit".into(), "on".into(), "--fit-target".into(), margin_mib.to_string(),
        "--jinja".into(), "--no-webui".into(),
    ]);
    // Without a graphics card the model runs on the processor, or shares memory and
    // power with every app. Low priority lets the app in front go first.
    if shares_cpu {
        args.extend(["--prio".into(), "-1".into()]);
    }
    if !keep_ready {
        args.extend(["--sleep-idle-seconds".into(), IDLE_UNLOAD_SECONDS.to_string()]);
    }
    if request.lazy {
        args.extend(["--lazy-mode".into(), "on".into()]);
    }
    // The projector stays on the CPU: on the GPU it takes memory fit would give
    // to experts or the window (Qwen4 at 212K: 43 instead of 60 tok/s), and an
    // image encodes on the CPU in a second or two.
    if let Some(mmproj) = &request.mmproj {
        args.extend(["--mmproj".into(), models.join(mmproj).to_string_lossy().into_owned(), "--no-mmproj-offload".into()]);
    }
    if let Some(sampling) = &request.sampling {
        args.extend(["--temp".into(), sampling.temperature.to_string(), "--top-p".into(), sampling.top_p.to_string(),
            "--top-k".into(), sampling.top_k.to_string(), "--min-p".into(), sampling.min_p.to_string()]);
    }
    let draft_max = request.draft_max.unwrap_or(3).clamp(1, 8).to_string();
    match (request.spec.as_deref(), request.draft.as_ref()) {
        (Some("mtp"), _) => args.extend(["--spec-type".into(), "draft-mtp".into(), "--spec-draft-n-max".into(), draft_max,
            "--backend-sampling".into(), "--spec-draft-backend-sampling".into()]),
        (Some("dflash2"), Some(draft)) => args.extend(["-md".into(), models.join(draft).to_string_lossy().into_owned(),
            "--spec-type".into(), "draft-dflash2".into(), "--spec-draft-n-max".into(), draft_max]),
        _ => {}
    }
    args
}

/// Free GPU memory to keep: the computer's GPU cap, never under the desktop minimum.
pub(crate) fn margin_mib(total_bytes: Option<u64>, cap_percent: u8) -> u64 {
    let reserved = total_bytes.map(|total| crate::vram_budget::fit_target_mib(crate::vram_budget::reserved_bytes(total, cap_percent))).unwrap_or(0);
    reserved.max(MIN_MARGIN_MIB)
}

/// The windows to try, largest first, halving down to Hermes' minimum.
pub(crate) fn window_ladder(target: u32) -> Vec<u32> {
    let mut ladder = vec![target.max(MIN_WINDOW)];
    while *ladder.last().unwrap() / 2 >= MIN_WINDOW {
        ladder.push(ladder.last().unwrap() / 2);
    }
    ladder
}

#[derive(Clone, Copy, Debug, Default)]
pub(crate) struct Gpu {
    pub(crate) total_mib: u64,
    used_mib: u64,
}

/// The first NVIDIA GPU's memory, as the driver reports it.
pub(crate) fn nvidia_memory() -> Option<Gpu> {
    let output = crate::hidden_process::command("nvidia-smi").args(["--query-gpu=memory.total,memory.used", "--format=csv,noheader,nounits"])
        .stdin(Stdio::null()).stderr(Stdio::null()).output().ok().filter(|o| o.status.success())?;
    let text = String::from_utf8_lossy(&output.stdout);
    let mut fields = text.lines().next()?.split(',').map(|f| f.trim().parse::<u64>().ok());
    Some(Gpu { total_mib: fields.next()??, used_mib: fields.next()?? })
}

/// That GPU's size. It does not change while the app runs, so the driver is asked until it answers once.
pub(crate) fn nvidia_total_mib() -> Option<u64> {
    static TOTAL: std::sync::Mutex<Option<u64>> = std::sync::Mutex::new(None);
    let mut total = TOTAL.lock().unwrap_or_else(|e| e.into_inner());
    if total.is_none() { *total = nvidia_memory().map(|gpu| gpu.total_mib); }
    *total
}

/// What the shared catalog sizes a model against: `LocalHardware` in localModelFamilies.ts.
fn memory_hardware() -> Value {
    let gpu = nvidia_total_mib();
    let kind = if gpu.is_some() { "dedicated" } else if cfg!(all(target_os = "macos", target_arch = "aarch64")) { "unified" } else { "host" };
    json!({"memoryKind": kind, "gpuMemoryBytes": gpu.map(|mib| mib * MIB), "totalMemoryBytes": crate::llm_backend::system_memory_bytes()})
}

struct Running {
    child: std::process::Child,
    request: ServeRequest,
    port: u16,
    window: u32,
    kv: String,
    margin_mib: u64,
    /// Free GPU memory when this launch began, before the model loaded.
    free_at_launch_mib: Option<u64>,
    vram_percent: u8,
    keep_ready: bool,
    started: Instant,
    generation: u64,
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct GovernorNote {
    action: String,
    reason: String,
    at_unix: u64,
}

static RUNNING: tokio::sync::Mutex<Option<Running>> = tokio::sync::Mutex::const_new(None);
/// Read the live child rather than caching its port at app startup.
pub(crate) async fn inference_target() -> Option<(String, u16, u32)> {
    let mut slot = RUNNING.try_lock().ok()?;
    let running = slot.as_mut()?;
    if running.child.try_wait().ok()?.is_some() { return None; }
    Some((model_id(&running.request.file), running.port, running.window))
}

static GENERATION: AtomicU64 = AtomicU64::new(0);
static LAST_NOTE: std::sync::Mutex<Option<GovernorNote>> = std::sync::Mutex::new(None);
static LAST_ERROR: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);

fn note(action: &str, reason: impl Into<String>) {
    let at_unix = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    *LAST_NOTE.lock().unwrap() = Some(GovernorNote { action: action.into(), reason: reason.into(), at_unix });
}

fn log_path(root: &Path) -> PathBuf {
    root.join("logs").join("llama-server.log")
}

/// The request the app serves again when it starts; removed by `stop`.
fn wanted_path(root: &Path) -> PathBuf {
    root.join("serve.json")
}

fn remember(app: &tauri::AppHandle, request: Option<&ServeRequest>) {
    let Ok(root) = root(app) else { return };
    let path = wanted_path(&root);
    match request {
        Some(request) => { let _ = fs::write(&path, serde_json::to_vec(request).unwrap_or_default()); }
        None => { let _ = fs::remove_file(&path); }
    }
}

/// The request this engine serves, or would serve again at launch.
pub(crate) fn wanted(app: &tauri::AppHandle) -> Option<ServeRequest> {
    serde_json::from_slice(&fs::read(wanted_path(&root(app).ok()?)).ok()?).ok()
}

/// Serves the last requested model again after the app starts.
pub(crate) async fn resume(app: &tauri::AppHandle) {
    let Some(request) = wanted(app) else { return };
    if let Err(error) = serve(app, request).await {
        eprintln!("[avatar-llama] resume failed: {error}");
    }
}

/// Serves the wanted model again if it stopped because it could not load, now that a limit changed.
pub(crate) fn revive(app: &tauri::AppHandle) {
    if wanted(app).is_some() && RUNNING.try_lock().is_ok_and(|slot| slot.is_none()) {
        let app = app.clone();
        tauri::async_runtime::spawn(async move { resume(&app).await });
    }
}

/// Whether the engine runs with this GPU cap, or is not wanted.
pub(crate) fn applied(app: &tauri::AppHandle, vram_percent: u8) -> bool {
    RUNNING.try_lock().is_ok_and(|slot| match slot.as_ref() {
        Some(running) => running.vram_percent == vram_percent,
        None => wanted(app).is_none(),
    })
}

pub(crate) fn free_port(preferred: u16) -> u16 {
    if std::net::TcpListener::bind(("127.0.0.1", preferred)).is_ok() {
        return preferred;
    }
    std::net::TcpListener::bind(("127.0.0.1", 0)).ok().and_then(|l| l.local_addr().ok()).map(|a| a.port()).unwrap_or(preferred)
}

pub(crate) fn client() -> reqwest::Client {
    reqwest::Client::builder().no_proxy().timeout(Duration::from_secs(5)).build().expect("http client")
}

async fn healthy(port: u16) -> bool {
    client().get(format!("http://127.0.0.1:{port}/health")).send().await.is_ok_and(|r| r.status().is_success())
}

pub(crate) fn keep_ready(app: &tauri::AppHandle) -> bool {
    crate::ollama_residency::state(app).is_ok_and(|state| state.keep_model_ready)
}

/// Whether the server unloaded its idle model. Reading `/slots` would load it again; `/props` does not.
async fn asleep(port: u16) -> bool {
    let Ok(response) = client().get(format!("http://127.0.0.1:{port}/props")).send().await else { return false };
    response.json::<Value>().await.is_ok_and(|props| props["is_sleeping"] == true)
}

/// The window the server holds, from its one slot.
async fn served_window(port: u16) -> Option<u32> {
    let slots = client().get(format!("http://127.0.0.1:{port}/slots")).send().await.ok()?.json::<Value>().await.ok()?;
    slots.as_array()?.first()?["n_ctx"].as_u64().and_then(|n| u32::try_from(n).ok())
}

/// True while the server is generating or reading a prompt.
async fn busy(port: u16) -> bool {
    let Ok(response) = client().get(format!("http://127.0.0.1:{port}/slots")).send().await else { return false };
    let Ok(slots) = response.json::<Value>().await else { return false };
    slots.as_array().is_some_and(|slots| slots.iter().any(|slot| slot["is_processing"] == true))
}

fn tail(path: &Path) -> String {
    let text = fs::read_to_string(path).unwrap_or_default();
    let lines: Vec<&str> = text.lines().rev().take(12).collect();
    lines.into_iter().rev().collect::<Vec<_>>().join("\n")
}

pub(crate) fn out_of_memory(log: &str) -> bool {
    let log = log.to_ascii_lowercase();
    ["out of memory", "failed to allocate", "unable to allocate", "failed to fit", "cudamalloc failed", "insufficient memory"]
        .iter().any(|needle| log.contains(needle))
}

/// Starts the server for `request` at the largest window that loads, and returns its state.
async fn launch(app: &tauri::AppHandle, request: &ServeRequest) -> Result<Running, String> {
    let root = root(app)?;
    let binary = server_binary(&root).ok_or("Avatar llama.cpp is not installed yet.")?;
    let models = models_dir(&root);
    if !valid_name(&request.file) || !models.join(&request.file).is_file() {
        return Err("This model is not downloaded to Avatar llama.cpp yet.".into());
    }
    if let Some(draft) = &request.draft {
        if !valid_name(draft) || !models.join(draft).is_file() {
            return Err("This model's draft is not downloaded yet.".into());
        }
    }
    if let Some(mmproj) = &request.mmproj {
        if !valid_name(mmproj) || !mmproj.starts_with(MMPROJ_PREFIX) || !models.join(mmproj).is_file() {
            return Err("This model's image support is not downloaded yet.".into());
        }
    }
    if request.kv.as_deref().is_some_and(|kv| !matches!(kv, "f16" | "q8_0" | "q4_0")) {
        return Err("Invalid KV cache type.".into());
    }
    if request.sampling.as_ref().is_some_and(|sampling| !sampling.valid()) {
        return Err("Invalid sampling settings.".into());
    }
    let hardware = tauri::async_runtime::spawn_blocking(nvidia_memory).await.ok().flatten();
    let budget = crate::vram_budget::read_percent(&crate::vram_budget::settings_path(app)?);
    let draft_head = if request.spec.as_deref() == Some("mtp") { DRAFT_HEAD_MIB } else { 0 };
    let margin = margin_mib(hardware.map(|g| g.total_mib * MIB), budget) + draft_head;
    let shares_cpu = hardware.is_none();
    let keep_ready = keep_ready(app);
    let log = log_path(&root);
    fs::create_dir_all(log.parent().unwrap()).map_err(|e| e.to_string())?;
    let mut last_error = String::new();
    let fixed_kv = request.kv.clone().unwrap_or_else(|| "q8_0".into());
    let attempts: Vec<(Option<u32>, String)> = if request.fit_window && !shares_cpu {
        match &request.kv {
            Some(kv) => vec![(None, kv.clone())],
            None => vec![(None, "q8_0".into()), (None, "q4_0".into())],
        }
    } else {
        window_ladder(request.window).into_iter().map(|window| (Some(window), fixed_kv.clone())).collect()
    };
    let last = attempts.len() - 1;
    for (index, (window, kv)) in attempts.into_iter().enumerate() {
        let port = free_port(DEFAULT_PORT);
        let free_at_launch_mib = tauri::async_runtime::spawn_blocking(nvidia_memory).await.ok().flatten()
            .map(|g| g.total_mib.saturating_sub(g.used_mib));
        let output = fs::File::create(&log).map_err(|e| e.to_string())?;
        let mut child = crate::hidden_process::command(&binary)
            .args(launch_args(request, &models, window, &kv, margin, port, shares_cpu, keep_ready))
            .current_dir(binary.parent().unwrap())
            .stdin(Stdio::null()).stdout(output.try_clone().map_err(|e| e.to_string())?).stderr(output)
            .spawn().map_err(|e| format!("Avatar llama.cpp could not start: {e}"))?;
        let deadline = Instant::now() + Duration::from_secs(300);
        let mut exited = false;
        let mut short = false;
        while Instant::now() < deadline {
            if healthy(port).await {
                let served = match window { Some(window) => Some(window), None => served_window(port).await };
                // A dense model whose q8_0 cache leaves less than the target window tries q4_0.
                if window.is_none() && index < last && served.is_none_or(|served| served < request.window) {
                    note("smaller-cache", format!("{kv} KV leaves {} tokens", served.unwrap_or(0)));
                    short = true;
                    break;
                }
                if served.is_some_and(|tokens| tokens < MIN_WINDOW) {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err("Avatar llama.cpp could not fit the 64K context required by Hermes.".into());
                }
                let generation = GENERATION.fetch_add(1, Ordering::SeqCst) + 1;
                return Ok(Running { child, request: request.clone(), port, window: served.unwrap_or(FIT_MIN_WINDOW), kv,
                    margin_mib: margin, free_at_launch_mib, vram_percent: budget, keep_ready, started: Instant::now(), generation });
            }
            if child.try_wait().ok().flatten().is_some() { exited = true; break; }
            tokio::time::sleep(Duration::from_millis(500)).await;
        }
        if !exited { let _ = child.kill(); let _ = child.wait(); }
        if short { continue; }
        last_error = tail(&log);
        if !out_of_memory(&last_error) { break; }
        note("smaller-window", format!("{} tokens did not fit", window.unwrap_or(FIT_MIN_WINDOW)));
    }
    Err(format!("Avatar llama.cpp could not load the model. {}", last_error.lines().last().unwrap_or("")))
}

async fn register(app: &tauri::AppHandle, running: &Running) -> Result<(), String> {
    let result = crate::hermes_backend::management_request(app, "POST".into(), "/assistant/models/control".into(), None,
        Some(json!({"operation": "avatar_llama_register", "baseUrl": format!("http://127.0.0.1:{}/v1", running.port),
            "model": model_id(&running.request.file), "contextTokens": running.window,
            "vision": running.request.mmproj.is_some()})), None).await?;
    if result["status"] == "ok" { Ok(()) } else {
        Err(result["reason"].as_str().unwrap_or("Hermes did not accept Avatar llama.cpp.").to_owned())
    }
}

fn stop_child(running: &mut Running) {
    let _ = running.child.kill();
    let _ = running.child.wait();
}

/// Serves `request`, reusing the running server when it already serves it.
/// Strata stops first: one engine holds the GPU at a time.
pub(crate) async fn serve(app: &tauri::AppHandle, request: ServeRequest) -> Result<Value, String> {
    let _switch = crate::strata_engine::SWITCH.lock().await;
    let root = root(app)?;
    if !valid_name(&request.file) || !models_dir(&root).join(&request.file).is_file() {
        return Err("This model is not downloaded to Avatar llama.cpp yet.".into());
    }
    // A model downloaded by an earlier Avatar moves to this release's build.
    if server_binary(&root).is_none() {
        if let Err(error) = install(app).await { *LAST_ERROR.lock().unwrap() = Some(error.clone()); return Err(error); }
    }
    crate::strata_engine::stop(app).await;
    let mut slot = RUNNING.lock().await;
    if let Some(running) = slot.as_mut() {
        let alive = running.child.try_wait().ok().flatten().is_none();
        if alive && running.request == request && healthy(running.port).await {
            register(app, running).await?;
            return Ok(running_status(running));
        }
        stop_child(running);
        *slot = None;
    }
    let running = match launch(app, &request).await {
        Ok(running) => running,
        Err(error) => { *LAST_ERROR.lock().unwrap() = Some(error.clone()); return Err(error); }
    };
    *LAST_ERROR.lock().unwrap() = None;
    remember(app, Some(&request));
    note("started", format!("{} at {} tokens", model_id(&request.file), running.window));
    register(app, &running).await?;
    let status = running_status(&running);
    let generation = running.generation;
    *slot = Some(running);
    drop(slot);
    let app = app.clone();
    tauri::async_runtime::spawn(async move { govern(app, generation).await });
    Ok(status)
}

pub(crate) async fn stop(app: &tauri::AppHandle) -> Value {
    remember(app, None);
    if let Some(mut running) = RUNNING.lock().await.take() {
        stop_child(&mut running);
        note("stopped", "stopped on request");
    }
    json!({"status": "ok"})
}

fn running_status(running: &Running) -> Value {
    json!({
        "state": "ready", "endpoint": format!("http://127.0.0.1:{}/v1", running.port),
        "model": model_id(&running.request.file), "file": running.request.file, "contextTokens": running.window, "kvCache": running.kv,
        "marginMiB": running.margin_mib, "freeAtLaunchMiB": running.free_at_launch_mib,
        "uptimeSeconds": running.started.elapsed().as_secs(), "spec": running.request.spec,
    })
}

pub(crate) async fn status(app: &tauri::AppHandle) -> Result<Value, String> {
    let root = root(app)?;
    let installed = any_build_installed(&root);
    // A launch holds the slot while the model loads; report it rather than wait.
    let server = match RUNNING.try_lock() {
        Err(_) => json!({"state": "starting"}),
        Ok(mut slot) => {
            let alive = slot.as_mut().map(|running| running.child.try_wait().ok().flatten().is_none());
            match (alive, slot.as_ref()) {
                (Some(true), Some(running)) => running_status(running),
                (Some(false), _) => { *slot = None; json!({"state": "stopped"}) }
                _ => json!({"state": if installed { "stopped" } else { "not-installed" }}),
            }
        }
    };
    Ok(json!({
        "status": "ok", "engineId": ENGINE_ID, "build": BUILD, "installed": installed, "server": server,
        "hardware": tauri::async_runtime::spawn_blocking(memory_hardware).await.map_err(|e| e.to_string())?,
        "models": installed_models(&models_dir(&root)), "governor": *LAST_NOTE.lock().unwrap(),
        "error": *LAST_ERROR.lock().unwrap(),
    }))
}

/// Watches memory while a launch runs and replaces it when memory changes or it
/// stops; follows each replacement, and exits when the launch is stopped or a
/// new serve replaces it.
async fn govern(app: tauri::AppHandle, mut generation: u64) {
    let mut pressure = 0u32;
    let mut roomy = 0u32;
    let (mut settle, mut settled) = (0u32, 0u64);
    let mut crashes: Vec<Instant> = Vec::new();
    loop {
        tokio::time::sleep(SAMPLE_EVERY).await;
        let (port, request, margin, vram_percent, kept_ready, exited) = {
            let mut slot = RUNNING.lock().await;
            let Some(running) = slot.as_mut().filter(|r| r.generation == generation) else { return };
            let exited = running.child.try_wait().ok().flatten().is_some();
            (running.port, running.request.clone(), running.margin_mib, running.vram_percent, running.keep_ready, exited)
        };
        let sleeping = !exited && asleep(port).await;
        let action = if exited {
            crashes.retain(|at| at.elapsed() < Duration::from_secs(600));
            crashes.push(Instant::now());
            if crashes.len() > 2 {
                note("gave-up", "the server stopped three times in ten minutes");
                *LAST_ERROR.lock().unwrap() = Some("Avatar llama.cpp keeps stopping. Open its log in Settings.".into());
                let mut slot = RUNNING.lock().await;
                if slot.as_ref().is_some_and(|r| r.generation == generation) { slot.take(); }
                return;
            }
            ("restart", "the server stopped".to_owned())
        } else if kept_ready != keep_ready(&app) {
            ("setting", "\"Keep the model ready\" changed".to_owned())
        } else if vram_percent != crate::vram_budget::percent(&app) {
            ("setting", "the GPU memory cap changed".to_owned())
        } else if sleeping {
            // The memory an unloaded model gave back is not room for a larger launch.
            (pressure, roomy) = (0, 0);
            continue;
        } else {
            let Some(gpu) = tauri::async_runtime::spawn_blocking(nvidia_memory).await.ok().flatten() else { continue };
            let free = gpu.total_mib.saturating_sub(gpu.used_mib);
            if settle < SETTLE_SAMPLES {
                settle += 1;
                settled = settled.max(free);
                continue;
            }
            pressure = if under_pressure(free, settled) { pressure + 1 } else { 0 };
            // Another program that held memory when this launch settled has let go of it.
            let regained = free >= settled + RECOVERY_GAIN_MIB && free > margin + RECOVERY_GAIN_MIB;
            roomy = if regained { roomy + 1 } else { 0 };
            if pressure >= PRESSURE_SAMPLES {
                ("scale-down", format!("another program left {free} MiB of GPU memory free"))
            } else if roomy >= RECOVERY_SAMPLES {
                ("scale-up", format!("{free} MiB of GPU memory is free again"))
            } else {
                continue;
            }
        };
        if !exited && !sleeping && busy(port).await { continue; }
        note(action.0, action.1);
        pressure = 0;
        roomy = 0;
        (settle, settled) = (0, 0);
        match relaunch(&app, generation, &request).await {
            Some(next) => generation = next,
            None => return,
        }
    }
}

fn under_pressure(free_mib: u64, settled_mib: u64) -> bool {
    free_mib < PRESSURE_FREE_MIB || (free_mib < PRESSURE_CEILING_MIB && free_mib + PRESSURE_DROP_MIB <= settled_mib)
}

/// Replaces the launch `generation` with a fresh one for the same request, and
/// returns the new generation; None when it was replaced meanwhile or failed.
async fn relaunch(app: &tauri::AppHandle, generation: u64, request: &ServeRequest) -> Option<u64> {
    let mut slot = RUNNING.lock().await;
    let mut old = slot.take_if(|r| r.generation == generation)?;
    stop_child(&mut old);
    match launch(app, request).await {
        Ok(running) => {
            let next = running.generation;
            if let Err(error) = register(app, &running).await { note("register-failed", error); }
            *slot = Some(running);
            Some(next)
        }
        Err(error) => {
            note("failed", error.clone());
            *LAST_ERROR.lock().unwrap() = Some(error);
            None
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request() -> ServeRequest {
        ServeRequest { file: "Qwen4-35B-A3B-GSQ-RCO-IQ3_XXS-00001-of-00002.gguf".into(), window: 262_144,
            spec: Some("mtp".into()), draft: None, draft_max: Some(2), lazy: true, fit_window: false, kv: None,
            mmproj: Some("mmproj-Qwen4-35B-A3B-GSQ-RCO-IQ3_XXS.gguf".into()),
            sampling: Some(Sampling { temperature: 1.0, top_p: 0.95, top_k: 20, min_p: 0.0 }) }
    }

    #[test]
    fn split_models_answer_to_their_base_name() {
        assert_eq!(model_id("Qwen4-35B-A3B-GSQ-RCO-IQ3_XXS-00001-of-00002.gguf"), "Qwen4-35B-A3B-GSQ-RCO-IQ3_XXS");
        assert_eq!(model_id("gemma-4-12b-Q4_K_M.gguf"), "gemma-4-12b-Q4_K_M");
        assert_eq!(split_parts("m-00002-of-00002.gguf"), None);
    }

    #[test]
    fn every_part_and_projector_belongs_to_its_model() {
        assert_eq!(file_owner("Qwen4-35B-A3B-GSQ-RCO-IQ3_XXS-00002-of-00002.gguf"), "Qwen4-35B-A3B-GSQ-RCO-IQ3_XXS");
        assert_eq!(file_owner("mmproj-Qwen3.8-27B-UD-Q4_K_M.gguf"), "Qwen3.8-27B-UD-Q4_K_M");
        assert_eq!(file_owner("gemma-4-12b-it-qat-q4_0.gguf"), "gemma-4-12b-it-qat-q4_0");
    }

    #[test]
    fn a_build_from_an_earlier_avatar_still_counts_as_installed() {
        let root = tempfile::tempdir().unwrap();
        assert!(!any_build_installed(root.path()));
        let old = root.path().join("releases").join("b1");
        fs::create_dir_all(&old).unwrap();
        fs::write(old.join(SERVER), b"server").unwrap();
        assert!(any_build_installed(root.path()));
        assert!(server_binary(root.path()).is_none(), "the next load installs this release's build");
    }

    #[test]
    fn only_complete_models_are_installed() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("a-00001-of-00002.gguf"), b"12").unwrap();
        fs::write(dir.path().join("b-00001-of-00002.gguf"), b"1").unwrap();
        fs::write(dir.path().join("b-00002-of-00002.gguf"), b"234").unwrap();
        fs::write(dir.path().join("c.gguf"), b"1").unwrap();
        fs::write(dir.path().join("d.gguf.part"), b"1").unwrap();
        fs::write(dir.path().join("mmproj-c.gguf"), b"1").unwrap();
        let models = installed_models(dir.path());
        assert_eq!(models, vec![json!({"file": "b-00001-of-00002.gguf", "model": "b", "bytes": 4}),
            json!({"file": "c.gguf", "model": "c", "bytes": 1})]);
    }

    #[test]
    fn launch_uses_two_shared_slots_fit_and_the_models_draft() {
        let args = launch_args(&request(), Path::new("/m"), Some(262_144), "q8_0", 2456, 18480, false, true).join(" ");
        assert!(!args.contains("--prio") && !args.contains("--sleep-idle-seconds"), "{args}");
        let released = launch_args(&request(), Path::new("/m"), Some(65_536), "q8_0", 1536, 1, false, false).join(" ");
        assert!(released.contains("--sleep-idle-seconds 1800"), "{released}");
        assert!(launch_args(&request(), Path::new("/m"), Some(65_536), "q8_0", 1536, 1, true, true).join(" ").contains("--prio -1"));
        assert!(args.contains("-c 262144 -np 2 --kv-unified --no-cache-idle-slots --n-predict 32768"), "{args}");
        assert!(args.contains("--fit on --fit-target 2456"), "{args}");
        assert!(args.contains("-b 4096 -ub 2048"), "{args}");
        assert!(args.contains("--lazy-mode on"), "{args}");
        assert!(args.contains("--spec-type draft-mtp --spec-draft-n-max 2"), "{args}");
        assert!(args.contains("--alias Qwen4-35B-A3B-GSQ-RCO-IQ3_XXS"), "{args}");
        assert!(args.contains("mmproj-Qwen4-35B-A3B-GSQ-RCO-IQ3_XXS.gguf --no-mmproj-offload"), "{args}");
        assert!(args.contains("--temp 1 --top-p 0.95 --top-k 20 --min-p 0"), "{args}");
        let dflash = ServeRequest { spec: Some("dflash2".into()), draft: Some("d.gguf".into()), draft_max: None, lazy: false, ..request() };
        let args = launch_args(&dflash, Path::new("/m"), Some(131_072), "q8_0", 1536, 18480, false, true).join(" ");
        assert!(args.contains("--spec-type draft-dflash2 --spec-draft-n-max 3"), "{args}");
        assert!(!args.contains("lazy-mode"), "{args}");
        let missing_draft = ServeRequest { draft: None, ..dflash };
        assert!(!launch_args(&missing_draft, Path::new("/m"), Some(131_072), "q8_0", 1536, 1, false, true).join(" ").contains("spec-type"));
        // A dense model leaves the window to fit and may use a q4_0 cache.
        let dense = launch_args(&ServeRequest { fit_window: true, ..request() }, Path::new("/m"), None, "q4_0", 2456, 1, false, true).join(" ");
        assert!(dense.contains("--fit-ctx 65536") && !dense.contains(" -c "), "{dense}");
        assert!(dense.contains("-ctk q4_0 -ctv q4_0"), "{dense}");
    }

    #[test]
    fn margin_keeps_the_gpu_cap_and_never_less_than_the_desktop_minimum() {
        let card = 24_564 * MIB;
        assert_eq!(margin_mib(Some(card), 90), 2456);
        assert_eq!(margin_mib(Some(card), 95), MIN_MARGIN_MIB);
        assert_eq!(margin_mib(None, 75), MIN_MARGIN_MIB);
    }

    #[test]
    fn windows_halve_down_to_hermes_minimum() {
        assert_eq!(window_ladder(262_144), vec![262_144, 131_072, 65_536]);
        assert_eq!(window_ladder(4096), vec![65_536]);
    }

    #[test]
    fn model_files_stay_on_hugging_face_names() {
        let ok = ModelFile { repo: "ISTA-DASLab/Qwen4-35B-A3B-GSQ-RCO-GGUF".into(), path: "ngram/Qwen4-35B-A3B-ngram-Q8_0.gguf".into(),
            save_as: "Qwen4-35B-A3B-GSQ-RCO-IQ3_XXS-00002-of-00002.gguf".into(), sha256: None };
        assert!(valid_file(&ok));
        assert!(!valid_file(&ModelFile { path: "../x.gguf".into(), ..ok.clone() }));
        assert!(!valid_file(&ModelFile { save_as: "a/b.gguf".into(), ..ok.clone() }));
        assert!(!valid_file(&ModelFile { repo: "a/b/c".into(), ..ok }));
    }

    #[test]
    fn cuda_version_is_read_from_old_and_new_driver_banners() {
        assert_eq!(banner_cuda_major("| NVIDIA-SMI 580.95   Driver Version: 580.95   CUDA Version: 13.0     |"), Some(13));
        assert_eq!(banner_cuda_major("| NVIDIA-SMI 621.24    KMD Version: 621.24    CUDA UMD Version: 13.5     |"), Some(13));
        assert_eq!(banner_cuda_major("| NVIDIA-SMI 550.54   Driver Version: 550.54   CUDA Version: 12.4 |"), Some(12));
        assert_eq!(banner_cuda_major("no gpu"), None);
    }

    #[test]
    fn pressure_is_a_drop_below_the_settled_level_or_nearly_nothing_free() {
        // Observed on an RTX 4090: 256K settles near 1.8 GB free; another model drives it to about 790 MiB.
        assert!(under_pressure(789, 1_800));
        assert!(!under_pressure(1_500, 1_800));
        // A launch that settles low is not pressure by itself.
        assert!(!under_pressure(780, 800));
        assert!(under_pressure(300, 800));
    }

    #[test]
    fn memory_failures_are_recognized() {
        assert!(out_of_memory("ggml_backend_cuda_buffer_type_alloc_buffer: allocating 9000 MiB on device 0: cudaMalloc failed: out of memory"));
        assert!(!out_of_memory("error: invalid argument: --bogus"));
    }
}
