//! Strata (`strata`), run by Avatar: the default local engine on NVIDIA PCs.
//!
//! Avatar installs a pinned official Strata Control package in its own folder,
//! asks Strata's installer for one of the catalog's builds, and serves it with
//! Strata's public CLI. Strata owns placement, the draft layer, conversation
//! caching and batching; Avatar passes the build, the window and how much GPU
//! memory to leave free. A Strata the user runs themselves is separate: Hermes'
//! `strata_status` finds it, and nothing here touches its files.
//!
//! The installer sizes its defaults by the GPU memory that is free when it runs,
//! which another loaded model takes. Avatar therefore passes every such choice.
//!
//! One engine holds the GPU at a time: serving here stops Avatar llama.cpp, and
//! serving there stops this one.
use crate::fast_llama::{self, Sampling};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::VecDeque,
    fs,
    io::{BufRead, BufReader},
    path::{Path, PathBuf},
    process::Stdio,
    sync::atomic::{AtomicU64, Ordering},
    time::{Duration, Instant},
};
use tauri::{Emitter, Manager};

pub(crate) const ENGINE_ID: &str = "strata";
/// Strata release v0.2.41 ships this Control package; it selects the matching engines itself.
const RELEASE: &str = "v0.2.41";
pub(crate) const CONTROL: &str = "0.1.93";
const GIB: u64 = 1 << 30;
const DEFAULT_PORT: u16 = 18_490;
/// Control, its Python and one engine, unpacked.
const ENGINE_BYTES: u64 = 3 * GIB;
/// A cold start reads the whole model from disk into RAM and the GPU.
const START_TIMEOUT: Duration = Duration::from_secs(600);
/// Conversation positions each slot keeps in GPU memory; the rest stays in RAM.
const RESIDENT_TOKENS: &str = "32768";
/// RAM for conversations that left their slot, so a profile's next turn reads only
/// what is new. Strata sizes it by the RAM free at start and turns it off when that
/// is short, and each turn then reads its whole history again. It is filled as
/// needed, and never below the free RAM the second value names.
const CONVERSATION_CACHE_MIB: &str = "4096";
const CONVERSATION_CACHE_MIN_FREE_MIB: &str = "2560";
/// Strata's own setting: it copies the model's weights into RAM only when this
/// much stays free afterwards, and otherwise reads them from disk.
const RAM_KEEP_ENV: &str = "STRATA_RAM_KEEP_GIB";
/// The conversation cache fills after that check, so it is asked for on top.
const CONVERSATION_CACHE_GIB: u16 = 4;
const MAX_RAM_KEEP_GIB: u16 = 1024;

struct Package {
    name: &'static str,
    sha256: &'static str,
}

fn package() -> Option<Package> {
    if cfg!(all(target_os = "windows", target_arch = "x86_64")) {
        Some(Package { name: "strata-control-0.1.93-windows-x86_64.zip",
            sha256: "837af644822d3b7ce0fd92d50ce27867bf37b4dcb275dc14329c38dbe2f618e2" })
    } else if cfg!(all(target_os = "linux", target_arch = "x86_64")) {
        Some(Package { name: "strata-control-0.1.93-linux-x86_64.tar.gz",
            sha256: "eb37a1659b203476f105cb4e023d47969affa92e31d10fe1b9c85b37beecaf59" })
    } else {
        None
    }
}

fn root(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    app.path().app_data_dir().map(|p| p.join(ENGINE_ID)).map_err(|e| e.to_string())
}

/// The owner's limits on the memory Strata takes. `None` leaves one to Strata or the catalog.
#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct Limits {
    /// RAM to leave for other apps, in GB.
    keep_free_gib: Option<u16>,
    /// Chats answered at once. Each one's context is locked in RAM.
    max_chats: Option<u8>,
}

impl Limits {
    fn check(self) -> Result<Self, String> {
        if self.keep_free_gib.is_some_and(|gib| !(1..=MAX_RAM_KEEP_GIB).contains(&gib)) {
            return Err(format!("Memory to leave free must be between 1 and {MAX_RAM_KEEP_GIB} GB."));
        }
        if self.max_chats.is_some_and(|chats| !(1..=8).contains(&chats)) {
            return Err("Chats at once must be between 1 and 8.".into());
        }
        Ok(self)
    }

    fn parallel(self, request: &Request) -> u8 {
        self.max_chats.map_or(request.parallel, |chats| chats.min(request.parallel))
    }
}

fn limits_path(root: &Path) -> PathBuf {
    root.join("limits.json")
}

fn read_limits(root: &Path) -> Limits {
    fs::read(limits_path(root)).ok().and_then(|bytes| serde_json::from_slice::<Limits>(&bytes).ok())
        .and_then(|limits| limits.check().ok()).unwrap_or_default()
}

fn save_limits(root: &Path, limits: Limits) -> Result<(), String> {
    let limits = limits.check()?;
    fs::create_dir_all(root).map_err(|e| e.to_string())?;
    let file = tempfile::NamedTempFile::new_in(root).map_err(|e| e.to_string())?;
    serde_json::to_writer(file.as_file(), &limits).map_err(|e| e.to_string())?;
    file.persist(limits_path(root)).map_err(|e| e.to_string())?;
    Ok(())
}

/// Saves the limits. `watch` restarts a running server with them between requests.
pub(crate) async fn set_limits(app: &tauri::AppHandle, limits: Limits) -> Result<Value, String> {
    save_limits(&root(app)?, limits)?;
    revive(app);
    status(app).await
}

/// The limits after `changes`: `keepFreeGib` and `maxChats` for Strata, where null is automatic, and
/// `vramPercent`, this computer's GPU cap. Whatever `changes` leaves out stays.
fn merge_limits(mut limits: Limits, changes: &Value) -> Result<(Limits, Option<u8>), String> {
    fn number<T: TryFrom<u64>>(name: &str, value: &Value) -> Result<T, String> {
        value.as_u64().and_then(|n| T::try_from(n).ok()).ok_or(format!("Invalid {name}."))
    }
    let mut vram_percent = None;
    for (name, value) in changes.as_object().ok_or("Limits are {vramPercent?, keepFreeGib?, maxChats?}.")? {
        match name.as_str() {
            "keepFreeGib" => limits.keep_free_gib = if value.is_null() { None } else { Some(number(name, value)?) },
            "maxChats" => limits.max_chats = if value.is_null() { None } else { Some(number(name, value)?) },
            "vramPercent" => vram_percent = Some(crate::vram_budget::valid_percent(number(name, value)?)?),
            _ => return Err(format!("Unknown limit {name}.")),
        }
    }
    Ok((limits.check()?, vram_percent))
}

/// Reads or changes every limit on local models at once, for `avatar limits`. `applied` is false until the
/// running engine has restarted with them.
pub(crate) async fn limits(app: &tauri::AppHandle, changes: &Value) -> Result<Value, String> {
    let root = root(app)?;
    let before = read_limits(&root);
    let (limits, vram_percent) = merge_limits(before, changes)?;
    if limits != before { save_limits(&root, limits)?; }
    if vram_percent.is_some() { crate::vram_budget::setting(app, vram_percent).await?; } else if limits != before { revive(app); }
    let vram_percent = crate::vram_budget::percent(app);
    let applied = RUNNING.try_lock().is_ok_and(|slot| match slot.as_ref() {
        Some(running) => running.limits == limits && running.vram_percent == vram_percent,
        None => !wanted_path(&root).exists(),
    }) && fast_llama::applied(app, vram_percent);
    Ok(json!({"vramPercent": vram_percent, "keepFreeGib": limits.keep_free_gib, "maxChats": limits.max_chats, "applied": applied,
        "error": *LAST_ERROR.lock().unwrap()}))
}

/// Serves the wanted model again if it stopped because it could not load, now that a limit changed.
pub(crate) fn revive(app: &tauri::AppHandle) {
    if root(app).is_ok_and(|root| wanted_path(&root).exists()) && RUNNING.try_lock().is_ok_and(|slot| slot.is_none()) {
        let app = app.clone();
        tauri::async_runtime::spawn(async move { resume(&app).await });
    }
}

fn control_dir(root: &Path) -> PathBuf {
    root.join(format!("control-{CONTROL}"))
}

fn python(control: &Path) -> PathBuf {
    if cfg!(windows) { control.join("python").join("python.exe") } else { control.join("python").join("bin").join("python3") }
}

fn installed(root: &Path) -> bool {
    let control = control_dir(root);
    python(&control).is_file() && control.join("strata.py").is_file()
}

/// Strata's own Python, with every file it writes kept inside Avatar's folder.
fn strata_command(root: &Path) -> crate::hidden_process::Command {
    let control = control_dir(root);
    let mut command = crate::hidden_process::command(python(&control));
    #[cfg(unix)]
    command.process_group(0);
    command.current_dir(&control).stdin(Stdio::null())
        .env_remove("PYTHONPATH").env_remove("PYTHONHOME").env("PYTHONUTF8", "1").env("PYTHONUNBUFFERED", "1")
        .env("STRATA_CONTROL_INSTALL", "1");
    for (key, folder) in [("STRATA_INSTALL_DIR", "home"), ("STRATA_COMPONENTS_DIR", "components"), ("STRATA_PROFILE_DIR", "profiles"),
        ("STRATA_RUNTIME_DIR", "runtime"), ("STRATA_STATE_DIR", "state"), ("STRATA_PRESET_DIR", "presets"), ("STRATA_SETTINGS_FILE", "settings.json")] {
        command.env(key, root.join(folder));
    }
    command
}

/// A catalog build and how to serve it.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Request {
    /// The id the server answers to, which profiles and enrolled computers name.
    pub model: String,
    /// Strata's `--family` and `--model`.
    pub family: String,
    pub build: String,
    pub window: u32,
    pub parallel: u8,
    /// Disk space the prepared model takes, checked before a download.
    pub disk_bytes: u64,
    #[serde(default)]
    pub sampling: Option<Sampling>,
    /// Files Avatar llama.cpp already has under another name. Strata's installer
    /// checks each one's hash before it uses it.
    #[serde(default)]
    pub reuse: Vec<Reuse>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Reuse {
    pub file: String,
    pub save_as: String,
}

fn plain(name: &str) -> bool {
    !name.is_empty() && name.len() <= 120 && !name.starts_with(['-', '.']) && !name.contains("..")
        && name.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

impl Request {
    fn check(&self) -> Result<(), String> {
        let ok = plain(&self.model) && plain(&self.family) && plain(&self.build)
            && (fast_llama::MIN_WINDOW..=1_048_576).contains(&self.window) && (1..=8).contains(&self.parallel)
            && self.reuse.len() <= 4 && self.reuse.iter().all(|r| plain(&r.file) && plain(&r.save_as) && r.save_as.ends_with(".gguf"))
            && self.sampling.as_ref().is_none_or(Sampling::valid);
        if ok { Ok(()) } else { Err("Choose a Strata model from Avatar's catalog.".into()) }
    }
}

/// A prepared model: what asked for it and the run config Strata's installer wrote.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Record {
    request: Request,
    config: PathBuf,
    bytes: u64,
}

fn records_dir(root: &Path) -> PathBuf {
    root.join("models")
}

fn record_path(root: &Path, model: &str) -> PathBuf {
    records_dir(root).join(format!("{model}.json"))
}

fn read_record(root: &Path, model: &str) -> Option<Record> {
    if !plain(model) { return None; }
    serde_json::from_slice::<Record>(&fs::read(record_path(root, model)).ok()?).ok().filter(|r| r.config.is_file())
}

fn records(root: &Path) -> Vec<Record> {
    let Ok(entries) = fs::read_dir(records_dir(root)) else { return Vec::new() };
    let mut found: Vec<Record> = entries.flatten().filter_map(|e| e.file_name().into_string().ok())
        .filter_map(|name| read_record(root, name.strip_suffix(".json")?)).collect();
    found.sort_by(|a, b| a.request.model.cmp(&b.request.model));
    found
}

/// The absolute files and folders inside `data` a run config points at.
fn config_paths(config: &Value, data: &Path, into: &mut Vec<PathBuf>) {
    match config {
        Value::String(text) => {
            let path = PathBuf::from(text);
            if path.is_absolute() && path.starts_with(data) && path != data
                && !path.components().any(|c| c == std::path::Component::ParentDir) && !into.contains(&path) { into.push(path); }
        }
        Value::Array(items) => items.iter().for_each(|item| config_paths(item, data, into)),
        Value::Object(map) => map.values().for_each(|item| config_paths(item, data, into)),
        _ => {}
    }
}

fn read_config(path: &Path) -> Option<Value> {
    serde_json::from_slice(&fs::read(path).ok()?).ok()
}

fn size(path: &Path) -> u64 {
    let Ok(meta) = fs::metadata(path) else { return 0 };
    if meta.is_file() { return meta.len(); }
    fs::read_dir(path).map(|entries| entries.flatten().map(|e| size(&e.path())).sum()).unwrap_or(0)
}

static INSTALL: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

pub(crate) async fn install(app: &tauri::AppHandle) -> Result<(), String> {
    let _owner = INSTALL.lock().await;
    install_control(app).await
}

async fn install_control(app: &tauri::AppHandle) -> Result<(), String> {
    let root = root(app)?;
    if installed(&root) { return Ok(()); }
    let package = package().ok_or("Avatar runs Strata on 64-bit Windows and Linux.")?;
    fs::create_dir_all(&root).map_err(|e| e.to_string())?;
    if fs2::available_space(&root).map_err(|e| e.to_string())? < ENGINE_BYTES {
        return Err("Free at least 3 GB of storage to install Strata, then retry.".into());
    }
    let client = reqwest::Client::builder().connect_timeout(Duration::from_secs(15)).timeout(Duration::from_secs(1800))
        .build().map_err(|e| e.to_string())?;
    let archive = root.join(format!("{}.part", package.name));
    let url = format!("https://github.com/Niko1221/Strata/releases/download/{RELEASE}/{}", package.name);
    crate::runtime_download::fetch(&client, &archive, &url, Some(package.sha256), GIB, &|completed, total| {
        progress(app, "Strata", completed, total);
    }).await?;
    let stage = tempfile::Builder::new().prefix("stage-").tempdir_in(&root).map_err(|e| e.to_string())?;
    let (from, to) = (archive.clone(), stage.path().to_owned());
    tauri::async_runtime::spawn_blocking(move || fast_llama::unpack(&from, &to)).await.map_err(|e| e.to_string())??;
    if !python(stage.path()).is_file() { return Err("The downloaded Strata package is incomplete. Retry setup.".into()); }
    let destination = control_dir(&root);
    let _ = fs::remove_dir_all(&destination);
    fs::rename(stage.keep(), &destination).map_err(|e| e.to_string())?;
    let _ = fs::remove_file(&archive);
    for leftover in ["download.json", "download.lock"] {
        let _ = fs::remove_file(archive.with_extension(leftover));
    }
    if installed(&root) { Ok(()) } else { Err("Strata did not install. Retry setup.".into()) }
}

/// Whether another Control release prepared this model: its run config names that release's folder and engine.
fn outdated(root: &Path, record: &Record) -> bool {
    !installed(root) || read_config(&record.config).is_none_or(|config| config["cwd"].as_str().map(Path::new) != Some(&control_dir(root)))
}

/// Moves a model prepared by an earlier Avatar to this release's Strata. The installer
/// keeps the downloaded files, fetches the matching engine and rewrites the run config.
async fn upgrade(app: &tauri::AppHandle, request: &Request) -> Result<(), String> {
    let root = root(app)?;
    if !read_record(&root, &request.model).is_some_and(|record| outdated(&root, &record)) { return Ok(()); }
    let _owner = INSTALL.lock().await;
    let Some(record) = read_record(&root, &request.model).filter(|record| outdated(&root, record)) else { return Ok(()) };
    install_control(app).await?;
    if fs2::available_space(&root).map_err(|e| e.to_string())? < ENGINE_BYTES {
        return Err("Free at least 3 GB of storage to update Strata, then load the model again.".into());
    }
    let (events, folder) = (app.clone(), root.clone());
    tauri::async_runtime::spawn_blocking(move || {
        run_setup(&folder, &record.request, &|label, done, total| progress(&events, label, done, total))
    }).await.map_err(|e| e.to_string())??;
    remove_old_controls(&root);
    Ok(())
}

/// A model still prepared by a removed release is upgraded when it is next served.
fn remove_old_controls(root: &Path) {
    let current = control_dir(root);
    for entry in fs::read_dir(root).into_iter().flatten().flatten() {
        if entry.file_name().to_string_lossy().starts_with("control-") && entry.path() != current {
            let _ = fs::remove_dir_all(entry.path());
        }
    }
}

fn progress(app: &tauri::AppHandle, component: &str, completed: u64, total: Option<u64>) {
    let _ = app.emit("assistant://component-download", json!({"component": component, "total": total, "completed": completed}));
}

/// The installer's arguments. Choices it would otherwise size by free GPU memory are all explicit.
fn setup_args(request: &Request, data: &Path) -> Vec<String> {
    let mut args: Vec<String> = ["setup.py", "--family", &request.family, "--model", &request.build, "--context", &request.window.to_string(),
        "--parallel", &request.parallel.to_string(), "--mtp", "on", "--data-dir"].map(String::from).to_vec();
    args.push(data.to_string_lossy().into_owned());
    args.extend(["--host", "127.0.0.1", "--yes", "--setup", "--no-start", "--no-browser", "--output", "jsonl"].map(String::from));
    args
}

/// Runs Strata's installer and returns the run config it wrote.
fn run_setup(root: &Path, request: &Request, report: &dyn Fn(&str, u64, Option<u64>)) -> Result<PathBuf, String> {
    let log = root.join("logs").join("setup.log");
    fs::create_dir_all(log.parent().unwrap()).map_err(|e| e.to_string())?;
    let mut child = strata_command(root).args(setup_args(request, &root.join("data")))
        .stdout(Stdio::piped()).stderr(fs::File::create(&log).map_err(|e| e.to_string())?)
        .spawn().map_err(|e| format!("Strata's installer could not start: {e}"))?;
    let (mut config, mut failure) = (None, None);
    for line in BufReader::new(child.stdout.take().ok_or("Strata's installer has no output.")?).lines().map_while(Result::ok) {
        let Ok(event) = serde_json::from_str::<Value>(&line) else { continue };
        match event["event"].as_str() {
            Some("progress") => report(event["label"].as_str().unwrap_or(&request.model),
                event["done_bytes"].as_u64().unwrap_or(0), event["total_bytes"].as_u64()),
            Some("step") => report(event["title"].as_str().unwrap_or(&request.model), 0, None),
            Some("error") => failure = event["message"].as_str().map(str::to_owned),
            Some("done") if event["exit_code"] == 0 => config = event["run_config"].as_str().map(PathBuf::from),
            _ => {}
        }
    }
    let status = child.wait().map_err(|e| e.to_string())?;
    match config {
        Some(config) if status.success() && config.is_file() => Ok(config),
        _ => Err(format!("Strata could not prepare the model. {}", failure.unwrap_or_else(|| last_line(&log)))),
    }
}

/// Hard links files Avatar llama.cpp already has. A file that cannot be linked is downloaded instead.
fn link_existing(source: &Path, destination: &Path, reuse: &[Reuse]) {
    if fs::create_dir_all(destination).is_err() { return; }
    for file in reuse {
        let to = destination.join(&file.save_as);
        if !to.exists() { let _ = fs::hard_link(source.join(&file.file), to); }
    }
}

/// Installs Strata when needed, then downloads and prepares the model without serving it.
pub(crate) async fn prepare(app: &tauri::AppHandle, request: Request) -> Result<Value, String> {
    request.check()?;
    let _owner = INSTALL.lock().await;
    let root = root(app)?;
    if read_record(&root, &request.model).is_some() { return status(app).await; }
    install_control(app).await?;
    let models = root.join("data").join("models").join(&request.family);
    link_existing(&fast_llama::models_dir(&fast_llama::root(app)?), &models, &request.reuse);
    let missing = request.disk_bytes.saturating_sub(size(&models));
    if fs2::available_space(&root).map_err(|e| e.to_string())? < missing + ENGINE_BYTES {
        return Err(format!("Free at least {} GB of storage for this model, then retry.", (missing + ENGINE_BYTES).div_ceil(1_000_000_000)));
    }
    let (events, folder) = (app.clone(), root.clone());
    let record = tauri::async_runtime::spawn_blocking(move || {
        let config = run_setup(&folder, &request, &|label, done, total| progress(&events, label, done, total))?;
        let mut paths = Vec::new();
        config_paths(&read_config(&config).ok_or("Strata wrote an unreadable run config.")?, &folder.join("data"), &mut paths);
        let bytes = paths.iter().map(|path| size(path)).sum();
        Ok::<_, String>(Record { request, config, bytes })
    }).await.map_err(|e| e.to_string())??;
    fs::create_dir_all(records_dir(&root)).map_err(|e| e.to_string())?;
    fs::write(record_path(&root, &record.request.model), serde_json::to_vec(&record).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    status(app).await
}

/// Deletes a prepared model, stopping the server first when it serves it. Files another prepared model uses stay.
pub(crate) async fn remove(app: &tauri::AppHandle, model: &str) -> Result<Value, String> {
    let _owner = INSTALL.lock().await;
    let root = root(app)?;
    let record = read_record(&root, model).ok_or_else(|| format!("{model} is not downloaded to Strata."))?;
    if RUNNING.lock().await.as_ref().is_some_and(|r| r.request.model == model) { stop(app).await; }
    let data = root.join("data");
    let (mut own, mut kept) = (Vec::new(), Vec::new());
    config_paths(&read_config(&record.config).unwrap_or_default(), &data, &mut own);
    for other in records(&root).iter().filter(|r| r.request.model != model) {
        config_paths(&read_config(&other.config).unwrap_or_default(), &data, &mut kept);
    }
    // The run config names the converted model, not the download it came from.
    let folder = data.join("models").join(&record.request.family);
    if let Ok(entries) = fs::read_dir(&folder) {
        own.extend(entries.flatten().filter(|e| e.file_name().to_string_lossy().contains(&format!("{}-0", record.request.build))).map(|e| e.path()));
    }
    for path in own.iter().filter(|path| !kept.iter().any(|k| k.starts_with(path) || path.starts_with(k))) {
        let removed = if path.is_dir() { fs::remove_dir_all(path) } else { fs::remove_file(path) };
        if let Err(error) = removed {
            if path.exists() { return Err(format!("Could not remove {}: {error}", path.display())); }
        }
        let _ = fs::remove_file(PathBuf::from(format!("{}.done", path.display())));
    }
    let _ = fs::remove_file(&record.config);
    fs::remove_file(record_path(&root, model)).map_err(|e| e.to_string())?;
    status(app).await
}

/// Sets `flag`'s value in an engine argument list, adding the pair when it is absent.
fn set_flag(args: &mut Vec<Value>, flag: &str, value: &str) {
    match args.iter().position(|arg| arg == flag) {
        Some(at) if at + 1 < args.len() => args[at + 1] = json!(value),
        _ => args.extend([json!(flag), json!(value)]),
    }
}

/// The run config to serve: the installer's, with this launch's window, memory limits, idle limit, name and sampling.
fn serve_config(mut config: Value, request: &Request, window: u32, reserve_mib: u64, ram_keep_gib: Option<u16>, keep_ready: bool, log: &Path) -> Result<Value, String> {
    let args = config["args"].as_array_mut().ok_or("Strata's run config has no engine arguments.")?;
    set_flag(args, "--max-context", &window.to_string());
    set_flag(args, "--vram-reserve-mib", &reserve_mib.to_string());
    set_flag(args, "--kv-resident", RESIDENT_TOKENS);
    set_flag(args, "--conversation-cache-mib", CONVERSATION_CACHE_MIB);
    set_flag(args, "--conversation-cache-min-free-mib", CONVERSATION_CACHE_MIN_FREE_MIB);
    config["model_name"] = json!(request.model);
    config["log"] = json!(log.to_string_lossy());
    config["open_browser"] = json!(false);
    if let Some(gib) = ram_keep_gib {
        if !config["env"].is_object() { config["env"] = json!({}); }
        config["env"][RAM_KEEP_ENV] = json!((gib + CONVERSATION_CACHE_GIB).to_string());
    }
    config["idle_unload_s"] = json!(if keep_ready { 0 } else { fast_llama::IDLE_UNLOAD_SECONDS });
    if let Some(sampling) = &request.sampling {
        config["sampling"] = json!({"temperature": sampling.temperature, "top_p": sampling.top_p, "top_k": sampling.top_k, "min_p": sampling.min_p});
    }
    Ok(config)
}

struct Running {
    child: std::process::Child,
    request: Request,
    port: u16,
    window: u32,
    reserve_mib: u64,
    limits: Limits,
    vram_percent: u8,
    keep_ready: bool,
    started: Instant,
    generation: u64,
}

static RUNNING: tokio::sync::Mutex<Option<Running>> = tokio::sync::Mutex::const_new(None);
/// Held while either engine starts, so two requests cannot both take the GPU.
pub(crate) static SWITCH: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
static GENERATION: AtomicU64 = AtomicU64::new(0);
static LAST_ERROR: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);

async fn inference_target() -> Option<(String, u16, u32)> {
    let mut slot = RUNNING.try_lock().ok()?;
    let running = slot.as_mut()?;
    if running.child.try_wait().ok()?.is_some() { return None; }
    Some((running.request.model.clone(), running.port, running.window))
}

/// The model Avatar serves itself, on Strata or its own llama.cpp.
pub(crate) async fn managed_inference_target() -> Option<(String, u16, u32)> {
    match inference_target().await { Some(target) => Some(target), None => fast_llama::inference_target().await }
}

fn wanted_path(root: &Path) -> PathBuf {
    root.join("serve.json")
}

/// Serves the last requested model again after the app starts.
pub(crate) async fn resume(app: &tauri::AppHandle) {
    let Ok(root) = root(app) else { return };
    let Some(request) = fs::read(wanted_path(&root)).ok().and_then(|b| serde_json::from_slice::<Request>(&b).ok()) else { return };
    if let Err(error) = serve(app, request).await {
        eprintln!("[strata] resume failed: {error}");
    }
}

/// What the server says about itself. `loaded` is false while an idle model is unloaded; it still answers requests.
async fn health(port: u16) -> Option<Value> {
    fast_llama::client().get(format!("http://127.0.0.1:{port}/health")).send().await.ok()?.json::<Value>().await.ok()
        .filter(|health| health["service"] == "strata")
}

/// Gives the GPU and RAM back now; the next request loads the model again.
async fn unload(port: u16) {
    let _ = fast_llama::client().post(format!("http://127.0.0.1:{port}/unload")).json(&json!({})).send().await;
}

/// Whether a request is running or waiting. A server that does not answer counts as busy, so it is left alone.
async fn busy(port: u16) -> bool {
    let Ok(response) = fast_llama::client().get(format!("http://127.0.0.1:{port}/status")).send().await else { return true };
    response.json::<Value>().await.map_or(true, |status| occupied(&status))
}

fn occupied(status: &Value) -> bool {
    status["busy"] != false || status["queued"] != 0
}

fn last_line(log: &Path) -> String {
    let text = fs::read(log).map(|b| String::from_utf8_lossy(&b).into_owned()).unwrap_or_default();
    text.lines().rev().map(str::trim).find(|line| !line.is_empty()).unwrap_or("Open its log in Avatar's strata folder.").chars().take(400).collect()
}

async fn launch(app: &tauri::AppHandle, request: &Request) -> Result<Running, String> {
    let root = root(app)?;
    if !installed(&root) { return Err("Strata is not installed yet.".into()); }
    let record = read_record(&root, &request.model).ok_or("This model is not downloaded to Strata yet.")?;
    let base = read_config(&record.config).ok_or("Strata's run config is unreadable. Remove the model and download it again.")?;
    let total = tauri::async_runtime::spawn_blocking(fast_llama::nvidia_memory).await.ok().flatten().map(|gpu| gpu.total_mib << 20);
    let vram_percent = crate::vram_budget::percent(app);
    let reserve_mib = fast_llama::margin_mib(total, vram_percent);
    let keep_ready = fast_llama::keep_ready(app);
    let limits = read_limits(&root);
    let logs = root.join("logs");
    fs::create_dir_all(&logs).map_err(|e| e.to_string())?;
    let (log, profile) = (logs.join("server.log"), root.join("home").join("avatar-serve.json"));
    let mut failure = String::new();
    for window in fast_llama::window_ladder(request.window) {
        let config = serve_config(base.clone(), request, window, reserve_mib, limits.keep_free_gib, keep_ready, &logs.join("engine.log"))?;
        fs::write(&profile, serde_json::to_vec_pretty(&config).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
        let port = fast_llama::free_port(DEFAULT_PORT);
        let output = fs::File::create(&log).map_err(|e| e.to_string())?;
        let mut child = strata_command(&root).args(["strata.py", "serve", "--profile"]).arg(&profile)
            .args(["--host", "127.0.0.1", "--port", &port.to_string(), "--parallel", &limits.parallel(request).to_string()])
            .stdout(output.try_clone().map_err(|e| e.to_string())?).stderr(output)
            .spawn().map_err(|e| format!("Strata could not start: {e}"))?;
        let deadline = Instant::now() + START_TIMEOUT;
        while Instant::now() < deadline && child.try_wait().ok().flatten().is_none() {
            if let Some(health) = health(port).await.filter(|health| health["loaded"] == true) {
                let window = health["max_context"].as_u64().and_then(|n| u32::try_from(n).ok()).unwrap_or(window);
                if window < fast_llama::MIN_WINDOW {
                    crate::local_tts::cancel_child(&mut child);
                    return Err("Strata could not fit the 64K context required by Hermes.".into());
                }
                return Ok(Running { child, request: request.clone(), port, window, reserve_mib, limits, vram_percent, keep_ready, started: Instant::now(),
                    generation: GENERATION.fetch_add(1, Ordering::SeqCst) + 1 });
            }
            tokio::time::sleep(Duration::from_millis(500)).await;
        }
        crate::local_tts::cancel_child(&mut child);
        failure = last_line(&log);
        let text = fs::read(&log).map(|b| String::from_utf8_lossy(&b).into_owned()).unwrap_or_default();
        if !fast_llama::out_of_memory(&text) { break; }
    }
    Err(format!("Strata could not load the model. {failure}"))
}

/// Hermes reads the model, window and vision support from the server itself.
async fn register(app: &tauri::AppHandle, port: u16) -> Result<(), String> {
    let result = crate::hermes_backend::management_request(app, "POST".into(), "/assistant/models/control".into(), None,
        Some(json!({"operation": "strata_status", "endpoint": format!("http://127.0.0.1:{port}")})), None).await?;
    if result["strata"]["registered"] == true { Ok(()) } else {
        Err(result["reason"].as_str().unwrap_or("Hermes did not accept Strata.").to_owned())
    }
}

/// Serves `request`, reusing the running server when it already serves it. When
/// the model cannot load, the Avatar llama.cpp model it replaced is served again.
pub(crate) async fn serve(app: &tauri::AppHandle, request: Request) -> Result<Value, String> {
    request.check()?;
    if let Err(error) = upgrade(app, &request).await {
        *LAST_ERROR.lock().unwrap() = Some(error.clone());
        return Err(error);
    }
    let replaced = {
        let _switch = SWITCH.lock().await;
        let mut slot = RUNNING.lock().await;
        if let Some(running) = slot.as_mut() {
            let alive = running.child.try_wait().ok().flatten().is_none();
            if alive && running.request == request && health(running.port).await.is_some() {
                register(app, running.port).await?;
                return Ok(running_status(running));
            }
            crate::local_tts::cancel_child(&mut running.child);
            *slot = None;
        }
        if read_record(&root(app)?, &request.model).is_none() { return Err("This model is not downloaded to Strata yet.".into()); }
        let replaced = fast_llama::wanted(app);
        fast_llama::stop(app).await;
        match launch(app, &request).await {
            Ok(running) => {
                *LAST_ERROR.lock().unwrap() = None;
                let _ = fs::write(wanted_path(&root(app)?), serde_json::to_vec(&request).unwrap_or_default());
                let (port, generation, status) = (running.port, running.generation, running_status(&running));
                *slot = Some(running);
                drop(slot);
                let watched = app.clone();
                tauri::async_runtime::spawn(async move { watch(watched, generation).await });
                register(app, port).await?;
                return Ok(status);
            }
            Err(error) => { *LAST_ERROR.lock().unwrap() = Some(error); replaced }
        }
    };
    let error = LAST_ERROR.lock().unwrap().clone().unwrap_or_default();
    if let Some(previous) = replaced {
        if let Err(again) = Box::pin(fast_llama::serve(app, previous)).await { eprintln!("[strata] could not restore Avatar llama.cpp: {again}"); }
    }
    Err(error)
}

pub(crate) async fn stop(app: &tauri::AppHandle) -> Value {
    if let Ok(root) = root(app) { let _ = fs::remove_file(wanted_path(&root)); }
    if let Some(mut running) = RUNNING.lock().await.take() {
        crate::local_tts::cancel_child(&mut running.child);
    }
    json!({"status": "ok"})
}

fn running_status(running: &Running) -> Value {
    json!({
        "state": "ready", "endpoint": format!("http://127.0.0.1:{}/v1", running.port), "model": running.request.model,
        "contextTokens": running.window, "parallel": running.limits.parallel(&running.request), "reserveMiB": running.reserve_mib,
        "uptimeSeconds": running.started.elapsed().as_secs(),
    })
}

/// `supported` is what Auto set up asks: an NVIDIA GPU on a platform Strata's package covers.
pub(crate) async fn status(app: &tauri::AppHandle) -> Result<Value, String> {
    let root = root(app)?;
    let (installed, records) = (installed(&root), records(&root));
    let supported = package().is_some()
        && tauri::async_runtime::spawn_blocking(fast_llama::nvidia_memory).await.ok().flatten().is_some();
    // A launch holds the slot while the model loads; report it rather than wait.
    let server = match RUNNING.try_lock() {
        Err(_) => json!({"state": "starting"}),
        Ok(mut slot) => match slot.as_mut().map(|r| (r.child.try_wait().ok().flatten().is_none(), running_status(r))) {
            Some((true, status)) => status,
            // An upgrade holds the installer while it prepares a model again.
            _ if records.iter().any(|record| outdated(&root, record)) && INSTALL.try_lock().is_err() => json!({"state": "starting"}),
            _ => json!({"state": if installed { "stopped" } else { "not-installed" }}),
        },
    };
    let models: Vec<Value> = records.into_iter().map(|r| json!({"model": r.request.model, "bytes": r.bytes})).collect();
    Ok(json!({"status": "ok", "engineId": ENGINE_ID, "version": RELEASE.trim_start_matches('v'), "supported": supported,
        "installed": installed, "server": server, "models": models, "limits": read_limits(&root), "error": *LAST_ERROR.lock().unwrap()}))
}

/// Restarts a server that stops on its own, up to twice in ten minutes; ends when it is stopped or replaced.
/// Strata reads its idle and memory limits at start, so changing either setting also restarts it, between requests.
/// A model unloaded for being idle is loaded once, to prove it fits, and unloaded again.
async fn watch(app: tauri::AppHandle, mut generation: u64) {
    let mut crashes: VecDeque<Instant> = VecDeque::new();
    loop {
        tokio::time::sleep(Duration::from_secs(5)).await;
        let mut slot = RUNNING.lock().await;
        let Some(running) = slot.as_mut().filter(|r| r.generation == generation) else { return };
        let mut unloaded = false;
        if running.child.try_wait().ok().flatten().is_none() {
            let limits = root(&app).map_or(running.limits, |root| read_limits(&root));
            let current = running.keep_ready == fast_llama::keep_ready(&app) && running.limits == limits
                && running.vram_percent == crate::vram_budget::percent(&app);
            if current || busy(running.port).await { continue; }
            unloaded = health(running.port).await.is_some_and(|health| health["loaded"] == false);
        } else {
            crashes.retain(|at| at.elapsed() < Duration::from_secs(600));
            crashes.push_back(Instant::now());
        }
        let request = running.request.clone();
        crate::local_tts::cancel_child(&mut running.child);
        *slot = None;
        if crashes.len() > 2 {
            *LAST_ERROR.lock().unwrap() = Some("Strata keeps stopping. Load the model again, or load one on Avatar llama.cpp.".into());
            return;
        }
        match launch(&app, &request).await {
            Ok(next) => {
                generation = next.generation;
                let port = next.port;
                *slot = Some(next);
                drop(slot);
                if let Err(error) = register(&app, port).await { eprintln!("[strata] could not register: {error}"); }
                if unloaded { unload(port).await; }
            }
            Err(error) => { *LAST_ERROR.lock().unwrap() = Some(error); return; }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request() -> Request {
        Request { model: "Qwen4-35B-A3B-GSQ-RCO-IQ3_XXS".into(), family: "qwen4-35b-a3b".into(), build: "GSQ-RCO-IQ3_XXS".into(),
            window: 262_144, parallel: 4, disk_bytes: 1, reuse: vec![],
            sampling: Some(Sampling { temperature: 0.5, top_p: 0.95, top_k: 20, min_p: 0.0 }) }
    }

    #[test]
    fn setup_never_leaves_a_choice_to_the_gpu_memory_free_at_install_time() {
        let args = setup_args(&request(), Path::new("/d")).join(" ");
        assert!(args.starts_with("setup.py --family qwen4-35b-a3b --model GSQ-RCO-IQ3_XXS --context 262144 --parallel 4 --mtp on"), "{args}");
        assert!(args.contains("--yes --setup --no-start --no-browser --output jsonl"), "{args}");
    }

    #[test]
    fn serve_config_overrides_the_installers_window_reserve_name_and_sampling() {
        let base = json!({"args": ["--pack", "/p", "--max-context", "131072", "--kv-resident", "4096"], "model_name": "x", "qwen4_mtp": "/m"});
        let config = serve_config(base, &request(), 262_144, 2456, None, false, Path::new("/log")).unwrap();
        assert_eq!(config["args"], json!(["--pack", "/p", "--max-context", "262144", "--kv-resident", "32768", "--vram-reserve-mib", "2456",
            "--conversation-cache-mib", "4096", "--conversation-cache-min-free-mib", "2560"]));
        assert_eq!(config["model_name"], "Qwen4-35B-A3B-GSQ-RCO-IQ3_XXS");
        assert_eq!(config["sampling"]["top_k"], 20);
        assert_eq!(config["qwen4_mtp"], "/m");
        assert_eq!(config["idle_unload_s"], 1800);
        // The installer's config may carry a limit of its own; "Keep the model ready" turns it off.
        let kept = serve_config(json!({"args": [], "idle_unload_s": 60}), &request(), 262_144, 2456, Some(25), true, Path::new("/log")).unwrap();
        assert_eq!(kept["idle_unload_s"], 0);
        assert!(config["env"].is_null());
        assert_eq!(kept["env"][RAM_KEEP_ENV], "29");
        assert!(serve_config(json!({}), &request(), 65_536, 1, None, false, Path::new("/log")).is_err());
    }

    #[test]
    fn limits_are_saved_checked_and_can_go_back_to_automatic() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(read_limits(dir.path()), Limits::default());
        assert_eq!(Limits::default().parallel(&request()), 4);
        let limits = Limits { keep_free_gib: Some(25), max_chats: Some(2) };
        save_limits(dir.path(), limits).unwrap();
        assert_eq!(read_limits(dir.path()), limits);
        assert_eq!(limits.parallel(&request()), 2);
        // A build that serves fewer chats keeps its own number.
        assert_eq!(limits.parallel(&Request { parallel: 1, ..request() }), 1);
        for bad in [Limits { keep_free_gib: Some(0), max_chats: None }, Limits { keep_free_gib: None, max_chats: Some(9) }] {
            assert!(save_limits(dir.path(), bad).is_err());
        }
        assert_eq!(read_limits(dir.path()), limits);
        save_limits(dir.path(), Limits::default()).unwrap();
        assert_eq!(read_limits(dir.path()), Limits::default());
    }

    #[test]
    fn changing_one_limit_keeps_the_others_and_null_is_automatic() {
        let before = Limits { keep_free_gib: Some(25), max_chats: Some(2) };
        assert_eq!(merge_limits(before, &json!({})), Ok((before, None)));
        assert_eq!(merge_limits(before, &json!({"maxChats": 1, "vramPercent": 40})), Ok((Limits { max_chats: Some(1), ..before }, Some(40))));
        assert_eq!(merge_limits(before, &json!({"keepFreeGib": null})), Ok((Limits { keep_free_gib: None, ..before }, None)));
        for bad in [json!({"vramPercent": 10}), json!({"vramPercent": null}), json!({"maxChats": 9}), json!({"maxChats": 257}), json!({"other": 1}), json!([])] {
            assert!(merge_limits(before, &bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn a_setting_change_never_restarts_a_server_with_work_or_an_unknown_state() {
        assert!(!occupied(&json!({"busy": false, "queued": 0})));
        for status in [json!({"busy": true, "queued": 0}), json!({"busy": false, "queued": 1}), json!({})] {
            assert!(occupied(&status), "{status}");
        }
    }

    #[test]
    fn requests_are_catalog_names_and_never_flags_or_paths() {
        assert!(request().check().is_ok());
        for bad in ["--help", "../x", "a/b", ""] {
            assert!(Request { build: bad.into(), ..request() }.check().is_err(), "{bad}");
            assert!(Request { model: bad.into(), ..request() }.check().is_err(), "{bad}");
        }
        assert!(Request { window: 4096, ..request() }.check().is_err());
        assert!(Request { reuse: vec![Reuse { file: "a.gguf".into(), save_as: "../a.gguf".into() }], ..request() }.check().is_err());
    }

    #[test]
    fn a_config_only_owns_files_inside_the_model_data_folder() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path().join("data");
        let inside = data.join("packs").join("a");
        let escape = data.join("..").join("secret");
        let mut found = Vec::new();
        config_paths(&json!({"args": ["--pack", inside, data, dir.path().join("other"), escape, 3], "v": {"m": inside}}), &data, &mut found);
        assert_eq!(found, vec![inside]);
    }

    #[test]
    fn a_model_prepared_by_another_control_release_is_outdated_until_setup_runs_again() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let config = root.join("run.json");
        let record = Record { request: request(), config: config.clone(), bytes: 1 };
        let write = |cwd: &Path| fs::write(&config, json!({"cwd": cwd}).to_string()).unwrap();
        let old = root.join("control-0.0.1");
        fs::create_dir_all(&old).unwrap();
        write(&control_dir(root));
        assert!(outdated(root, &record), "this release's Control is not installed");
        let python = python(&control_dir(root));
        fs::create_dir_all(python.parent().unwrap()).unwrap();
        fs::write(python, "").unwrap();
        fs::write(control_dir(root).join("strata.py"), "").unwrap();
        assert!(!outdated(root, &record));
        write(&old);
        assert!(outdated(root, &record), "prepared by the old Control");
        remove_old_controls(root);
        assert!(!old.exists() && installed(root) && config.is_file());
    }

    #[test]
    fn existing_files_are_linked_not_copied_and_missing_ones_are_left_to_download() {
        let dir = tempfile::tempdir().unwrap();
        let (from, to) = (dir.path().join("llama"), dir.path().join("strata"));
        fs::create_dir_all(&from).unwrap();
        fs::write(from.join("a.gguf"), b"weights").unwrap();
        link_existing(&from, &to, &[Reuse { file: "a.gguf".into(), save_as: "b.gguf".into() }, Reuse { file: "gone.gguf".into(), save_as: "c.gguf".into() }]);
        assert_eq!(fs::read(to.join("b.gguf")).unwrap(), b"weights");
        assert!(!to.join("c.gguf").exists());
        fs::remove_file(to.join("b.gguf")).unwrap();
        assert!(from.join("a.gguf").is_file());
    }
}
