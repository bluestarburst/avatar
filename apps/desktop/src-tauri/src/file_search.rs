//! File search on this computer: the person's choices, the index kept up to date
//! while the computer is idle, and the answers. The search itself is the
//! `assistant-file-finder` crate; requests from Avatar arrive through Fabric.
use assistant_file_finder::{report::{self, ComputerAnswer}, rules, Finder};
use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{io::Read, path::{Path, PathBuf}, process::Stdio, sync::{Mutex, MutexGuard, OnceLock}, time::{Duration, Instant}};
use tauri::Manager;

#[path = "files_tools.rs"]
mod tools;
pub(crate) use tools::{ACTIONS, FIND_TOOL, TOOLS};

const DEFAULT_IDLE_SECONDS: u64 = 60;
const LIST_AGAIN: Duration = Duration::from_secs(15 * 60);
const LOOK_AGAIN: Duration = Duration::from_secs(10 * 60);
/// How long the index may be held at a time, so a search never waits for it.
const TURN: Duration = Duration::from_millis(150);
const READ_LIMIT: Duration = Duration::from_secs(20);
const RESULTS: usize = 8;

pub(crate) fn finder(app: &tauri::AppHandle) -> Result<MutexGuard<'static, Finder>, String> {
    static FINDER: OnceLock<Mutex<Finder>> = OnceLock::new();
    if FINDER.get().is_none() {
        let path = app.path();
        let local = path.app_local_data_dir().map_err(|e| e.to_string())?;
        let private = [path.app_data_dir(), path.app_config_dir(), path.app_cache_dir(), path.app_log_dir()].into_iter().flatten().chain([local.clone()]).collect();
        let opened = Finder::open(local.join("file-search"), private, path.home_dir().map_err(|e| e.to_string())?)?;
        let _ = FINDER.set(Mutex::new(opened));
    }
    Ok(FINDER.get().ok_or("File search could not start.")?.lock().unwrap_or_else(|e| e.into_inner()))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Folder { path: PathBuf, name: String, location: String, available: bool }

/// Without Windows' long form, which people and many programs do not understand.
pub(crate) fn plain(path: &Path) -> String {
    let path = path.to_string_lossy();
    match (path.strip_prefix(r"\\?\UNC\"), path.strip_prefix(r"\\?\")) {
        (Some(share), _) => format!(r"\\{share}"),
        (_, Some(local)) => local.to_owned(),
        _ => path.into_owned(),
    }
}

fn folder(path: &Path) -> Folder {
    Folder { name: path.file_name().map_or_else(|| path.display().to_string(), |name| name.to_string_lossy().into_owned()), location: plain(path), available: path.is_dir(), path: path.to_owned() }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct State {
    enabled: bool,
    folders: Vec<Folder>,
    /// Desktop, Documents, Downloads and Pictures, for the person to choose from.
    suggestions: Vec<Folder>,
    #[serde(skip_serializing_if = "Option::is_none")]
    progress: Option<assistant_file_finder::Progress>,
    /// No model on the person's own computers can look at pictures.
    no_vision: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Change { enabled: bool, folders: Vec<PathBuf> }

/// Reads the person's choice, or saves a new one. Only the settings page calls this.
#[tauri::command]
pub async fn assistant_desktop_files(app: tauri::AppHandle, change: Option<Change>) -> Result<State, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut finder = finder(&app)?;
        if let Some(change) = change { finder.configure(change.enabled, &change.folders)?; }
        let path = app.path();
        let suggestions = [path.desktop_dir(), path.document_dir(), path.download_dir(), path.picture_dir()].into_iter().flatten()
            .filter_map(|path| finder.check_folder(&path).ok()).map(|path| folder(&path)).collect();
        let settings = finder.settings();
        Ok(State { enabled: settings.enabled, folders: settings.folders.iter().map(|path| folder(path)).collect(), suggestions,
            progress: if settings.enabled { Some(finder.progress()?) } else { None }, no_vision: no_vision() })
    }).await.map_err(|e| e.to_string())?
}

/// Lets the person pick one more folder. Nothing is saved yet.
#[tauri::command]
pub async fn assistant_desktop_files_choose(app: tauri::AppHandle) -> Result<Option<Folder>, String> {
    use tauri_plugin_dialog::DialogExt;
    tauri::async_runtime::spawn_blocking(move || {
        let Some(chosen) = app.dialog().file().set_title("Choose a folder Avatar may search").blocking_pick_folder() else { return Ok(None); };
        let chosen = chosen.into_path().map_err(|e| e.to_string())?;
        let checked = finder(&app)?.check_folder(&chosen)?;
        Ok(Some(folder(&checked)))
    }).await.map_err(|e| e.to_string())?
}

#[derive(Serialize)]
pub struct Preview {
    /// A small picture as a data URL.
    #[serde(skip_serializing_if = "Option::is_none")]
    picture: Option<String>,
    /// The words around the ones that were asked for.
    #[serde(skip_serializing_if = "Option::is_none")]
    excerpt: Option<String>,
}

/// What a result card shows on this screen. It never goes to the model.
#[tauri::command]
pub async fn assistant_desktop_files_preview(app: tauri::AppHandle, id: String, request: String) -> Result<Preview, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (file, excerpt) = { let finder = finder(&app)?; (finder.check(&id)?, finder.excerpt(&id, &request)?) };
        let near = std::fs::metadata(&file.path).is_ok_and(|metadata| !rules::cloud_only(&metadata));
        let picture = if near && file.found.kind == assistant_file_finder::request::Kind::Picture {
            apart(&["picture", &file.path.to_string_lossy(), "480"], &|| true).ok().flatten()
                .map(|bytes| format!("data:image/jpeg;base64,{}", base64::engine::general_purpose::STANDARD.encode(bytes)))
        } else { None };
        Ok(Preview { picture, excerpt })
    }).await.map_err(|e| e.to_string())?
}

/// Files that run when they are opened. A name can make one look like a document.
fn runs(path: &Path) -> bool {
    const PROGRAMS: &[&str] = &["exe", "com", "bat", "cmd", "scr", "pif", "msi", "msp", "msix", "appx", "ps1", "psm1", "vbs", "vbe", "js", "jse", "wsf", "wsh", "hta", "cpl", "msc", "reg", "lnk", "url",
        "scf", "inf", "jar", "gadget", "application", "chm", "iso", "img", "vhd", "vhdx", "app", "command", "tool", "terminal", "workflow", "action", "scpt", "applescript", "pkg", "mpkg", "dmg", "webloc",
        "inetloc", "fileloc", "sh", "bash", "zsh", "csh", "fish", "py", "pyw", "rb", "pl", "php", "desktop", "appimage", "deb", "rpm", "run", "docm", "xlsm", "pptm", "library-ms", "search-ms", "settingcontent-ms"];
    let extension = assistant_file_finder::extension(path);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if extension.is_empty() && std::fs::metadata(path).is_ok_and(|metadata| metadata.permissions().mode() & 0o111 != 0) { return true; }
    }
    PROGRAMS.contains(&extension.as_str())
}

/// Opens a result in its usual app, or shows it in its folder.
#[tauri::command]
pub async fn assistant_desktop_files_open(app: tauri::AppHandle, id: String, in_folder: bool) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    let path = finder(&app)?.check(&id)?.path;
    let shown = plain(&path);
    if in_folder || runs(&path) { app.opener().reveal_item_in_dir(shown).map_err(|_| "This folder could not be opened.".into()) }
    else { app.opener().open_path(shown, None::<&str>).map_err(|_| "This file could not be opened.".into()) }
}

fn no_vision() -> bool { crate::file_vision::available() == Some(false) }

fn this_computer(app: &tauri::AppHandle, answer: assistant_file_finder::Answer) -> Result<ComputerAnswer, String> {
    Ok(ComputerAnswer { device_id: crate::device_identity::load_or_create(app)?, computer: crate::computer_name::load().unwrap_or_else(|| "this computer".into()), no_vision: no_vision(), answer })
}

/// Avatar's request, in the person's words. It goes through Fabric like any other tool.
pub(crate) async fn find(app: &tauri::AppHandle, request: &str) -> Result<Value, String> {
    let found = crate::fabric_tools::call(app, FIND_TOOL, json!({ "request": request, "limit": RESULTS }), Duration::from_secs(30)).await?;
    let one: ComputerAnswer = serde_json::from_value(found).map_err(|_| "File search returned an unreadable answer.".to_string())?;
    Ok(json!({ "text": report::describe(request, &[one], &[]) }))
}

/// A call Fabric routed to this computer's provider.
pub(crate) async fn provide(app: &tauri::AppHandle, tool: &str, input: Value) -> Result<Value, String> {
    if let Some(action) = tool.strip_prefix(TOOLS).filter(|action| ACTIONS.contains(action)) { return crate::file_changes::provide(app, action, input).await; }
    if tool != FIND_TOOL { return Err("This computer does not offer that file tool.".into()); }
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Find { request: String, limit: Option<usize> }
    let Find { request, limit } = serde_json::from_value(input).map_err(|_| "Give the request in the person's own words.".to_string())?;
    if request.trim().is_empty() || request.chars().count() > 500 { return Err("Give the request in the person's own words, in up to 500 characters.".into()); }
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let answer = finder(&app)?.search(&request, limit.unwrap_or(RESULTS))?;
        serde_json::to_value(this_computer(&app, answer)?.cleaned()).map_err(|e| e.to_string())
    }).await.map_err(|e| e.to_string())?
}

/// Where Fabric finds the provider: this app's `avatar` command, told where the app listens.
pub(crate) fn provider_config(directory: &Path) -> Result<PathBuf, String> {
    let config = json!({ "providerId": "avatar-files", "executable": avatar()?, "args": ["files", "provider", crate::agent_ctl::endpoint()?], "callTimeoutSecs": crate::file_changes::longest().as_secs() });
    let file = directory.join("avatar-files-provider.json");
    let _ = std::fs::remove_file(&file);
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    { use std::os::unix::fs::OpenOptionsExt; options.mode(0o600); }
    use std::io::Write;
    options.open(&file).and_then(|mut out| out.write_all(config.to_string().as_bytes())).map_err(|e| format!("File tools are unavailable: {e}"))?;
    Ok(file)
}

fn avatar() -> Result<PathBuf, String> {
    let name = if cfg!(windows) { "avatar.exe" } else { "avatar" };
    std::env::current_exe().and_then(std::fs::canonicalize).ok().and_then(|path| Some(path.parent()?.join(name))).filter(|path| path.is_file())
        .map(|path| PathBuf::from(plain(&path))).ok_or_else(|| "The avatar command is missing.".into())
}

/// Opens one untrusted file in a process of its own. `None` when it cannot be read,
/// an error when `go_on` said to stop.
fn apart(args: &[&str], go_on: &dyn Fn() -> bool) -> Result<Option<Vec<u8>>, String> {
    const OUTPUT_LIMIT: u64 = 8 * 1024 * 1024;
    let mut child = crate::hidden_process::command(avatar()?).arg("files").args(args).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().map_err(|e| e.to_string())?;
    let output = child.stdout.take();
    let reader = std::thread::spawn(move || {
        let mut bytes = Vec::new();
        if let Some(output) = output { let _ = output.take(OUTPUT_LIMIT).read_to_end(&mut bytes); }
        bytes
    });
    let started = Instant::now();
    let finished = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Ok(status.success()),
            Ok(None) if !go_on() => break Err("stopped".to_string()),
            Ok(None) if started.elapsed() > READ_LIMIT => break Ok(false),
            Ok(None) => std::thread::sleep(Duration::from_millis(20)),
            Err(error) => break Err(error.to_string()),
        }
    };
    if !matches!(finished, Ok(true)) { let _ = child.kill(); let _ = child.wait(); }
    let bytes = reader.join().unwrap_or_default();
    Ok(finished?.then_some(bytes))
}

fn idle_seconds() -> u64 {
    std::env::var("ASSISTANT_FILE_SEARCH_IDLE_SECONDS").ok().and_then(|raw| raw.parse().ok()).filter(|seconds| (1..=3600).contains(seconds)).unwrap_or(DEFAULT_IDLE_SECONDS)
}

/// Keeps the index up to date while the person, every profile and the voice are idle.
pub fn start(app: tauri::AppHandle) {
    tauri::async_runtime::spawn(async move {
        let mut listed: Option<Instant> = None;
        let mut seer = Looking::default();
        loop {
            tokio::time::sleep(Duration::from_secs(5)).await;
            let on = finder(&app).is_ok_and(|finder| finder.settings().enabled);
            if !on { listed = None; continue; }
            loop {
                let since = crate::avatar_mind::now_ms();
                if !crate::avatar_activity::quiet(&app, idle_seconds()).await { break; }
                let work = app.clone();
                let fresh = listed.is_some_and(|at| at.elapsed() < LIST_AGAIN);
                match tauri::async_runtime::spawn_blocking(move || turn(&work, fresh, since)).await {
                    Ok(Ok(Turn::Listed)) => listed = Some(Instant::now()),
                    Ok(Ok(Turn::More)) => {}
                    Ok(Ok(Turn::Done)) => {
                        // Words come first; pictures take longer and wait for a model.
                        match describe_one(&app, &mut seer, since).await {
                            Ok(true) => {}
                            Ok(false) => break,
                            Err(error) => { eprintln!("[file-search] {error}"); break; }
                        }
                    }
                    Ok(Err(error)) => { eprintln!("[file-search] {error}"); break; }
                    Err(error) => { eprintln!("[file-search] {error}"); break; }
                }
            }
        }
    });
}

/// The model that describes pictures, looked for again now and then while there is none.
#[derive(Default)]
struct Looking { seer: Option<crate::file_vision::Seer>, tried: Option<Instant>, failures: u32 }

impl Looking {
    async fn look(&mut self, app: &tauri::AppHandle, since: u64) {
        *self = tokio::select! {
            seer = crate::file_vision::find(app) => Self { seer, tried: Some(Instant::now()), failures: 0 },
            () = crate::avatar_activity::until_interrupted(since) => Self::default(),
        };
    }
}

/// Describes one picture. `false` when there is nothing to do now.
async fn describe_one(app: &tauri::AppHandle, looking: &mut Looking, since: u64) -> Result<bool, String> {
    let (work, stop) = (app.clone(), move || !crate::avatar_activity::interrupted(since));
    let Some(picture) = finder(app)?.next_undescribed()? else { return Ok(false); };
    if looking.seer.is_none() {
        if looking.tried.is_some_and(|at| at.elapsed() < LOOK_AGAIN) { return Ok(false); }
        looking.look(app, since).await;
    }
    let Some(seer) = looking.seer.clone() else { return Ok(false); };
    let path = picture.path.to_string_lossy().into_owned();
    let small = tauri::async_runtime::spawn_blocking(move || apart(&["picture", &path, "640"], &stop)).await.map_err(|e| e.to_string())?;
    // Stopped half way: it stays first in line.
    let Ok(small) = small else { return Ok(false); };
    let Some(small) = small else { finder(&work)?.keep_description(&picture, None)?; return Ok(true); };
    let shown = tokio::select! {
        shown = crate::file_vision::describe(app, &seer, &small) => shown,
        // Dropping the request also stops the model.
        () = crate::avatar_activity::until_interrupted(since) => return Ok(false),
    };
    match shown {
        Ok(shown) => { looking.failures = 0; finder(app)?.keep_description(&picture, Some(&shown))?; Ok(true) }
        Err(_) if looking.failures < 2 => { looking.failures += 1; Ok(false) }
        Err(error) => {
            looking.look(app, since).await;
            // The model still sees, so it is this picture it cannot describe.
            if looking.seer.is_none() { return Err(error); }
            finder(app)?.keep_description(&picture, None)?;
            Ok(true)
        }
    }
}

enum Turn { Listed, More, Done }

/// About two seconds of work, given up at once when the computer is needed.
fn turn(app: &tauri::AppHandle, fresh: bool, since: u64) -> Result<Turn, String> {
    let started = Instant::now();
    let go_on = || started.elapsed() < Duration::from_secs(2) && !crate::avatar_activity::interrupted(since);
    // A person who changes the folders starts a new listing.
    let fresh = fresh && finder(app)?.progress()?.listed;
    while go_on() {
        if !fresh {
            let held = Instant::now();
            if finder(app)?.list(&|| held.elapsed() < TURN)? { return Ok(Turn::Listed); }
        } else {
            let Some(file) = finder(app)?.next_unread()? else { return Ok(Turn::Done); };
            let reading = file.read(&|path| {
                apart(&["read", &path.to_string_lossy()], &|| !crate::avatar_activity::interrupted(since)).map(|bytes| bytes.map(|bytes| String::from_utf8_lossy(&bytes).into_owned()))
            });
            // Stopped half way: it stays first in line.
            let Ok(contents) = reading else { return Ok(Turn::More); };
            finder(app)?.keep(&file, contents)?;
        }
        // Lets a search that is waiting go first.
        std::thread::sleep(Duration::from_millis(2));
    }
    Ok(Turn::More)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_program_is_shown_in_its_folder_instead_of_started() {
        for name in ["invoice.pdf.exe", "photo.scr", "notes.LNK", "setup.command", "report.docm"] { assert!(runs(Path::new(name)), "{name}"); }
        assert_eq!(plain(Path::new(r"\\?\C:\a")), r"C:\a");
        assert_eq!(plain(Path::new(r"\\?\UNC\host\a")), r"\\host\a");
        for name in ["invoice.pdf", "photo.jpg", "notes.txt", "sheet.xlsx"] { assert!(!runs(Path::new(name)), "{name}"); }
    }
}
