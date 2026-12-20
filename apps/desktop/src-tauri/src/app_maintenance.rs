//! Signed app updates belong to this shell, never to Hermes or a remote tool.
use sha2::{Digest, Sha256};
use serde::{Deserialize, Serialize};
use std::{fs, io::Write, path::Path, sync::{atomic::{AtomicBool, Ordering}, OnceLock}, time::{Duration, SystemTime, UNIX_EPOCH}};
use tauri::{Manager, AppHandle};
use tauri_plugin_updater::{Update, UpdaterExt};

const REQUEST_LIFETIME_MS: u64 = 10 * 60 * 1000;
const RETENTION_MS: u64 = 24 * 60 * 60 * 1000;
const MAX_RECORDS: usize = 512;
static ARMED: AtomicBool = AtomicBool::new(false);
pub(crate) fn set_armed(value: bool) { ARMED.store(value, Ordering::Release); }
pub(crate) fn is_armed() -> bool { ARMED.load(Ordering::Acquire) }
fn instance() -> &'static str { static ID: OnceLock<String> = OnceLock::new(); ID.get_or_init(|| uuid::Uuid::new_v4().to_string()) }
fn now() -> u64 { SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as u64 }

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Actor { pub device_id: String, pub host_device_id: String, pub pairing_epoch: String }

#[derive(Clone, Debug, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub enum Request {
    Check {}, Status {},
    #[serde(rename_all = "camelCase")]
    PrepareUpdate { operation_id: String, issued_at_ms: u64, expected_version: String },
    #[serde(rename_all = "camelCase")]
    PrepareRestart { operation_id: String, issued_at_ms: u64 },
    #[serde(rename_all = "camelCase")]
    Execute { operation_id: String },
    #[serde(rename_all = "camelCase")]
    Finalize { operation_id: String },
    #[serde(rename_all = "camelCase")]
    Cancel { operation_id: String },
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ResultStatus {
    product: String, current_version: String, available_version: Option<String>,
    operation_id: Option<String>, phase: String, message: String,
}
#[derive(Clone, Debug, Deserialize, Serialize)]
struct Record {
    id: String, actor: Option<Actor>, issued: u64, instance: String, action: String,
    expected_version: Option<String>, phase: String,
}
#[derive(Default)]
pub struct State { inner: tokio::sync::Mutex<Option<Prepared>> }
struct Prepared { record: Record, update: Option<Update>, bytes: Option<tempfile::NamedTempFile>, digest: Option<Vec<u8>> }

fn verify_actor(app: &AppHandle, actor: &Option<Actor>) -> Result<(), String> {
    if let Some(actor) = actor {
        if actor.device_id.len() > 128 || actor.host_device_id.len() > 128 || actor.pairing_epoch.len() > 128 { return Err("Update device identity is invalid.".into()); }
        let response = assistant_conversation_store::execute_pairing(app,
            assistant_conversation_store::PairingRepositoryRequest::GetPairedDevice { device_id: actor.device_id.clone() })?;
        let record: assistant_conversation_store::PairingDeviceRecord = serde_json::from_value(response.payload)
            .map_err(|_| "This device is no longer paired with the host.")?;
        if record.host_device_id != actor.host_device_id || record.revoked_at.is_some() || record.pairing_epoch.as_deref() != Some(&actor.pairing_epoch) {
            return Err("This device is no longer paired with the host.".into());
        }
    }
    Ok(())
}
fn phase_message(phase: &str) -> String {
    match phase {
        "ready" => "Ready. The host will restart only after your confirmation.",
        "armed" | "restarting" => "Restart requested. Reconnect and refresh status to confirm completion.",
        "succeeded" => "The host restarted successfully.",
        "busy" => "The host is working or has an active voice session. Finish that work before restarting.",
        "failed" => "The prepared update could not be installed. The current app is unchanged.",
        "interrupted" => "The update did not finish. Your current app is unchanged; check for updates when you are ready.",
        _ => "Check for signed updates to this host’s running app.",
    }.into()
}

fn status(app: &AppHandle, record: Option<&Record>) -> ResultStatus {
    let phase = record.map(|r| if r.phase == "armed" { "restarting" } else { r.phase.as_str() }).unwrap_or("idle");
    ResultStatus {
        product: app.config().product_name.clone().unwrap_or_else(|| app.package_info().name.clone()), current_version: app.package_info().version.to_string(),
        available_version: record.and_then(|r| r.expected_version.clone()),
        operation_id: record.map(|r| r.id.clone()), phase: phase.into(),
        message: phase_message(record.map(|r| r.phase.as_str()).unwrap_or("idle")),
    }
}
fn load(path: &Path) -> Result<Vec<Record>, String> {
    if !path.exists() { return Ok(vec![]); }
    let bytes = fs::read(path).map_err(|e| e.to_string())?;
    if bytes.len() > 1024 * 1024 { return Err("Update journal exceeds its storage limit.".into()); }
    serde_json::from_slice(&bytes).map_err(|_| "Update journal is invalid.".into())
}
fn save(path: &Path, records: &mut Vec<Record>, record: Record, clock: u64) -> Result<(), String> {
    records.retain(|r| r.id != record.id && clock.saturating_sub(r.issued) <= RETENTION_MS);
    if records.len() >= MAX_RECORDS { return Err("Too many recent host update requests. Try again later.".into()); }
    records.push(record);
    let parent = path.parent().ok_or("Update journal path is invalid.")?;
    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    #[cfg(unix)] { use std::os::unix::fs::PermissionsExt; fs::set_permissions(parent, fs::Permissions::from_mode(0o700)).map_err(|e| e.to_string())?; }
    let mut file = tempfile::NamedTempFile::new_in(parent).map_err(|e| e.to_string())?;
    file.write_all(&serde_json::to_vec(records).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    file.as_file().sync_all().map_err(|e| e.to_string())?;
    file.persist(path).map_err(|e| e.to_string())?;
    #[cfg(unix)] { fs::File::open(parent).and_then(|directory| directory.sync_all()).map_err(|e| e.to_string())?; }
    Ok(())
}
fn recover(record: &mut Record, current: &str, generation: &str, clock: u64) {
    if record.instance != generation {
        if record.phase == "restarting" {
            record.phase = if record.action == "restart" || record.expected_version.as_deref() == Some(current) { "succeeded" } else { "interrupted" }.into();
        } else if record.phase == "ready" || record.phase == "armed" { record.phase = "interrupted".into(); }
    } else if record.phase == "ready" && clock.saturating_sub(record.issued) > REQUEST_LIFETIME_MS {
        record.phase = "interrupted".into();
    }
}
fn existing(records: &[Record], id: &str, actor: &Option<Actor>) -> Result<Option<Record>, String> {
    let record = records.iter().find(|r| r.id == id);
    if record.is_some_and(|r| &r.actor != actor) { return Err("Update request belongs to another device.".into()); }
    Ok(record.cloned())
}

pub async fn handle(app: AppHandle, request: Request, actor: Option<Actor>) -> Result<ResultStatus, String> {
    if !matches!(request, Request::Finalize { .. } | Request::Cancel { .. }) { verify_actor(&app, &actor)?; }
    let state = app.state::<State>();
    // Exactly one preparation/install owner. SDK timeout bounds network work;
    // clients never repair transport or resend a restart on an uncertain result.
    let mut prepared = state.inner.try_lock().map_err(|_| "Another host update request is in progress.")?;
    let path = app.path().app_local_data_dir().map_err(|e| e.to_string())?.join("app-maintenance/requests.json");
    let mut records = load(&path)?;
    let version = app.package_info().version.to_string();
    let clock = now();
    for record in &mut records { recover(record, &version, instance(), clock); }
    if matches!(request, Request::Status { .. }) {
        return Ok(status(&app, records.iter().rev().find(|r| r.actor == actor)));
    }
    if matches!(request, Request::Check { .. }) {
        // Channel blips must stay idle: the checker never fails the Settings
        // surface, and the running app stays usable.
        let mut result = status(&app, None);
        match app.updater_builder().timeout(Duration::from_secs(30)).build() {
            Err(_) => {
                result.message = "Update checking is unavailable in this build. Your current app stays active.".into();
            }
            Ok(updater) => match updater.check().await {
                Ok(update) => {
                    result.available_version = update.map(|u| u.version);
                    result.message = if result.available_version.is_some() {
                        "A signed update is available."
                    } else {
                        "This host is up to date."
                    }.into();
                }
                Err(_) => {
                    result.message = "Could not reach the signed release channel right now. Try again later; your current app stays active.".into();
                }
            },
        }
        return Ok(result);
    }
    let (id, issued, expected, action) = match &request {
        Request::PrepareUpdate { operation_id, issued_at_ms, expected_version } => (operation_id, *issued_at_ms, Some(expected_version.clone()), "update"),
        Request::PrepareRestart { operation_id, issued_at_ms } => (operation_id, *issued_at_ms, None, "restart"),
        Request::Execute { operation_id } | Request::Finalize { operation_id } | Request::Cancel { operation_id } => (operation_id, 0, None, ""),
        _ => unreachable!(),
    };
    if expected.as_ref().is_some_and(|version| version.is_empty() || version.len() > 80) { return Err("Update version is invalid.".into()); }
    uuid::Uuid::parse_str(id).map_err(|_| "Update request identity is invalid.")?;
    let found = existing(&records, id, &actor)?;
    if !action.is_empty() {
        if let Some(record) = found {
            if record.action != action || record.issued != issued || record.expected_version != expected { return Err("Update request identity was reused for a different action.".into()); }
            return Ok(status(&app, Some(&record)));
        }
        if issued > clock.saturating_add(60_000) || clock.saturating_sub(issued) > REQUEST_LIFETIME_MS {
            return Err("Update request expired. Check the device’s clock and try again.".into());
        }
        if is_armed() { return Err("The host is restarting.".into()); }
        if prepared.as_ref().is_some_and(|p| now().saturating_sub(p.record.issued) <= REQUEST_LIFETIME_MS && p.record.phase == "ready") {
            return Err("Another update is ready for confirmation. Finish that request or wait ten minutes.".into());
        }
        let mut record = Record { id: id.clone(), actor: actor.clone(), issued, instance: instance().into(), action: action.into(), expected_version: expected.clone(), phase: "interrupted".into() };
        // A crash cannot replay preparation or an install. Persist before IO.
        save(&path, &mut records, record.clone(), clock)?;
        let update_result = async {
            if action == "restart" { return Ok((None, None, None)); }
            let update = app.updater_builder().timeout(Duration::from_secs(120)).build().map_err(|e| e.to_string())?.check().await
                .map_err(|_| "Unable to check signed updates.")?.ok_or("The offered update is no longer available.")?;
            if Some(&update.version) != expected.as_ref() { return Err("The available release changed. Check for updates again.".into()); }
            let bytes = update.download(|_, _| {}, || {}).await.map_err(|_| "Update download or signature verification failed.")?;
            let mut file = tempfile::NamedTempFile::new_in(path.parent().unwrap()).map_err(|e| e.to_string())?;
            file.write_all(&bytes).map_err(|e| e.to_string())?;
            file.as_file().sync_all().map_err(|e| e.to_string())?;
            Ok::<_, String>((Some(update), Some(file), Some(Sha256::digest(&bytes).to_vec())))
        }.await;
        match update_result {
            Ok((update, bytes, digest)) => {
                verify_actor(&app, &actor)?;
                record.phase = "ready".into();
                save(&path, &mut records, record.clone(), now())?;
                *prepared = Some(Prepared { record: record.clone(), update, bytes, digest });
            }
            // Download/channel problems are interrupted, not a failed install:
            // nothing was written over the running app.
            Err(_) => { record.phase = "interrupted".into(); save(&path, &mut records, record.clone(), now())?; }
        }
        return Ok(status(&app, Some(&record)));
    }
    let mut record = found.ok_or("Update request is unknown. Check for updates before restarting.")?;
    if record.phase != "ready" && record.phase != "armed" { return Ok(status(&app, Some(&record))); }
    let Some(pending) = prepared.as_mut().filter(|p| p.record.id == record.id && p.record.actor == actor) else {
        return Err("The prepared update is no longer available. Check for updates again.".into());
    };
    if matches!(request, Request::Execute { .. }) {
        if is_armed() { return Ok(status(&app, Some(&record))); }
        let retire_app = app.clone();
        let retire_actor = actor.clone();
        let retired = tauri::async_runtime::spawn_blocking(move || crate::hermes_backend::arm_app_maintenance(&retire_app, || verify_actor(&retire_app, &retire_actor))).await.map_err(|e| e.to_string())??;
        record.phase = if retired { "armed" } else { "busy" }.into();
        if let Err(error) = save(&path, &mut records, record.clone(), now()) {
            ARMED.store(false, Ordering::Release);
            crate::hermes_backend::resume_after_app_maintenance(&app)?;
            return Err(error);
        }
        pending.record = record.clone();
        return Ok(status(&app, Some(&record)));
    }
    if !is_armed() || record.phase != "armed" { return Err("The restart has not been authorized.".into()); }
    let cancelled = matches!(request, Request::Cancel { .. });
    if !cancelled {
        record.phase = "restarting".into();
        if let Err(error) = save(&path, &mut records, record.clone(), now()) {
            ARMED.store(false, Ordering::Release);
            crate::hermes_backend::resume_after_app_maintenance(&app)?;
            return Err(error);
        }
    }
    let installation = if cancelled { Err("Update cancelled.".into()) } else {
        verify_actor(&app, &actor).and_then(|_| {
            if let (Some(update), Some(file)) = (&pending.update, &pending.bytes) {
                let bytes = fs::read(file.path()).map_err(|e| e.to_string())?;
                if pending.digest.as_deref() != Some(Sha256::digest(&bytes).as_ref()) { return Err("Prepared update integrity changed.".into()); }
                update.install(bytes).map_err(|e| e.to_string())?;
            }
            Ok::<_, String>(())
        })
    };
    if installation.is_ok() { app.restart(); }
    record.phase = if cancelled { "interrupted" } else { "failed" }.into();
    let saved = save(&path, &mut records, record.clone(), now());
    *prepared = None;
    ARMED.store(false, Ordering::Release);
    let resumed = crate::hermes_backend::resume_after_app_maintenance(&app);
    saved?;
    resumed?;
    Ok(status(&app, Some(&record)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn journal_survives_restart_without_replaying_preparation_and_binds_the_device() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("maintenance/requests.json");
        let actor = Some(Actor { device_id: "phone".into(), host_device_id: "desktop".into(), pairing_epoch: "current-pair".into() });
        let record = Record { id: uuid::Uuid::new_v4().to_string(), actor: actor.clone(), issued: 1_000_000,
            instance: "old-process".into(), action: "update".into(), expected_version: Some("0.3.0".into()), phase: "ready".into() };
        let mut records = vec![];
        save(&path, &mut records, record.clone(), record.issued).unwrap();
        let mut restored = load(&path).unwrap();
        let mut found = existing(&restored, &record.id, &actor).unwrap().unwrap();
        recover(&mut found, "0.2.0", "new-process", record.issued + 1);
        assert_eq!(found.phase, "interrupted"); // A lost prepared package is not an update.
        assert!(existing(&restored, &record.id, &None).is_err());
        assert!(existing(&restored, &record.id, &Some(Actor { device_id: "phone".into(), host_device_id: "desktop".into(), pairing_epoch: "new-pair".into() })).is_err());
        for (phase, action, version, expected) in [
            ("armed", "update", "0.3.0", "interrupted"),
            ("restarting", "update", "0.2.0", "interrupted"),
            ("restarting", "update", "0.3.0", "succeeded"),
            ("restarting", "restart", "0.2.0", "succeeded"),
        ] {
            let mut next = record.clone(); next.phase = phase.into(); next.action = action.into();
            save(&path, &mut restored, next.clone(), next.issued + 1).unwrap();
            let mut reopened = load(&path).unwrap().pop().unwrap();
            recover(&mut reopened, version, "new-process", next.issued + 2);
            assert_eq!(reopened.phase, expected);
            assert_eq!(load(&path).unwrap().len(), 1); // Duplicate identities replace atomically.
        }
        let mut expired = record.clone();
        recover(&mut expired, "0.2.0", "old-process", record.issued + REQUEST_LIFETIME_MS + 1);
        assert_eq!(expired.phase, "interrupted");
        #[cfg(unix)] { use std::os::unix::fs::PermissionsExt;
            assert_eq!(fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        }
    }

    #[test]
    fn rejects_remote_installer_configuration_and_bounds_the_durable_journal() {
        assert!(serde_json::from_value::<Request>(serde_json::json!({"action":"check","url":"https://untrusted.example/install"})).is_err());
        assert!(serde_json::from_value::<Request>(serde_json::json!({"action":"prepare_update","operationId":"id","issuedAtMs":123,"expectedVersion":"0.3.0","command":"rm"})).is_err());
        let directory = tempfile::tempdir().unwrap(); let path = directory.path().join("maintenance/journal.json");
        let base = Record { id: "base".into(), actor: None, issued: 1000, instance: "instance".into(), action: "restart".into(), expected_version: None, phase: "interrupted".into() };
        let mut records: Vec<_> = (0..MAX_RECORDS).map(|i| Record { id: i.to_string(), ..base.clone() }).collect();
        assert!(save(&path, &mut records, base.clone(), 1001).is_err());
        save(&path, &mut records, Record { issued: RETENTION_MS + 2000, ..base }, RETENTION_MS + 2000).unwrap();
        assert_eq!(load(&path).unwrap().len(), 1);
    }

    #[test]
    fn soft_status_copy_keeps_the_running_app_and_avoids_checker_failure_language() {
        assert!(!phase_message("idle").to_lowercase().contains("fail"));
        assert!(phase_message("interrupted").contains("unchanged"));
        assert!(phase_message("failed").contains("unchanged"));
    }
}
