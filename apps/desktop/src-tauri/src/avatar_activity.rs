//! Whether the person and every profile are idle, and which background profile
//! may run now. A background job's gate script asks `avatar activity admit`;
//! Hermes skips the model unless it is admitted. While a run holds the claim,
//! any interaction or a priority job (the morning brief) cancels it through
//! Hermes' own `cron cancel`.
use serde_json::{json, Value};
use std::{collections::HashMap, sync::Mutex, time::Duration};

/// How long each background purpose may hold the claim, matching its job's limit.
pub fn max_seconds(profile: &str) -> u64 {
    if profile == "curiosity" { 900 } else { 600 }
}

#[derive(Debug, Clone, PartialEq)]
pub struct Claim {
    pub run_id: String,
    pub profile: String,
    pub until_ms: u64,
}

#[derive(Debug, Default)]
pub struct Activity {
    pub started_ms: u64,
    pub last_interaction_ms: u64,
    pub last_source: String,
    pub claim: Option<Claim>,
    /// A scheduled job that outranks background work (the brief) runs until then.
    pub priority_until_ms: u64,
    /// Hermes job IDs of this desktop's background profiles, from setup.
    pub jobs: HashMap<String, String>,
    pub last_cancel: Option<(String, String, &'static str)>,
    /// What the operating system last reported about the person, in any app.
    pub computer: Computer,
}

/// The person at the computer, whichever app they are using.
#[derive(Debug, Default, Clone, PartialEq)]
pub struct Computer {
    pub last_input_ms: u64,
    /// A full-screen app or a presentation: a film or a gamepad sends no input.
    pub full_screen: bool,
}

impl Computer {
    #[cfg(windows)]
    pub fn now(now: u64) -> Self {
        use windows_sys::Win32::{System::SystemInformation::GetTickCount, UI::{Input::KeyboardAndMouse::{GetLastInputInfo, LASTINPUTINFO},
            Shell::{SHQueryUserNotificationState, QUNS_BUSY, QUNS_PRESENTATION_MODE, QUNS_RUNNING_D3D_FULL_SCREEN}}};
        let mut input = LASTINPUTINFO { cbSize: std::mem::size_of::<LASTINPUTINFO>() as u32, dwTime: 0 };
        let mut state = 0;
        // SAFETY: both calls only fill the local values they are given.
        let (known, asked) = unsafe { (GetLastInputInfo(&mut input) != 0, SHQueryUserNotificationState(&mut state) >= 0) };
        let quiet = u64::from(unsafe { GetTickCount() }.wrapping_sub(input.dwTime));
        Self {
            last_input_ms: if known { now.saturating_sub(quiet) } else { 0 },
            full_screen: asked && matches!(state, QUNS_BUSY | QUNS_PRESENTATION_MODE | QUNS_RUNNING_D3D_FULL_SCREEN),
        }
    }

    #[cfg(target_os = "macos")]
    pub fn now(now: u64) -> Self {
        #[link(name = "CoreGraphics", kind = "framework")]
        extern "C" {
            fn CGEventSourceSecondsSinceLastEventType(state: i32, event: u32) -> f64;
        }
        // SAFETY: a plain query with the documented constants: combined session state (0), any input event (!0).
        let quiet = unsafe { CGEventSourceSecondsSinceLastEventType(0, u32::MAX) };
        Self { last_input_ms: if quiet.is_finite() && quiet >= 0.0 { now.saturating_sub((quiet * 1000.0) as u64) } else { 0 }, full_screen: false }
    }

    #[cfg(not(any(windows, target_os = "macos")))]
    pub fn now(_now: u64) -> Self {
        Self::default()
    }
}

/// What the open window reports about live work.
#[derive(Debug, Default, Clone, PartialEq)]
pub struct WindowSnapshot {
    pub open_runs: u64,
    pub streaming: u64,
    pub approvals: u64,
    pub voice_active: bool,
    pub last_input_ms: Option<u64>,
}

impl WindowSnapshot {
    pub fn parse(value: &Value) -> Result<Self, String> {
        let count = |key: &str| value.get(key).and_then(Value::as_u64).ok_or_else(|| format!("The window's activity has no {key}."));
        Ok(Self {
            open_runs: count("openRuns")?,
            streaming: count("streaming")?,
            approvals: count("approvals")?,
            voice_active: value.get("voiceActive").and_then(Value::as_bool).unwrap_or(false),
            last_input_ms: value.get("lastInputAtMs").and_then(Value::as_u64),
        })
    }
}

impl Activity {
    pub fn new(now: u64) -> Self {
        Self { started_ms: now, last_interaction_ms: now, last_source: "start".into(), ..Self::default() }
    }

    /// Seconds since the person last did anything, counting app start as activity.
    pub fn idle_seconds(&self, window: Option<&WindowSnapshot>, now: u64) -> u64 {
        let last = window.and_then(|w| w.last_input_ms).unwrap_or(0).max(self.last_interaction_ms).max(self.computer.last_input_ms).max(self.started_ms);
        now.saturating_sub(last) / 1000
    }

    fn live_claim(&self, now: u64) -> Option<&Claim> {
        self.claim.as_ref().filter(|claim| claim.until_ms > now)
    }

    /// Every reason this profile may not start now. Empty means admitted.
    pub fn refusals(&self, _profile: &str, idle_required: u64, window: Option<&WindowSnapshot>, now: u64) -> Vec<String> {
        let mut reasons = Vec::new();
        if let Some(claim) = self.live_claim(now) {
            reasons.push(format!("{} is already working in the background", claim.profile));
        }
        if self.priority_until_ms > now {
            reasons.push("a scheduled job is running".into());
        }
        let idle = self.idle_seconds(window, now);
        if idle < idle_required {
            reasons.push(format!("the person was active {idle}s ago (needs {idle_required}s)"));
        }
        if self.computer.full_screen {
            reasons.push("a full-screen app is open".into());
        }
        if let Some(window) = window {
            if window.open_runs > 0 || window.streaming > 0 {
                reasons.push("a conversation or teammate is working".into());
            }
            if window.approvals > 0 {
                reasons.push("an approval is waiting".into());
            }
            if window.voice_active {
                reasons.push("voice is active".into());
            }
        }
        reasons
    }

    /// Records an interaction. Returns the claim to cancel, if one was running.
    pub fn interact(&mut self, source: &str, now: u64) -> Option<Claim> {
        self.last_interaction_ms = self.last_interaction_ms.max(now);
        self.last_source = source.chars().take(32).collect();
        self.claim.take().filter(|claim| claim.until_ms > now)
    }

    /// The person came back, in any app, while this run was working.
    fn returned(&self, run_id: &str, since: u64) -> bool {
        self.claim.as_ref().is_some_and(|claim| claim.run_id == run_id) && (self.computer.full_screen || self.computer.last_input_ms > since)
    }

    /// A priority job started. Returns the claim to cancel, if one was running.
    pub fn priority(&mut self, seconds: u64, now: u64) -> Option<Claim> {
        self.priority_until_ms = self.priority_until_ms.max(now + seconds * 1000);
        self.claim.take().filter(|claim| claim.until_ms > now)
    }
}

fn state() -> &'static Mutex<Activity> {
    static STATE: std::sync::OnceLock<Mutex<Activity>> = std::sync::OnceLock::new();
    STATE.get_or_init(|| Mutex::new(Activity::new(crate::avatar_mind::now_ms())))
}

fn with<T>(change: impl FnOnce(&mut Activity) -> T) -> T {
    change(&mut state().lock().unwrap_or_else(|e| e.into_inner()))
}

// Serialize result persistence with interaction and release. A cancellation
// request may take seconds to reach Hermes, but revokes the claim immediately.
pub fn commit_result<T>(profile: &str, run_id: &str, save: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
    with(|activity| activity.commit_result(profile, run_id, crate::avatar_mind::now_ms(), save))
}

/// The same, telling the saver when the claim ends.
pub fn commit_claimed<T>(profile: &str, run_id: &str, save: impl FnOnce(u64) -> Result<T, String>) -> Result<T, String> {
    with(|activity| {
        let until = activity.claim.as_ref().map_or(0, |claim| claim.until_ms);
        activity.commit_result(profile, run_id, crate::avatar_mind::now_ms(), || save(until))
    })
}

impl Activity {
    fn commit_result<T>(&self, profile: &str, run_id: &str, now: u64, save: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
        if !self.live_claim(now).is_some_and(|claim| claim.profile == profile && claim.run_id == run_id) {
            return Err("Background work is no longer active.".into());
        }
        save()
    }
}

pub fn set_jobs(jobs: HashMap<String, String>) {
    with(|activity| activity.jobs = jobs);
}

/// Stops a running background job through Hermes and clears its pose.
fn cancel(app: &tauri::AppHandle, claim: Claim) {
    let job = with(|activity| {
        activity.last_cancel = Some((claim.run_id.clone(), claim.profile.clone(), "requested"));
        activity.jobs.get(&claim.profile).cloned()
    });
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        if claim.profile == "curiosity" {
            // Her notebook keeps the thing open, so she can pick it up again.
            let noted = crate::avatar_mind::end_doing(&app, &claim.run_id, "interrupted").unwrap_or_else(|error| {
                eprintln!("The interrupted activity was not noted: {error}");
                false
            });
            // The model is freed first: how she looks never holds up the cancel below.
            let window = app.clone();
            tauri::async_runtime::spawn(async move {
                let _ = if noted { crate::avatar_motion::own_time(&window, "interrupted", 10).await } else { crate::avatar_motion::background(&window, None, None).await };
            });
        }
        let status = if let Some(job) = job {
            match crate::hermes_backend::cancel_cron_run(&app, &claim.profile, &job).await {
                Ok(true) => "accepted",
                Ok(false) => "unconfirmed",
                Err(_) => "failed",
            }
        } else {
            "job unavailable"
        };
        with(|activity| {
            if let Some((id, _, state)) = &mut activity.last_cancel {
                if *id == claim.run_id { *state = status; }
            }
        });
        if status != "accepted" {
            eprintln!("Background claim revoked, Hermes cancellation {status} for {}", claim.profile);
        }
    });
}

/// The person did something: in the chat window, on the overlay, or from a controller.
pub fn mark(app: &tauri::AppHandle, source: &str) {
    if let Some(claim) = with(|activity| activity.interact(source, crate::avatar_mind::now_ms())) {
        cancel(app, claim);
    }
}

/// A scheduled job that outranks background work started (`avatar background research`).
pub fn priority(app: &tauri::AppHandle, seconds: u64) {
    if let Some(claim) = with(|activity| activity.priority(seconds, crate::avatar_mind::now_ms())) {
        cancel(app, claim);
    }
}

/// Stops this profile's run, if it has one: the owner switched it off or erased what it is doing.
pub fn stop(app: &tauri::AppHandle, profile: &str) {
    let claim = with(|activity| if activity.claim.as_ref().is_some_and(|claim| claim.profile == profile) { activity.claim.take() } else { None });
    if let Some(claim) = claim {
        cancel(app, claim);
    }
}

#[tauri::command]
pub fn assistant_desktop_activity_mark(app: tauri::AppHandle, source: String) {
    mark(&app, &source);
}

async fn window_snapshot(app: &tauri::AppHandle) -> Result<WindowSnapshot, String> {
    let payload = json!({ "kind": "call", "action": "activity.snapshot", "args": Value::Null });
    let value = crate::ctl_ui::request_window(app, "main", crate::ctl_ui::REQUEST_EVENT, payload, Duration::from_secs(8)).await?;
    WindowSnapshot::parse(&value)
}

/// Refreshes what the operating system knows about the person.
fn look() {
    let now = crate::avatar_mind::now_ms();
    let computer = Computer::now(now);
    with(|activity| activity.computer = computer);
}

/// Whether the person, every profile and the voice are idle. For small background work
/// on this computer that takes no claim and stops by itself when [`interrupted`].
pub async fn quiet(app: &tauri::AppHandle, idle_seconds: u64) -> bool {
    look();
    let idle = |window: Option<&WindowSnapshot>| with(|activity| activity.refusals("", idle_seconds, window, crate::avatar_mind::now_ms()).is_empty());
    // Cheap checks first, so a busy desktop never even asks the window.
    idle(None) && window_snapshot(app).await.is_ok_and(|window| idle(Some(&window)))
}

/// Whether the person came back or other background work began after `since`.
pub fn interrupted(since: u64) -> bool {
    look();
    let now = crate::avatar_mind::now_ms();
    with(|activity| activity.computer.full_screen || activity.last_interaction_ms > since || activity.computer.last_input_ms > since
        || activity.priority_until_ms > now || activity.live_claim(now).is_some())
}

pub async fn until_interrupted(since: u64) {
    while !interrupted(since) { tokio::time::sleep(std::time::Duration::from_millis(250)).await; }
}

/// Stops a run as soon as the person touches the computer, in any app.
fn watch(app: &tauri::AppHandle, run_id: String, since: u64) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_millis(500)).await;
            look();
            if with(|activity| activity.returned(&run_id, since)) {
                return mark(&app, "computer");
            }
            if !with(|activity| activity.live_claim(crate::avatar_mind::now_ms()).is_some_and(|claim| claim.run_id == run_id)) {
                return;
            }
        }
    });
}

/// `avatar activity`: idle time and anything keeping background work out.
pub async fn snapshot(app: &tauri::AppHandle) -> Result<Value, String> {
    let window = window_snapshot(app).await;
    look();
    let now = crate::avatar_mind::now_ms();
    Ok(with(|activity| {
        let live = window.as_ref().ok();
        json!({
            "idleSeconds": activity.idle_seconds(live, now),
            "lastSource": activity.last_source,
            "lastCancellation": activity.last_cancel.as_ref().map(|(_, profile, status)| json!({"profile":profile, "status":status})),
            "claim": activity.live_claim(now).map(|c| json!({ "profile": c.profile, "untilMs": c.until_ms })),
            "priorityRunning": activity.priority_until_ms > now,
            "window": match &window {
                Ok(w) => json!({ "openRuns": w.open_runs, "streaming": w.streaming, "approvals": w.approvals, "voiceActive": w.voice_active }),
                Err(error) => json!({ "error": error }),
            },
            "blocking": activity.refusals("", 0, live, now),
        })
    }))
}

/// Merge a background claim into the window's per-profile rows.
pub fn merge_profiles_status(mut window: Value, activity: &Value) -> Value {
    let claim_profile = activity
        .get("claim")
        .and_then(|claim| claim.get("profile"))
        .and_then(Value::as_str)
        .map(str::to_string);
    let priority = activity.get("priorityRunning").and_then(Value::as_bool).unwrap_or(false);
    if let Some(profiles) = window.get_mut("profiles").and_then(Value::as_array_mut) {
        for row in profiles {
            let Some(object) = row.as_object_mut() else { continue };
            let id = object.get("profileId").and_then(Value::as_str).unwrap_or("");
            let mut reasons: Vec<String> = object
                .get("reasons")
                .and_then(Value::as_array)
                .map(|items| items.iter().filter_map(Value::as_str).map(str::to_string).collect())
                .unwrap_or_default();
            if claim_profile.as_deref() == Some(id) && !reasons.iter().any(|r| r == "background_claim") {
                reasons.push("background_claim".into());
            }
            if priority && matches!(id, "curiosity" | "personality") && !reasons.iter().any(|r| r == "priority_job") {
                // Priority research blocks background profiles; surface it on those rows.
                reasons.push("priority_job".into());
            }
            let busy = object.get("busy").and_then(Value::as_bool).unwrap_or(false) || !reasons.is_empty();
            object.insert("busy".into(), json!(busy));
            object.insert("reasons".into(), json!(reasons));
        }
    }
    let desktop = json!({
        "idleSeconds": activity.get("idleSeconds").cloned().unwrap_or(json!(0)),
        "backgroundClaim": activity.get("claim").cloned().unwrap_or(Value::Null),
        "priorityRunning": priority,
        "blocking": activity.get("blocking").cloned().unwrap_or_else(|| json!([])),
    });
    if let Some(object) = window.as_object_mut() {
        object.insert("desktop".into(), desktop);
        object.insert("window".into(), activity.get("window").cloned().unwrap_or(json!({})));
        object.insert(
            "asOfMs".into(),
            json!(crate::avatar_mind::now_ms()),
        );
        object.insert(
            "next".into(),
            json!("Answer from this snapshot only; do not infer busy state from settings."),
        );
    }
    window
}

/// `avatar profiles status`: live busy/progress for every profile and open conversation.
pub async fn profiles_status(app: &tauri::AppHandle) -> Result<Value, String> {
    let activity = snapshot(app).await?;
    let payload = json!({ "kind": "call", "action": "profiles.status", "args": Value::Null });
    match crate::ctl_ui::request_window(app, "main", crate::ctl_ui::REQUEST_EVENT, payload, Duration::from_secs(8)).await {
        Ok(window) => Ok(merge_profiles_status(window, &activity)),
        Err(error) => Ok(json!({
            "asOfMs": crate::avatar_mind::now_ms(),
            "desktop": {
                "idleSeconds": activity.get("idleSeconds").cloned().unwrap_or(json!(0)),
                "backgroundClaim": activity.get("claim").cloned().unwrap_or(Value::Null),
                "priorityRunning": activity.get("priorityRunning").cloned().unwrap_or(json!(false)),
                "blocking": activity.get("blocking").cloned().unwrap_or_else(|| json!([])),
            },
            "window": activity.get("window").cloned().unwrap_or(json!({})),
            "profiles": [],
            "conversations": [],
            "error": error,
            "next": "Answer from this snapshot only; do not infer busy state from settings.",
        })),
    }
}

/// `avatar activity admit <profile>`: claims background time when everything is idle.
pub async fn admit(app: &tauri::AppHandle, profile: &str, idle_seconds: u64) -> Result<Value, String> {
    if !matches!(profile, "curiosity" | "personality") {
        return Err("Only the curiosity and personality profiles run in the background.".into());
    }
    let idle_seconds = idle_seconds.clamp(60, 3600);
    // Cheap checks first, so a busy desktop never even asks the window.
    look();
    let early = with(|activity| activity.refusals(profile, idle_seconds, None, crate::avatar_mind::now_ms()));
    if !early.is_empty() {
        return Ok(json!({ "admitted": false, "reasons": early }));
    }
    let window = match window_snapshot(app).await {
        Ok(window) => window,
        Err(error) => return Ok(json!({ "admitted": false, "reasons": [format!("the window did not report its activity: {error}")] })),
    };
    let now = crate::avatar_mind::now_ms();
    let run_id = uuid::Uuid::new_v4().to_string();
    let admitted = with(|activity| {
        let reasons = activity.refusals(profile, idle_seconds, Some(&window), now);
        if reasons.is_empty() {
            activity.claim = Some(Claim { run_id: run_id.clone(), profile: profile.into(), until_ms: now + max_seconds(profile) * 1000 });
        }
        reasons
    });
    if !admitted.is_empty() {
        return Ok(json!({ "admitted": false, "reasons": admitted }));
    }
    // A second's grace, since the operating system's clock is coarser than ours.
    watch(app, run_id.clone(), now + 1000);
    if profile == "curiosity" {
        // She is visibly up to something; it clears on release, cancel or timeout.
        let _ = crate::avatar_motion::own_time(app, "choosing", max_seconds(profile)).await;
    }
    Ok(json!({ "admitted": true, "runId": run_id, "seconds": max_seconds(profile) }))
}

/// `avatar activity doing <profile> <run-id> <word>`: Hermes' tool hooks report the kind of step a run
/// is at. A run that lost its claim can no longer move the body.
pub async fn doing(app: &tauri::AppHandle, profile: &str, run_id: &str, word: &str) -> Result<Value, String> {
    let now = crate::avatar_mind::now_ms();
    let left = with(|activity| activity.claim.as_ref().filter(|c| c.profile == profile && c.run_id == run_id && c.until_ms > now).map(|c| (c.until_ms - now) / 1000));
    match left {
        // Only Avatar itself knows when the person interrupts.
        Some(seconds) if word != "interrupted" => crate::avatar_motion::own_time(app, word, seconds).await,
        _ => Err("Background work is no longer active.".into()),
    }
}

/// `avatar activity release <profile>`: a run finished early or had nothing to do.
pub async fn release(app: &tauri::AppHandle, profile: &str, run_id: &str) -> Result<Value, String> {
    let released = with(|activity| {
        let held = activity.claim.as_ref().is_some_and(|claim| claim.profile == profile && claim.run_id == run_id);
        if held {
            activity.claim = None;
        }
        held
    });
    if released && profile == "curiosity" {
        // A run that ends without finishing leaves its thing open.
        crate::avatar_mind::end_doing(app, run_id, "unfinished")?;
        let _ = crate::avatar_motion::background(app, None, None).await;
    }
    Ok(json!({ "released": released }))
}

#[cfg(test)]
mod tests {
    use super::*;

    const START: u64 = 1_800_000_000_000;
    const MIN: u64 = 60_000;

    #[test]
    fn cancelled_expired_or_unrelated_jobs_cannot_save_results() {
        let mut activity = Activity::new(START);
        activity.claim = Some(Claim { run_id: "current".into(), profile: "curiosity".into(), until_ms: START + MIN });
        assert_eq!(activity.commit_result("curiosity", "current", START, || Ok(42)), Ok(42));
        let never = || -> Result<(), String> { panic!("unexpected write") };
        assert!(activity.commit_result("personality", "current", START, never).is_err());
        assert!(activity.commit_result("curiosity", "current", START + MIN, never).is_err());
        assert!(activity.commit_result("curiosity", "previous", START, never).is_err());
        activity.interact("chat", START + 1);
        assert!(activity.commit_result("curiosity", "current", START + 2, never).is_err());
    }

    fn idle_window() -> WindowSnapshot {
        WindowSnapshot::default()
    }

    #[test]
    fn nothing_runs_until_the_person_has_been_quiet_long_enough_since_start() {
        let activity = Activity::new(START);
        assert!(!activity.refusals("curiosity", 300, Some(&idle_window()), START + 4 * MIN).is_empty());
        assert!(activity.refusals("curiosity", 300, Some(&idle_window()), START + 5 * MIN).is_empty());
        // The window's own last input counts as well.
        let typed = WindowSnapshot { last_input_ms: Some(START + 4 * MIN), ..idle_window() };
        assert_eq!(activity.idle_seconds(Some(&typed), START + 5 * MIN), 60);
        assert!(!activity.refusals("curiosity", 300, Some(&typed), START + 5 * MIN).is_empty());
    }

    #[test]
    fn a_person_busy_in_another_app_keeps_background_work_out_and_stops_a_running_one() {
        let mut activity = Activity::new(START);
        let later = START + 30 * MIN;
        activity.computer.last_input_ms = later - 10_000;
        assert_eq!(activity.idle_seconds(Some(&idle_window()), later), 10);
        assert!(activity.refusals("curiosity", 300, Some(&idle_window()), later)[0].contains("10s ago"));
        // A film or a game with a gamepad sends no input.
        activity.computer = Computer { last_input_ms: 0, full_screen: true };
        assert_eq!(activity.refusals("curiosity", 300, Some(&idle_window()), later), vec!["a full-screen app is open".to_string()]);
        activity.computer = Computer::default();
        activity.claim = Some(Claim { run_id: "current".into(), profile: "curiosity".into(), until_ms: later + MIN });
        assert!(!activity.returned("current", later));
        activity.computer.last_input_ms = later + 5_000;
        assert!(activity.returned("current", later));
        assert!(!activity.returned("previous", later), "an old watcher leaves a newer run alone");
    }

    #[cfg(windows)]
    #[test]
    fn windows_reports_when_the_person_last_touched_the_computer() {
        let now = crate::avatar_mind::now_ms();
        let seen = Computer::now(now);
        assert!(seen.last_input_ms > 0 && seen.last_input_ms <= now);
    }

    #[test]
    fn live_work_approvals_voice_and_priority_jobs_keep_background_work_out() {
        let mut activity = Activity::new(START);
        let later = START + 30 * MIN;
        for window in [
            WindowSnapshot { open_runs: 1, ..idle_window() },
            WindowSnapshot { streaming: 1, ..idle_window() },
            WindowSnapshot { approvals: 2, ..idle_window() },
            WindowSnapshot { voice_active: true, ..idle_window() },
        ] {
            assert_eq!(activity.refusals("personality", 300, Some(&window), later).len(), 1, "{window:?}");
        }
        assert!(activity.priority(600, later).is_none());
        assert!(activity.refusals("personality", 300, Some(&idle_window()), later + MIN)[0].contains("scheduled job"));
        assert!(activity.refusals("personality", 300, Some(&idle_window()), later + 11 * MIN).is_empty());
    }

    #[test]
    fn one_background_profile_at_a_time_and_its_claim_expires() {
        let mut activity = Activity::new(START);
        let later = START + 30 * MIN;
        activity.claim = Some(Claim { run_id: "current".into(), profile: "curiosity".into(), until_ms: later + 15 * MIN });
        assert!(activity.refusals("personality", 300, Some(&idle_window()), later)[0].contains("curiosity is already working"));
        // A duplicate invocation of the same job must wait too.
        assert!(!activity.refusals("curiosity", 300, Some(&idle_window()), later).is_empty());
        assert!(activity.refusals("personality", 300, Some(&idle_window()), later + 16 * MIN).is_empty());
    }

    #[test]
    fn an_interaction_or_a_priority_job_hands_back_the_running_claim_to_cancel() {
        let mut activity = Activity::new(START);
        let later = START + 30 * MIN;
        let claim = Claim { run_id: "current".into(), profile: "curiosity".into(), until_ms: later + MIN };
        activity.claim = Some(claim.clone());
        assert_eq!(activity.interact("window", later), Some(claim.clone()));
        assert!(activity.claim.is_none());
        assert_eq!(activity.idle_seconds(None, later + 10_000), 10);
        assert_eq!(activity.interact("window", later + 1), None, "nothing left to cancel");
        activity.claim = Some(claim.clone());
        assert_eq!(activity.priority(600, later), Some(claim));
        // An expired claim needs no cancel.
        activity.claim = Some(Claim { run_id: "current".into(), profile: "personality".into(), until_ms: later });
        assert_eq!(activity.interact("overlay", later + 1), None);
    }

    #[test]
    fn the_window_snapshot_must_report_every_count() {
        let parsed = WindowSnapshot::parse(&json!({ "openRuns": 0, "streaming": 1, "approvals": 0, "voiceActive": true, "lastInputAtMs": 5 })).unwrap();
        assert_eq!(parsed, WindowSnapshot { open_runs: 0, streaming: 1, approvals: 0, voice_active: true, last_input_ms: Some(5) });
        assert!(WindowSnapshot::parse(&json!({ "openRuns": 0 })).is_err());
        assert_eq!(max_seconds("curiosity"), 900);
        assert_eq!(max_seconds("personality"), 600);
    }

    #[test]
    fn profiles_status_marks_the_background_claim_on_its_profile() {
        let window = json!({
            "profiles": [
                { "profileId": "assistant-companion", "displayName": "Avatar", "busy": true, "reasons": ["streaming"], "openRuns": 1 },
                { "profileId": "curiosity", "displayName": "Curiosity", "busy": false, "reasons": [], "openRuns": 0 },
                { "profileId": "builder", "displayName": "Builder", "busy": false, "reasons": [], "openRuns": 0 },
            ],
            "conversations": [],
        });
        let activity = json!({
            "idleSeconds": 12,
            "claim": { "profile": "curiosity", "untilMs": START + MIN },
            "priorityRunning": false,
            "window": { "openRuns": 1, "streaming": 1, "approvals": 0, "voiceActive": false },
            "blocking": ["curiosity is already working in the background"],
        });
        let merged = merge_profiles_status(window, &activity);
        assert_eq!(merged["desktop"]["idleSeconds"], 12);
        assert_eq!(merged["desktop"]["backgroundClaim"]["profile"], "curiosity");
        let profiles = merged["profiles"].as_array().unwrap();
        assert_eq!(profiles[0]["busy"], true);
        assert_eq!(profiles[1]["busy"], true);
        assert!(profiles[1]["reasons"].as_array().unwrap().iter().any(|r| r == "background_claim"));
        assert_eq!(profiles[2]["busy"], false);
        assert_eq!(merged["next"], "Answer from this snapshot only; do not infer busy state from settings.");
    }
}
