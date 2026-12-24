use serde_json::{json, Value};
use std::{fs, io::Write, path::Path};

const LAUNCH: &str = include_str!("t3_acp.py");
const AGENTS: [&str; 3] = ["hermes", "opencode", "pi"];
static LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn settings_path() -> Result<std::path::PathBuf, String> {
    Ok(dirs::home_dir()
        .ok_or("Missing home directory")?
        .join(".t3/userdata/settings.json"))
}

pub async fn refresh(app: tauri::AppHandle) {
    for agent in AGENTS {
        if let Err(error) = configure(&app, agent, None, true).await {
            eprintln!("Avatar T3 {agent} refresh failed: {error}");
        }
    }
}

#[tauri::command]
pub async fn assistant_desktop_t3_hermes(
    app: tauri::AppHandle,
    agent: String,
    enabled: Option<bool>,
) -> Result<bool, String> {
    configure(&app, &agent, enabled, false).await
}

async fn configure(
    app: &tauri::AppHandle,
    agent: &str,
    enabled: Option<bool>,
    refresh: bool,
) -> Result<bool, String> {
    if !AGENTS.contains(&agent) {
        return Err("Unknown agent".into());
    }
    let _lock = LOCK.lock().await;
    let path = settings_path()?;
    if !path.exists() && enabled.is_none() {
        return Ok(false);
    }
    let active = reconcile(&path, agent, None, || unreachable!())?;
    if enabled.is_none() && (!refresh || !active) {
        return Ok(active);
    }
    if enabled == Some(false) {
        return reconcile(&path, agent, enabled, || unreachable!());
    }
    let (python, _, home) = crate::hermes_backend::speech_runtime(app)?;
    if !python.is_file()
        || !python.starts_with(home.parent().ok_or("Missing Hermes installation")?)
        || !home.join("config.yaml").is_file()
    {
        return Err("Finish managed Hermes setup in Avatar first.".into());
    }
    let binary = if agent == "opencode" {
        crate::managed_opencode::install(app).await?
    } else if agent == "pi" {
        crate::hermes_backend::speech_installer_tools(app)?.1
    } else {
        std::path::PathBuf::from("-")
    };
    let args = vec![
        "-I".to_string(),
        "-c".into(),
        LAUNCH.into(),
        agent.to_string(),
        home.to_string_lossy().into_owned(),
        binary.to_string_lossy().into_owned(),
    ];
    if agent != "hermes" {
        let exe = python.clone();
        let setup = args.clone();
        let result = tauri::async_runtime::spawn_blocking(move || {
            crate::hidden_process::command(exe)
                .args(setup)
                .arg("--setup")
                .output()
        })
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())?;
        if !result.status.success() {
            let log = String::from_utf8_lossy(&result.stderr);
            eprintln!("Avatar T3 {agent} setup failed: {log}");
            return Err(setup_error(agent, &log));
        }
    }
    if refresh && !reconcile(&path, agent, None, || unreachable!())? {
        return Ok(false);
    }
    reconcile(&path, agent, Some(true), || {
        Ok(json!({"source":"local","commandPath":python,"commandArgs":args}))
    })
}

/// The launcher raises ValueError with a message for the person. Anything else is a failed download.
fn setup_error(agent: &str, log: &str) -> String {
    match log.lines().rev().find(|line| !line.trim().is_empty()).and_then(|line| line.strip_prefix("ValueError: ")) {
        Some(reason) => reason.trim().into(),
        None => format!("Could not download {}. Check your network connection, then try again.", label(agent)),
    }
}

fn label(agent: &str) -> &'static str {
    match agent {
        "pi" => "Pi",
        "opencode" => "OpenCode",
        _ => "Hermes",
    }
}

fn reconcile(
    path: &Path,
    agent: &str,
    enabled: Option<bool>,
    config: impl FnOnce() -> Result<Value, String>,
) -> Result<bool, String> {
    let raw = fs::read(path).map_err(|_| "Open T3 Code once to initialize its settings.")?;
    let mut settings: Value = serde_json::from_slice(&raw).map_err(|e| e.to_string())?;
    let providers = settings
        .as_object_mut()
        .ok_or("Invalid T3 settings")?
        .entry("providerInstances")
        .or_insert_with(|| json!({}))
        .as_object_mut()
        .ok_or("Invalid T3 providers")?;
    let id = format!("acpRegistry_avatar_{agent}");
    let label = label(agent);
    let existing = providers.get(&id);
    if let Some(entry) = existing {
        if entry["driver"] != "acpRegistry"
            || !entry["config"]["commandArgs"][2]
                .as_str()
                .is_some_and(|s| s.starts_with("\"\"\"Avatar local ACP launch."))
        {
            return Err("The Avatar provider ID is already in use.".into());
        }
    }
    let Some(on) = enabled else {
        return Ok(existing.is_some_and(|v| v["enabled"] == true));
    };
    if on {
        let entry = providers.entry(id).or_insert_with(
            || json!({"driver":"acpRegistry","displayName":format!("Avatar · {label}")}),
        );
        entry["enabled"] = json!(true);
        entry["config"] = config()?;
    } else if providers.remove(&id).is_none() {
        return Ok(false);
    }
    if serde_json::from_slice::<Value>(&raw).ok().as_ref() == Some(&settings) {
        return Ok(on);
    }
    let save = || -> std::io::Result<()> {
        let mut tmp = tempfile::NamedTempFile::new_in(path.parent().unwrap())?;
        tmp.write_all(&serde_json::to_vec_pretty(&settings)?)?;
        tmp.as_file().sync_all()?;
        if fs::read(path)? != raw {
            return Err(std::io::Error::other("T3 settings changed. Try again."));
        }
        tmp.persist(path)?;
        Ok(())
    };
    save().map_err(|e| e.to_string())?;
    Ok(on)
}

#[test]
fn t3_setup_reports_the_actual_reason() {
    let raised = "Traceback (most recent call last):\r\n  File x\r\nValueError: Select a local OpenAI-compatible model in Avatar first.\r\n";
    assert_eq!(setup_error("pi", raised), "Select a local OpenAI-compatible model in Avatar first.");
    let download = "subprocess.CalledProcessError: Command '['uv']' returned non-zero exit status 1.\n";
    assert_eq!(setup_error("pi", download), "Could not download Pi. Check your network connection, then try again.");
}

#[test]
fn t3_provider_round_trip() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("settings.json");
    let original = json!({"providerInstances":{"codex":{"enabled":true}},"favorites":[]});
    fs::write(&path, original.to_string()).unwrap();
    let config = || Ok(json!({"commandArgs":["-I","-c",LAUNCH]}));
    for agent in AGENTS {
        for _ in 0..2 {
            assert_eq!(reconcile(&path, agent, Some(true), config), Ok(true));
        }
    }
    for agent in AGENTS {
        assert_eq!(reconcile(&path, agent, None, || panic!()), Ok(true));
        assert_eq!(reconcile(&path, agent, Some(false), || panic!()), Ok(false));
        assert_eq!(reconcile(&path, agent, None, || panic!()), Ok(false));
    }
    assert_eq!(
        serde_json::from_slice::<Value>(&fs::read(&path).unwrap()).unwrap(),
        original
    );
}

#[test]
fn t3_provider_rejects_collisions_and_concurrent_edits() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("settings.json");
    let foreign = br#"{"providerInstances":{"acpRegistry_avatar_pi":{"driver":"other"}}}"#;
    fs::write(&path, foreign).unwrap();
    assert!(reconcile(&path, "pi", Some(false), || panic!()).is_err());
    assert_eq!(fs::read(&path).unwrap(), foreign);
    assert!(reconcile(&path, "hermes", Some(true), || {
        fs::write(&path, b"{}").unwrap();
        Ok(json!({}))
    })
    .is_err());
    assert_eq!(fs::read(&path).unwrap(), b"{}");
}
