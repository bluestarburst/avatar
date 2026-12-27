//! `avatar motion …` and `avatar background …`: the overlay plays motion scripts
//! (keyframed poses with props) that agents can write on demand. Built-in
//! motions live in the renderer (`motionLibrary.mjs`); saved ones are small
//! JSON files under `<appData>/avatar-motions/`. The overlay validates every
//! script before it plays and answers through `assistant_desktop_ctl_ui_reply`.
use serde_json::{json, Value};
use std::{path::PathBuf, time::Duration};
use tauri::{Emitter, Manager};

pub const MOTION_EVENT: &str = "assistant-avatar-motion";
/// Kept equal to `BUILTIN_MOTION_NAMES` in the renderer's motion library; a
/// renderer test reads this list.
pub const BUILTIN_MOTIONS: &[&str] = &[
    "think", "read", "write", "type", "talk", "story", "investigate", "stretch", "hum", "sip", "phone", "levitate",
    "pushups", "clap", "yawn", "shrug", "nod", "present", "carry", "point", "wave",
    "cloud", "cloud-laugh", "belly", "wiggle", "drift", "swim", "cheer", "swoop", "peer", "tour", "scold", "perch-lean",
];
/// Places to go rather than things to do, played by name in the same way; the
/// same renderer test compares them with `space.ts`.
pub const PLACES: &[&str] = &["come-close", "go-far", "hide"];
/// What she does with the person's own windows, played by name too. The overlay checks the
/// person's setting (`avatar_mode::may_move_windows`) and picks the window; the renderer test
/// compares these with `windowGesture.ts`.
pub const WINDOW_ACTS: &[&str] = &["move-window", "carry-window", "resize-window", "put-window-back"];

/// Everything she can act out with her own body, for a gesture cue too.
pub fn builtin() -> impl Iterator<Item = &'static str> {
    BUILTIN_MOTIONS.iter().chain(PLACES).copied()
}

/// Every name that plays without a script of its own.
fn known() -> impl Iterator<Item = &'static str> {
    builtin().chain(WINDOW_ACTS.iter().copied())
}
const MAX_SAVED: usize = 200;
const MAX_BYTES: usize = 64 * 1024;

fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 40
        && name.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        && !name.starts_with('-')
}

fn directory(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(app.path().app_data_dir().map_err(|e| e.to_string())?.join("avatar-motions"))
}

fn saved_path(app: &tauri::AppHandle, name: &str) -> Result<PathBuf, String> {
    if !valid_name(name) {
        return Err("A motion name is 1–40 lowercase letters, digits or dashes.".into());
    }
    Ok(directory(app)?.join(format!("{name}.json")))
}

/// Structure the desktop checks before handing a script over; the overlay does the rest.
fn check_script(motion: &Value) -> Result<String, String> {
    let text = serde_json::to_string(motion).map_err(|e| e.to_string())?;
    if text.len() > MAX_BYTES {
        return Err("A motion must be at most 64 KiB.".into());
    }
    let name = motion.get("name").and_then(Value::as_str).unwrap_or_default();
    if !valid_name(name) {
        return Err("A motion needs a name of 1–40 lowercase letters, digits or dashes.".into());
    }
    if !motion.get("keys").is_some_and(Value::is_array) {
        return Err("A motion needs a keys array.".into());
    }
    Ok(name.to_string())
}

async fn send(app: &tauri::AppHandle, payload: Value) -> Result<Value, String> {
    if app.get_webview_window("avatar").is_none() {
        return Err("The avatar overlay is not open. Turn the avatar on from the tray first.".into());
    }
    crate::ctl_ui::request_window(app, "avatar", MOTION_EVENT, payload, Duration::from_secs(10)).await
}

pub fn list(app: &tauri::AppHandle) -> Result<Value, String> {
    let mut saved = Vec::new();
    if let Ok(entries) = std::fs::read_dir(directory(app)?) {
        for entry in entries.flatten() {
            let path = entry.path();
            let Some(name) = path.file_stem().and_then(|s| s.to_str()).filter(|n| valid_name(n)) else { continue };
            if path.extension().and_then(|e| e.to_str()) != Some("json") {
                continue;
            }
            let label = std::fs::read_to_string(&path)
                .ok()
                .and_then(|text| serde_json::from_str::<Value>(&text).ok())
                .and_then(|value| value.get("label").and_then(Value::as_str).map(str::to_string));
            saved.push(json!({ "name": name, "label": label }));
        }
    }
    saved.sort_by(|a, b| a["name"].as_str().cmp(&b["name"].as_str()));
    Ok(json!({ "builtin": known().collect::<Vec<_>>(), "saved": saved }))
}

pub async fn play(app: &tauri::AppHandle, name: Option<String>, motion: Option<Value>, seconds: Option<f64>, save: bool) -> Result<Value, String> {
    // She can stay somewhere for an hour; an act is over in two minutes.
    let most = if name.as_deref().is_some_and(|n| PLACES.contains(&n)) { 3600.0 } else { 120.0 };
    let seconds = seconds.filter(|s| s.is_finite()).map(|s| s.clamp(0.5, most));
    let payload = match (name, motion) {
        (_, Some(motion)) => {
            check_script(&motion)?;
            json!({ "kind": "play", "motion": motion, "seconds": seconds })
        }
        (Some(name), None) => {
            // A saved motion wins over a built-in of the same name.
            let path = saved_path(app, &name)?;
            match std::fs::read_to_string(&path) {
                Ok(text) => json!({ "kind": "play", "motion": serde_json::from_str::<Value>(&text).map_err(|e| format!("Saved motion {name} is unreadable: {e}"))?, "seconds": seconds }),
                Err(_) if known().any(|n| n == name) => json!({ "kind": "play", "name": name, "seconds": seconds }),
                Err(_) => return Err(format!("There is no motion named {name}. `avatar motion list` shows them.")),
            }
        }
        (None, None) => return Err("Name a motion or supply a script.".into()),
    };
    let supplied = payload.get("motion").cloned();
    // Check a save before playing, so a refused save never reports a started motion.
    let target = match (save, &supplied) {
        (false, _) => None,
        (true, None) => return Err("--save needs a motion script, not a name.".into()),
        (true, Some(motion)) => {
            let name = check_script(motion)?;
            if known().any(|n| n == name) {
                return Err(format!("{name} is a built-in motion; save yours under another name."));
            }
            let dir = directory(app)?;
            let path = saved_path(app, &name)?;
            let count = std::fs::read_dir(&dir).map(|entries| entries.count()).unwrap_or(0);
            if !path.exists() && count >= MAX_SAVED {
                return Err(format!("{MAX_SAVED} motions are saved already; remove one with `avatar motion remove <name>`."));
            }
            Some((name, dir, path))
        }
    };
    // The overlay validates the script fully; only a script it played is saved.
    let result = send(app, payload).await?;
    if let (Some((name, dir, path)), Some(motion)) = (target, supplied) {
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let partial = dir.join(format!(".{name}.json.partial"));
        std::fs::write(&partial, serde_json::to_vec_pretty(&motion).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
        std::fs::rename(&partial, &path).map_err(|e| e.to_string())?;
        return Ok(json!({ "playing": result, "saved": name }));
    }
    Ok(json!({ "playing": result }))
}

pub async fn stop(app: &tauri::AppHandle) -> Result<Value, String> {
    send(app, json!({ "kind": "stop" })).await
}

/// The computer-use actions she acts out. Listing and waiting have nothing to show.
const DRIVE_ACTIONS: &[&str] = &[
    "capture", "click", "double_click", "right_click", "middle_click", "drag", "scroll", "type", "key", "set_value", "focus_app",
];

#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DriveStep {
    /// `aim` before the action runs, then `done` or `failed`; `end` sends her home.
    stage: String,
    #[serde(default)]
    action: String,
    #[serde(default)]
    direction: Option<String>,
    #[serde(default)]
    app: Option<String>,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    pid: Option<u32>,
    #[serde(default)]
    window_id: Option<i64>,
    /// A control's x, y, width, height in screen pixels.
    #[serde(default)]
    screen: Option<[f64; 4]>,
    /// Or a point on a screenshot of the window, with that screenshot's size.
    #[serde(default)]
    point: Option<[f64; 2]>,
    #[serde(default)]
    size: Option<[f64; 2]>,
}

fn drive_step(step: &Value) -> Result<DriveStep, String> {
    let step: DriveStep = serde_json::from_value(step.clone()).map_err(|e| format!("Invalid drive step: {e}"))?;
    if !["aim", "done", "failed", "end"].contains(&step.stage.as_str()) {
        return Err("A drive step's stage is aim, done, failed or end.".into());
    }
    if step.stage != "end" && !DRIVE_ACTIONS.contains(&step.action.as_str()) {
        return Err(format!("A drive step's action is one of {}.", DRIVE_ACTIONS.join(", ")));
    }
    if step.direction.as_deref().is_some_and(|d| !["up", "down", "left", "right"].contains(&d)) {
        return Err("A drive step's direction is up, down, left or right.".into());
    }
    let sane = |v: &f64| v.is_finite() && v.abs() <= 65536.0;
    if !(step.screen.iter().flatten().all(sane) && step.point.iter().flatten().all(sane) && step.size.iter().flatten().all(|v| sane(v) && *v >= 1.0)) {
        return Err("A drive step's position is out of range.".into());
    }
    Ok(step)
}

/// Show one step of the work Hermes is doing in another application. Hermes owns
/// the action; this only moves her to it and tells the overlay what to act out.
pub async fn drive(app: &tauri::AppHandle, step: &Value) -> Result<Value, String> {
    use tauri_plugin_assistant_avatar_overlay::{set_errand, ErrandAt, ErrandTarget};
    let step = drive_step(step)?;
    if app.get_webview_window("avatar").is_none() {
        return Ok(json!({ "shown": false }));
    }
    // She comes to the computer she works on (`characterPresence.ts`).
    let _ = app.emit_to("main", "assistant-character-working", step.stage != "end");
    let found = if step.stage == "end" {
        // The overlay finishes the last act and then sends her home itself.
        false
    } else {
        let at = match (step.screen, step.point, step.size) {
            (Some(rect), ..) => Some(ErrandAt::Screen(rect)),
            (None, Some(point), Some(size)) => Some(ErrandAt::Image { point, size }),
            _ => None,
        };
        set_errand(app, Some(ErrandTarget { app: step.app, title: step.title, pid: step.pid, window_id: step.window_id, at })).await?
    };
    let precise = step.screen.is_some() || step.point.is_some();
    send(app, json!({ "kind": "drive", "stage": step.stage, "action": step.action, "direction": step.direction, "found": found, "precise": precise })).await
}

pub fn remove(app: &tauri::AppHandle, name: &str) -> Result<Value, String> {
    let path = saved_path(app, name)?;
    match std::fs::remove_file(&path) {
        Ok(()) => Ok(json!({ "removed": name })),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Err(format!("No saved motion named {name}.")),
        Err(e) => Err(e.to_string()),
    }
}

/// All the overlay is ever told about her free time. A closed list, so no title, file name or page can reach it.
pub const OWN_TIME: &[&str] = &["choosing", "searching", "reading", "writing", "tinkering", "stuck", "pleased", "again", "interrupted"];

/// Shows what kind of thing she is doing in her free time, for as long as that run may last.
pub async fn own_time(app: &tauri::AppHandle, doing: &str, seconds: u64) -> Result<Value, String> {
    if !OWN_TIME.contains(&doing) {
        return Err(format!("Free time looks like one of: {}.", OWN_TIME.join(", ")));
    }
    if app.get_webview_window("avatar").is_none() {
        return Ok(json!({ "shown": false }));
    }
    send(app, json!({ "kind": "background", "work": doing, "seconds": seconds })).await
}

pub async fn background(app: &tauri::AppHandle, kind: Option<String>, seconds: Option<f64>) -> Result<Value, String> {
    if kind.as_deref().is_some_and(|k| k != "explore" && k != "research") {
        return Err("Background work is explore or research.".into());
    }
    let seconds = seconds.filter(|s| s.is_finite()).unwrap_or(600.0).clamp(10.0, 3600.0);
    send(app, json!({ "kind": "background", "work": kind, "seconds": seconds })).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_drive_step_shows_where_and_what_but_cannot_carry_text() {
        let step = drive_step(&json!({"stage": "aim", "action": "click", "app": "notepad", "screen": [10, 20, 80, 30]})).unwrap();
        assert_eq!((step.stage.as_str(), step.screen), ("aim", Some([10.0, 20.0, 80.0, 30.0])));
        assert!(drive_step(&json!({"stage": "end"})).is_ok());
        for bad in [
            json!({"stage": "aim", "action": "type", "text": "secret"}),
            json!({"stage": "aim", "action": "launch"}),
            json!({"stage": "go", "action": "click"}),
            json!({"stage": "done", "action": "scroll", "direction": "sideways"}),
            json!({"stage": "aim", "action": "click", "point": [1, 2], "size": [0, 0]}),
        ] {
            assert!(drive_step(&bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn a_window_act_plays_by_name_but_is_no_gesture() {
        assert!(known().any(|n| n == "carry-window") && !builtin().any(|n| n == "carry-window"));
    }

    #[test]
    fn names_and_scripts_are_checked_before_they_reach_the_overlay() {
        assert!(valid_name("pushups") && valid_name("wave-2") && !valid_name("-x") && !valid_name("Big") && !valid_name("a/b"));
        assert!(check_script(&json!({"name": "dance", "keys": []})).is_ok());
        assert!(check_script(&json!({"name": "../x", "keys": []})).is_err());
        assert!(check_script(&json!({"name": "dance"})).is_err());
        assert!(check_script(&json!({"name": "dance", "keys": [], "pad": "x".repeat(MAX_BYTES)})).is_err());
    }
}
