//! Files on the person's other computers. A question travels over the connection Avatar
//! already has between enrolled devices, and the computer that has the files answers it with
//! its own Fabric, index and choices. This file holds both ends: asking, and answering.
use crate::file_search::{finder, Preview, FIND_TOOL};
use assistant_file_finder::{manage::Outcome, report::plain_name, Found, OFF};
use assistant_file_receiver::{Answer, Receiver, Step};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{io::{Read, Seek, SeekFrom}, sync::{Mutex, MutexGuard, OnceLock}, time::Duration};
use tauri::Manager;

const READ_LIMIT: u64 = 1024 * 1024;

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Device {
    pub device_id: String,
    pub name: String,
    /// The system of this computer. Another computer's is not known, only its name.
    #[serde(skip)]
    platform: String,
    pub connected: bool,
    #[serde(default)]
    pub phone: bool,
    #[serde(default)]
    pub here: bool,
}

impl Device {
    pub(crate) fn elsewhere(&self) -> bool { !self.here && !self.device_id.is_empty() }

    /// An error for a question to a device that cannot answer.
    fn reach(&self) -> Result<(), String> { if self.connected { Ok(()) } else { Err(format!("{} is offline.", plain_name(&self.name))) } }
}

/// This computer first, then the person's other enrolled devices.
pub(crate) async fn all(app: &tauri::AppHandle) -> Result<Vec<Device>, String> {
    #[derive(Deserialize)]
    struct Known { devices: Vec<Device> }
    let here = Device { device_id: crate::device_identity::load_or_create(app)?, name: crate::computer_name::load().unwrap_or_else(|| "this computer".into()),
        platform: std::env::consts::OS.into(), connected: true, phone: false, here: true };
    let others = crate::ctl_ui::request(app, "call", Some("files.devices".into()), Value::Null).await.ok()
        .and_then(|known| serde_json::from_value::<Known>(known).ok()).map(|known| known.devices).unwrap_or_default();
    Ok(std::iter::once(here.clone()).chain(others.into_iter().filter(|other| other.device_id != here.device_id)).collect())
}

/// The devices a person means by "my laptop", "the PC", "here" or a name.
pub(crate) fn named(wanted: &str, devices: &[Device]) -> Vec<Device> {
    if let Some(device) = devices.iter().find(|device| device.device_id == wanted) { return vec![device.clone()]; }
    let words: Vec<String> = wanted.to_lowercase().split(|c: char| !c.is_alphanumeric()).filter(|word| !matches!(*word, "" | "my" | "the" | "on" | "computer" | "s" | "our" | "a")).map(str::to_owned).collect();
    if words.is_empty() || words.iter().any(|word| matches!(word.as_str(), "this" | "here")) { return devices.iter().filter(|device| device.here).cloned().collect(); }
    let name = |device: &Device| device.name.to_lowercase();
    let exact: Vec<Device> = devices.iter().filter(|device| words.iter().all(|word| name(device).contains(word.as_str()))).cloned().collect();
    if !exact.is_empty() { return exact; }
    let kind = |device: &Device| {
        let mac = device.platform == "macos" || name(device).contains("mac");
        let laptop = ["book", "laptop", "thinkpad", "surface"].iter().any(|one| name(device).contains(one));
        words.iter().any(|word| match word.as_str() {
            "phone" | "iphone" | "mobile" => device.phone,
            _ if device.phone => false,
            "mac" | "macbook" => mac,
            "laptop" | "notebook" => laptop,
            "windows" => device.platform == "windows" || device.platform.is_empty() && !mac && !name(device).contains("linux"),
            "pc" | "desktop" | "tower" => !mac && !laptop,
            _ => false,
        })
    };
    devices.iter().filter(|device| kind(device)).cloned().collect()
}

/// The one device the person means, or what to say instead.
pub(crate) fn one(wanted: &str, devices: &[Device]) -> Result<Device, String> {
    match named(wanted, devices).as_slice() {
        [device] => Ok(device.clone()),
        found => Err(format!("{} {}.", if found.is_empty() { "No device has that name. Ask which one the person means:" } else { "Several devices match. Ask which one the person means:" },
            (if found.is_empty() { devices } else { found }).iter().map(|device| plain_name(&device.name)).collect::<Vec<_>>().join(", "))),
    }
}

/// Asks another device. It decides for itself what it answers.
pub(crate) async fn ask(app: &tauri::AppHandle, device: &Device, request: Value, limit: Duration) -> Result<Value, String> {
    device.reach()?;
    let call = crate::ctl_ui::request(app, "call", Some("files.request".into()), json!({ "deviceId": device.device_id, "request": request, "limitMs": limit.as_millis() as u64 }));
    tokio::time::timeout(limit + Duration::from_secs(5), call).await.map_err(|_| SLOW.to_string())?
}
pub(crate) const SLOW: &str = "That device did not answer in time.";

/// Only a device enrolled on this computer, and not one that was removed.
pub(crate) fn enrolled(app: &tauri::AppHandle, device: &str) -> Result<(), String> {
    use assistant_conversation_store::{execute_pairing, PairingDeviceRecord, PairingRepositoryRequest::GetPairedDevice};
    let pairing = execute_pairing(app, GetPairedDevice { device_id: device.into() })?;
    let record: PairingDeviceRecord = serde_json::from_value(pairing.payload).map_err(|_| "This device is not enrolled here.")?;
    if record.revoked_at.is_some() { return Err("This device's access was removed.".into()); }
    Ok(())
}

/// Both checks come before every answer and every piece of a file, so removing a device or
/// turning file search off also ends what is already running.
fn allowed(app: &tauri::AppHandle, device: &str) -> Result<(), String> {
    enrolled(app, device)?;
    if finder(app)?.settings().enabled { Ok(()) } else { Err(OFF.into()) }
}

#[derive(Deserialize)]
#[serde(tag = "do", rename_all = "camelCase", deny_unknown_fields)]
pub enum Asked {
    Find { request: String, limit: usize },
    Preview { id: String, request: String },
    Plan { change: Value },
    Change { plan: String },
    Offer { id: String },
    Take { from: String, id: String },
}

/// What this computer tells another enrolled device.
#[tauri::command]
pub async fn assistant_desktop_files_answer(app: tauri::AppHandle, device: String, request: Asked) -> Result<Value, String> {
    allowed(&app, &device)?;
    match request {
        Asked::Find { request, limit } => crate::fabric_tools::call(&app, FIND_TOOL, json!({ "request": request, "limit": limit }), Duration::from_secs(30)).await,
        Asked::Preview { id, request } => { let shown: Preview = crate::file_search::assistant_desktop_files_preview(app, id, request).await?; serde_json::to_value(shown).map_err(|e| e.to_string()) }
        Asked::Plan { change } => crate::file_changes::plan_for(&app, &device, change).await,
        Asked::Change { plan } => crate::file_changes::carry_out_for(&app, &device, &plan).await,
        Asked::Offer { id } => tauri::async_runtime::spawn_blocking(move || {
            let file = finder(&app)?.check(&id)?;
            let (sha256, size) = assistant_file_receiver::digest(&file.path).map_err(|_| "This file could not be read.")?;
            Ok(json!({ "name": file.found.name, "size": size, "sha256": sha256 }))
        }).await.map_err(|e| e.to_string())?,
        // The window fetches it. The computer it names checks this one the same way.
        Asked::Take { from, id: _ } => { enrolled(&app, &from)?; Ok(Value::Null) }
    }
}

/// One piece of a file that was offered.
#[tauri::command]
pub async fn assistant_desktop_files_read(app: tauri::AppHandle, device: String, id: String, offset: u64, length: u64) -> Result<tauri::ipc::Response, String> {
    allowed(&app, &device)?;
    tauri::async_runtime::spawn_blocking(move || {
        const FAILED: &str = "This file could not be read.";
        let path = finder(&app)?.check(&id)?.path;
        let mut file = std::fs::File::open(path).map_err(|_| FAILED)?;
        file.seek(SeekFrom::Start(offset)).map_err(|_| FAILED)?;
        let mut bytes = Vec::new();
        file.take(length.min(READ_LIMIT)).read_to_end(&mut bytes).map_err(|_| FAILED)?;
        Ok(tauri::ipc::Response::new(bytes))
    }).await.map_err(|e| e.to_string())?
}

fn receiver(app: &tauri::AppHandle) -> Result<MutexGuard<'static, Receiver>, String> {
    static RECEIVER: OnceLock<Mutex<Receiver>> = OnceLock::new();
    let parts = app.path().app_local_data_dir().map_err(|e| e.to_string())?.join("file-transfers");
    Ok(RECEIVER.get_or_init(|| Mutex::new(Receiver::new(parts))).lock().unwrap_or_else(|e| e.into_inner()))
}

/// Keeps a file this computer asked another one for. It lands in Downloads.
#[tauri::command]
pub async fn assistant_desktop_files_receive(app: tauri::AppHandle, transfer: String, step: Step) -> Result<Answer, String> {
    let folder = app.path().download_dir().map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || receiver(&app)?.step(&transfer, step, &folder)).await.map_err(|e| e.to_string())?
}

/// The bytes are the whole message, so a large file is not turned into text on the way.
#[tauri::command]
pub async fn assistant_desktop_files_write(app: tauri::AppHandle, request: tauri::ipc::Request<'_>) -> Result<(), String> {
    let transfer = request.headers().get("transfer").and_then(|value| value.to_str().ok()).ok_or("This file is no longer arriving.")?;
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else { return Err("The file could not be saved.".into()); };
    receiver(&app)?.write(transfer, bytes)
}

/// Opens a file that arrived, or shows it in its folder.
#[tauri::command]
pub async fn assistant_desktop_files_open_received(app: tauri::AppHandle, transfer: String, in_folder: bool) -> Result<(), String> {
    let path = receiver(&app)?.saved(&transfer)?;
    crate::file_search::show(&app, &path, in_folder)
}

/// Sends files to another device, which fetches them the way a person would.
pub(crate) async fn send(app: &tauri::AppHandle, files: Vec<Found>, to: &Device) -> Result<Vec<Outcome>, String> {
    let here = crate::device_identity::load_or_create(app)?;
    let mut outcomes = Vec::new();
    for file in files {
        let asked = ask(app, to, json!({ "do": "take", "from": here, "id": file.id }), Duration::from_secs(100)).await;
        outcomes.push(match asked {
            Ok(saved) => Outcome { name: saved["name"].as_str().unwrap_or(&file.name).into(), folder: Some(format!("{} on {}", saved["folder"].as_str().unwrap_or("Downloads"), to.name)), error: None },
            Err(error) => Outcome { name: file.name, folder: None, error: Some(if error.contains("in time") { format!("It is still on its way to {}.", to.name) } else { error }) },
        });
    }
    Ok(outcomes)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn device(name: &str, platform: &str) -> Device {
        Device { device_id: name.into(), name: name.into(), platform: platform.into(), connected: true, phone: platform == "ios", here: name == "STUDY-PC" }
    }

    #[test]
    fn a_computer_is_found_by_how_people_name_it() {
        let devices = [device("STUDY-PC", "windows"), device("Sam's MacBook Air", "macos"), device("Sam's iPhone", "ios"), device("Attic", "linux")];
        let names = |wanted: &str| named(wanted, &devices).into_iter().map(|device| device.name).collect::<Vec<_>>();
        for (wanted, found) in [("my laptop", vec!["Sam's MacBook Air"]), ("the MacBook", vec!["Sam's MacBook Air"]), ("mac", vec!["Sam's MacBook Air"]), ("study pc", vec!["STUDY-PC"]), ("this computer", vec!["STUDY-PC"]),
            ("here", vec!["STUDY-PC"]), ("my phone", vec!["Sam's iPhone"]), ("attic", vec!["Attic"]), ("windows", vec!["STUDY-PC"]), ("my desktop", vec!["STUDY-PC", "Attic"]), ("sam's", vec!["Sam's MacBook Air", "Sam's iPhone"]), ("garage", vec![])] {
            assert_eq!(names(wanted), found, "{wanted}");
        }
        assert_eq!(one("my laptop", &devices).unwrap().name, "Sam's MacBook Air");
        assert!(one("garage", &devices).unwrap_err().contains("STUDY-PC, Sam's MacBook Air"));
        assert!(one("sam's", &devices).unwrap_err().contains("Several"));
        let away = Device { connected: false, ..device("Attic", "linux") };
        assert_eq!(away.reach().unwrap_err(), "Attic is offline.");
    }

    #[test]
    fn a_request_another_device_sends_has_only_known_parts() {
        for bad in [json!({ "do": "read", "path": "C:\\" }), json!({ "do": "offer", "id": "a", "path": "C:\\" }), json!({ "do": "send", "id": "a", "transferId": "b" }), json!({ "do": "find", "request": "a" })] {
            assert!(serde_json::from_value::<Asked>(bad.clone()).is_err(), "{bad}");
        }
        assert!(serde_json::from_value::<Asked>(json!({ "do": "take", "from": "a", "id": "b" })).is_ok());
    }
}
