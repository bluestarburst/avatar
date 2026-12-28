#[path = "../ctl_protocol.rs"]
mod protocol;
#[path = "../files_provider.rs"]
mod files_provider;
use protocol::{ControlCall, ControlRequest, ControlResponse, CALLER_AGENT, CALLER_ENV};
use std::io::{BufRead, BufReader, Read, Write};

fn read_json_arg(raw: &str, label: &str) -> Result<serde_json::Value, String> {
    let text = if raw == "-" {
        let mut buf = String::new();
        std::io::stdin()
            .read_to_string(&mut buf)
            .map_err(|e| format!("Failed reading {label} JSON from stdin: {e}"))?;
        buf
    } else {
        raw.to_string()
    };
    serde_json::from_str(&text).map_err(|e| format!("Invalid {label} JSON: {e}"))
}

fn request(args: &[String]) -> Result<ControlRequest, String> {
    let s: Vec<&str> = args.iter().map(String::as_str).collect();
    match s.as_slice() {
        ["doctor"] => Ok(ControlRequest::Doctor),
        ["device", "identity"] => Ok(ControlRequest::DeviceIdentity),
        ["devices", "list"] => Ok(ControlRequest::DevicesList),
        ["devices", "revoke", id] if !id.is_empty() => Ok(ControlRequest::DevicesRevoke { device_id: id.to_string() }),
        ["devices", "restore", id, version] if !id.is_empty() && !version.is_empty() => Ok(ControlRequest::DevicesRestore { device_id: id.to_string(), expected_revoked_at: version.to_string() }),
        ["profiles", "list"] => Ok(ControlRequest::ProfilesList),
        ["profiles", "status"] => Ok(ControlRequest::ProfilesStatus),
        ["profiles", "remove", id] if !id.is_empty() => Ok(ControlRequest::ProfilesRemove { template_id: id.to_string() }),
        ["profiles", "put", raw] if !raw.is_empty() => {
            let template = read_json_arg(raw, "profile template")?;
            Ok(ControlRequest::ProfilesPut { template })
        }
        ["files", "find", words] if !words.trim().is_empty() => Ok(ControlRequest::FilesFind { request: words.to_string(), computer: None }),
        ["files", "find", words, "--on", computer] if !words.trim().is_empty() && !computer.trim().is_empty() => Ok(ControlRequest::FilesFind { request: words.to_string(), computer: Some(computer.to_string()) }),
        ["files", "change", raw] => Ok(ControlRequest::FilesChange { change: read_json_arg(raw, "file change")? }),
        ["history", "list", conversation] if !conversation.is_empty() && !conversation.starts_with("--") => {
            Ok(ControlRequest::HistoryList { conversation_id: (*conversation).to_string(), limit: None })
        }
        ["history", "list", conversation, "--limit", limit] if !conversation.is_empty() && !conversation.starts_with("--") => {
            let limit = limit.parse::<usize>().ok().filter(|n| *n > 0).ok_or_else(|| "--limit takes a positive whole number.".to_string())?;
            Ok(ControlRequest::HistoryList { conversation_id: (*conversation).to_string(), limit: Some(limit) })
        }
        ["history", "remove", conversation, ids @ ..] if !conversation.is_empty() && !ids.is_empty() && ids.iter().all(|id| !id.is_empty() && !id.starts_with("--")) => {
            Ok(ControlRequest::HistoryRemove {
                conversation_id: (*conversation).to_string(),
                message_ids: ids.iter().map(|id| (*id).to_string()).collect(),
            })
        }
        ["model-configs", "list"] => Ok(ControlRequest::ModelConfigsList),
        ["model-configs", "put", raw] if !raw.is_empty() => {
            let config = read_json_arg(raw, "model config")?;
            Ok(ControlRequest::ModelConfigsPut { config })
        }
        ["model-configs", "remove", id] if !id.is_empty() => Ok(ControlRequest::ModelConfigsRemove { config_id: id.to_string() }),
        ["config", "read"] => Ok(ControlRequest::ConfigRead { hosts_only: false }),
        ["config", "read", "--hosts"] => Ok(ControlRequest::ConfigRead { hosts_only: true }),
        ["config", "snapshot", "create"] => Ok(ControlRequest::ConfigSnapshotCreate { label: None }),
        ["config", "snapshot", "create", "--label", label] if !label.is_empty() => {
            Ok(ControlRequest::ConfigSnapshotCreate { label: Some((*label).to_string()) })
        }
        ["config", "snapshot", "list"] => Ok(ControlRequest::ConfigSnapshotList),
        ["config", "snapshot", "show", id] if !id.is_empty() => {
            Ok(ControlRequest::ConfigSnapshotShow { id: (*id).to_string() })
        }
        ["config", "snapshot", "restore", id] if !id.is_empty() => {
            Ok(ControlRequest::ConfigSnapshotRestore { id: (*id).to_string() })
        }
        ["config", "apply", raw] if !raw.is_empty() => {
            let payload = read_json_arg(raw, "config apply")?;
            Ok(ControlRequest::ConfigApply { payload })
        }
        ["models", "inspect", model_ref] if !model_ref.is_empty() && !model_ref.starts_with("--") => {
            Ok(ControlRequest::ModelsInspect { model_ref: (*model_ref).to_string() })
        }
        ["models", "pull", model_ref] if !model_ref.is_empty() && !model_ref.starts_with("--") => {
            Ok(ControlRequest::ModelsPull { model_ref: (*model_ref).to_string(), device_id: None })
        }
        ["models", "pull", model_ref, "--device", id]
            if !model_ref.is_empty() && !model_ref.starts_with("--") && !id.is_empty() && !id.starts_with("--") =>
        {
            Ok(ControlRequest::ModelsPull {
                model_ref: (*model_ref).to_string(),
                device_id: Some((*id).to_string()),
            })
        }
        ["models", "test", model] if !model.is_empty() => {
            Ok(ControlRequest::ModelsTest { model: (*model).to_string() })
        }
        ["setup", "status"] => Ok(ControlRequest::SetupStatus),
        ["hermes", "status"] => Ok(ControlRequest::HermesStatus),
        ["ollama", "status"] => Ok(ControlRequest::OllamaStatus),
        ["ollama", "residency", "get"] => Ok(ControlRequest::OllamaResidencyGet),
        ["ollama", "residency", "set", "on"] => Ok(ControlRequest::OllamaResidencySet { enabled: true }),
        ["ollama", "residency", "set", "off"] => Ok(ControlRequest::OllamaResidencySet { enabled: false }),
        ["capabilities"] => Ok(ControlRequest::Capabilities),
        ["engines", "status"] => Ok(ControlRequest::EnginesStatus),
        ["llama", "status"] => Ok(ControlRequest::LlamaStatus),
        ["llama", "install"] => Ok(ControlRequest::LlamaInstall),
        ["llama", "download", raw] if !raw.is_empty() => Ok(ControlRequest::LlamaDownload { files: read_json_arg(raw, "model files")? }),
        ["llama", "serve", raw] if !raw.is_empty() => Ok(ControlRequest::LlamaServe { request: read_json_arg(raw, "serve request")? }),
        ["llama", "stop"] => Ok(ControlRequest::LlamaStop),
        ["limits", flags @ ..] => limits(flags),
        ["strata", "status"] => Ok(ControlRequest::StrataStatus),
        ["strata", "prepare", raw] if !raw.is_empty() => Ok(ControlRequest::StrataPrepare { request: read_json_arg(raw, "Strata request")? }),
        ["strata", "serve", raw] if !raw.is_empty() => Ok(ControlRequest::StrataServe { request: read_json_arg(raw, "Strata request")? }),
        ["strata", "stop"] => Ok(ControlRequest::StrataStop),
        ["strata", "remove", model] if !model.is_empty() => Ok(ControlRequest::StrataRemove { model: model.to_string() }),
        ["llama", "remove", model] if !model.is_empty() => Ok(ControlRequest::LlamaRemove { model: model.to_string() }),
        ["engines", "update", flags @ ..] => engines_update(flags),
        ["skills", "status"] => Ok(ControlRequest::SkillsStatus),
        ["skills", "reset"] => Ok(ControlRequest::SkillsReset { name: None }),
        ["skills", "reset", name] if !name.is_empty() && !name.starts_with("--") => Ok(ControlRequest::SkillsReset { name: Some((*name).to_string()) }),
        ["ui", "state"] => Ok(ControlRequest::UiState),
        ["ui", "actions"] => Ok(ControlRequest::UiActions),
        ["ui", "call", action] if !action.is_empty() => Ok(ControlRequest::UiCall { action: (*action).to_string(), args: serde_json::Value::Null }),
        ["ui", "call", action, raw] if !action.is_empty() && !raw.is_empty() => {
            Ok(ControlRequest::UiCall { action: (*action).to_string(), args: read_json_arg(raw, "ui call arguments")? })
        }
        ["launch-at-login"] => Ok(ControlRequest::LaunchAtLogin { enabled: None }),
        ["launch-at-login", "on"] => Ok(ControlRequest::LaunchAtLogin { enabled: Some(true) }),
        ["launch-at-login", "off"] => Ok(ControlRequest::LaunchAtLogin { enabled: Some(false) }),
        ["motion", "list"] => Ok(ControlRequest::MotionList),
        ["motion", "stop"] => Ok(ControlRequest::MotionStop),
        ["motion", "remove", name] if !name.is_empty() => Ok(ControlRequest::MotionRemove { name: (*name).to_string() }),
        ["motion", "play", source, flags @ ..] if !source.is_empty() => motion_play(source, flags),
        ["drive", raw] if !raw.is_empty() => Ok(ControlRequest::Drive { step: read_json_arg(raw, "drive step")? }),
        ["background", kind, flags @ ..] if ["explore", "research", "clear"].contains(kind) => {
            let seconds = match flags {
                [] => None,
                ["--seconds", value] => Some(seconds_arg(Some(value))?),
                _ => return Err("Usage: avatar background <explore|research|clear> [--seconds N]".into()),
            };
            Ok(ControlRequest::Background { kind: (*kind != "clear").then(|| (*kind).to_string()), seconds })
        }
        ["activity"] => Ok(ControlRequest::Activity),
        ["activity", "admit", profile, "--idle", idle] if !profile.is_empty() => Ok(ControlRequest::ActivityAdmit {
            profile: (*profile).to_string(),
            idle_seconds: idle.parse().map_err(|_| "--idle takes whole seconds.".to_string())?,
        }),
        ["activity", "doing", profile, run_id, word] if !profile.is_empty() => Ok(ControlRequest::ActivityDoing { run_id: (*run_id).to_string(), profile: (*profile).to_string(), word: (*word).to_string() }),
        ["activity", "release", profile, run_id] if !profile.is_empty() => Ok(ControlRequest::ActivityRelease { run_id: (*run_id).to_string(), profile: (*profile).to_string() }),
        ["mind"] => Ok(ControlRequest::MindRead),
        ["mind", "conversation", run_id] => Ok(ControlRequest::MindConversation { run_id: (*run_id).to_string() }),
        ["mind", "propose", raw] if !raw.is_empty() => Ok(ControlRequest::MindPropose { proposal: read_json_arg(raw, "proposal")? }),
        ["mind", "offer", run_id] if !run_id.is_empty() => Ok(ControlRequest::MindOffer { run_id: (*run_id).to_string() }),
        ["mind", "choose", raw] if !raw.is_empty() => Ok(ControlRequest::MindChoose { choice: read_json_arg(raw, "choice")? }),
        ["mind", "finish", raw] if !raw.is_empty() => Ok(ControlRequest::MindFinish { result: read_json_arg(raw, "result")? }),
        ["mind", "context"] => Ok(ControlRequest::MindContext),
        ["mind", "memory-saved", text, flags @ ..] if !text.is_empty() => Ok(ControlRequest::MindMemorySaved {
            text: (*text).to_string(),
            removed: match flags {
                [] => false,
                ["--removed"] => true,
                _ => return Err("Usage: avatar mind memory-saved <text> [--removed]".into()),
            },
        }),
        ["mind", verdict @ ("accept" | "reject"), id] if !id.is_empty() => Ok(ControlRequest::MindReview { id: (*id).to_string(), accept: *verdict == "accept" }),
        ["mind", "forget", id] if !id.is_empty() => Ok(ControlRequest::MindForget { id: (*id).to_string() }),
        ["mind", "reset", scope] if ["mood", "interests", "hobbies", "learned", "all"].contains(scope) => Ok(ControlRequest::MindReset { scope: (*scope).to_string() }),
        _ => Err("Usage: avatar doctor | device identity | devices list | devices revoke <device-id> | devices restore <device-id> <revoked-at> | profiles list | profiles status | profiles put <json|-> | profiles remove <template-id> | model-configs list | model-configs put <json|-> | model-configs remove <config-id> | config read [--hosts] | config snapshot create [--label <name>] | config snapshot list | config snapshot show <id> | config snapshot restore <id> | config apply <json|-> | models inspect <ref> | models pull <ref> [--device <device-id>] | models test <model> | setup status | hermes status | ollama status | ollama residency get | ollama residency set <on|off> | engines status | engines update [--engine llamacpp] [--version bNNNNN] | llama status | llama install | llama download <json|-> | llama serve <json|-> | llama stop | llama remove <model> | limits [--vram <25-95>] [--ram-free <GB|auto>] [--chats <1-8|auto>] | strata status | strata prepare <json|-> | strata serve <json|-> | strata stop | strata remove <model> | skills status | skills reset [<skill>] | ui state | ui actions | ui call <action> [<json>|-] | launch-at-login [on|off] | motion list | motion play <name|json|file.json|-> [--seconds N] [--save] | motion stop | motion remove <name> | drive <json|-> | background <explore|research|clear> [--seconds N] | activity | activity admit <curiosity|personality> --idle <seconds> | activity release <curiosity|personality> <run-id> | mind | mind conversation <run-id> | mind propose <json|-> | mind offer <run-id> | mind choose <json|-> | mind finish <json|-> | mind context | mind memory-saved <text> [--removed] | mind accept|reject <id> | mind forget <id> | mind reset <mood|interests|hobbies|learned|all> | capabilities".into()),
    }
}

/// A finite, positive `--seconds` value.
fn seconds_arg(value: Option<&str>) -> Result<f64, String> {
    value.and_then(|v| v.parse::<f64>().ok()).filter(|s| s.is_finite() && *s > 0.0).ok_or_else(|| "--seconds takes a positive number.".to_string())
}

/// `motion play`: a name, or a script as inline JSON, a .json file, or `-` for stdin.
fn motion_play(source: &str, flags: &[&str]) -> Result<ControlRequest, String> {
    let (mut seconds, mut save) = (None, false);
    let mut rest = flags.iter();
    while let Some(flag) = rest.next() {
        match *flag {
            "--save" if !save => save = true,
            "--seconds" if seconds.is_none() => seconds = Some(seconds_arg(rest.next().copied())?),
            _ => return Err("Usage: avatar motion play <name|json|file.json|-> [--seconds N] [--save]".into()),
        }
    }
    let script = if source == "-" || source.trim_start().starts_with('{') {
        Some(read_json_arg(source, "motion")?)
    } else if source.to_ascii_lowercase().ends_with(".json") {
        let text = std::fs::read_to_string(source).map_err(|e| format!("Cannot read {source}: {e}"))?;
        Some(serde_json::from_str(&text).map_err(|e| format!("Invalid motion JSON in {source}: {e}"))?)
    } else {
        None
    };
    if script.is_none() && save {
        return Err("--save needs a motion script, not a name.".into());
    }
    Ok(match script {
        Some(motion) => ControlRequest::MotionPlay { name: None, motion: Some(motion), seconds, save },
        None => ControlRequest::MotionPlay { name: Some(source.to_string()), motion: None, seconds, save },
    })
}

/// `limits`: shows the limits on local models, or changes the ones given.
fn limits(flags: &[&str]) -> Result<ControlRequest, String> {
    let mut changes = serde_json::Map::new();
    for pair in flags.chunks(2) {
        let (name, automatic) = match pair[0] {
            "--vram" => ("vramPercent", false),
            "--ram-free" => ("keepFreeGib", true),
            "--chats" => ("maxChats", true),
            _ => ("", false),
        };
        let value = match pair.get(1) {
            Some(&"auto") if automatic => Some(serde_json::Value::Null),
            Some(value) => value.parse::<u64>().ok().map(Into::into),
            None => None,
        };
        match value {
            Some(value) if !name.is_empty() && !changes.contains_key(name) => changes.insert(name.into(), value),
            _ => return Err("Usage: avatar limits [--vram <25-95>] [--ram-free <GB|auto>] [--chats <1-8|auto>]".into()),
        };
    }
    Ok(ControlRequest::Limits { changes: changes.into() })
}

fn engines_update(flags: &[&str]) -> Result<ControlRequest, String> {
    let (mut engine, mut version) = ("llamacpp".to_string(), None);
    let mut rest = flags.iter();
    while let Some(flag) = rest.next() {
        let value = rest.next().filter(|value| !value.is_empty() && !value.starts_with("--"));
        match (*flag, value) {
            ("--engine", Some(value)) => engine = value.to_string(),
            ("--version", Some(value)) => version = Some(value.to_string()),
            _ => return Err("Usage: avatar engines update [--engine llamacpp] [--version bNNNNN]".into()),
        }
    }
    if engine != "llamacpp" {
        return Err(format!("Engine updates support only llamacpp; {engine} updates itself."));
    }
    Ok(ControlRequest::EnginesUpdate { engine, version })
}
fn exchange(path: &std::path::Path, call: &ControlCall) -> Result<ControlResponse, String> {
    #[cfg(unix)]
    let mut stream = std::os::unix::net::UnixStream::connect(path)
        .map_err(|e| format!("Cannot connect to Assistant control endpoint: {e}"))?;
    #[cfg(windows)]
    let mut stream = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(path)
        .map_err(|e| format!("Cannot connect to Assistant control endpoint: {e}"))?;
    serde_json::to_writer(&mut stream, call).map_err(|e| e.to_string())?;
    stream.write_all(b"\n").map_err(|e| e.to_string())?;
    stream.flush().map_err(|e| e.to_string())?;
    let mut line = String::new();
    BufReader::new(stream)
        .read_line(&mut line)
        .map_err(|e| e.to_string())?;
    serde_json::from_str(&line).map_err(|e| format!("Invalid Assistant control response: {e}"))
}
fn run() -> Result<(), String> {
    let args = std::env::args().skip(1).collect::<Vec<_>>();
    if let Some(done) = files_provider::run(&args, exchange) {
        return done;
    }
    let request = request(&args)?;
    let agent = std::env::var(CALLER_ENV).is_ok_and(|value| value == CALLER_AGENT);
    let response = exchange(&protocol::endpoint()?, &ControlCall { agent, request })?;
    if let Some(error) = response.error {
        return Err(error);
    }
    println!(
        "{}",
        serde_json::to_string_pretty(&response.result).map_err(|e| e.to_string())?
    );
    Ok(())
}
fn main() {
    if let Err(error) = run() {
        eprintln!("avatar: {error}");
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn args(s: &[&str]) -> Vec<String> { s.iter().map(|s| s.to_string()).collect() }

    #[test]
    fn launch_at_login_distinguishes_query_disable_and_invalid_input() {
        assert!(matches!(request(&args(&["launch-at-login"])).unwrap(), ControlRequest::LaunchAtLogin { enabled: None }));
        assert!(matches!(request(&args(&["launch-at-login", "off"])).unwrap(), ControlRequest::LaunchAtLogin { enabled: Some(false) }));
        assert!(request(&args(&["launch-at-login", "toggle"])).is_err());
        assert!(request(&args(&["launch-at-login", "on", "off"])).is_err());
    }

    #[test]
    fn routes_commands_and_requires_restore_version() {
        assert!(
            matches!(request(&args(&["devices", "revoke", "phone"])).unwrap(), ControlRequest::DevicesRevoke { device_id } if device_id == "phone")
        );
        assert!(request(&args(&["devices", "restore", "phone"])).is_err());
        assert!(
            matches!(request(&args(&["devices", "restore", "phone", "version"])).unwrap(), ControlRequest::DevicesRestore { device_id, expected_revoked_at } if device_id == "phone" && expected_revoked_at == "version")
        );
        assert!(matches!(request(&args(&["profiles", "list"])).unwrap(), ControlRequest::ProfilesList));
        assert!(matches!(request(&args(&["profiles", "status"])).unwrap(), ControlRequest::ProfilesStatus));
        assert!(
            matches!(request(&args(&["profiles", "remove", "coder"])).unwrap(), ControlRequest::ProfilesRemove { template_id } if template_id == "coder")
        );
        assert!(
            matches!(request(&args(&["profiles", "put", r#"{"templateId":"builder"}"#])).unwrap(), ControlRequest::ProfilesPut { template } if template["templateId"] == "builder")
        );
        assert!(matches!(request(&args(&["config", "read"])).unwrap(), ControlRequest::ConfigRead { hosts_only: false }));
        assert!(matches!(request(&args(&["config", "read", "--hosts"])).unwrap(), ControlRequest::ConfigRead { hosts_only: true }));
        assert!(matches!(request(&args(&["model-configs", "list"])).unwrap(), ControlRequest::ModelConfigsList));
        assert!(
            matches!(request(&args(&["model-configs", "put", r#"{"configId":"fast","name":"Fast","entries":[]}"#])).unwrap(), ControlRequest::ModelConfigsPut { config } if config["configId"] == "fast")
        );
        assert!(
            matches!(request(&args(&["model-configs", "remove", "fast"])).unwrap(), ControlRequest::ModelConfigsRemove { config_id } if config_id == "fast")
        );
        assert!(matches!(request(&args(&["ollama", "residency", "get"])).unwrap(), ControlRequest::OllamaResidencyGet));
        assert!(matches!(request(&args(&["ollama", "residency", "set", "on"])).unwrap(), ControlRequest::OllamaResidencySet { enabled: true }));
        assert!(matches!(request(&args(&["ollama", "residency", "set", "off"])).unwrap(), ControlRequest::OllamaResidencySet { enabled: false }));
        assert!(request(&args(&["ollama", "residency", "set", "maybe"])).is_err());
        assert!(matches!(request(&args(&["llama", "remove", "gemma-4-12b-it-qat-q4_0"])).unwrap(),
            ControlRequest::LlamaRemove { model } if model == "gemma-4-12b-it-qat-q4_0"));
        assert!(request(&args(&["llama", "remove"])).is_err());
        assert!(matches!(request(&args(&["limits"])).unwrap(), ControlRequest::Limits { changes } if changes == serde_json::json!({})));
        assert!(matches!(request(&args(&["limits", "--vram", "40", "--ram-free", "auto", "--chats", "1"])).unwrap(),
            ControlRequest::Limits { changes } if changes == serde_json::json!({"vramPercent": 40, "keepFreeGib": null, "maxChats": 1})));
        for bad in [&["limits", "--vram"][..], &["limits", "--vram", "auto"], &["limits", "--chats", "x"], &["limits", "--chats", "1", "--chats", "2"], &["limits", "low"]] {
            assert!(request(&args(bad)).is_err(), "{bad:?}");
        }
        assert!(matches!(request(&args(&["strata", "status"])).unwrap(), ControlRequest::StrataStatus));
        assert!(matches!(request(&args(&["strata", "serve", r#"{"model":"m"}"#])).unwrap(), ControlRequest::StrataServe { request } if request["model"] == "m"));
        assert!(request(&args(&["strata", "remove"])).is_err());
        assert!(matches!(request(&args(&["config", "snapshot", "create"])).unwrap(), ControlRequest::ConfigSnapshotCreate { label: None }));
        assert!(
            matches!(request(&args(&["config", "snapshot", "create", "--label", "before-upgrade"])).unwrap(), ControlRequest::ConfigSnapshotCreate { label: Some(l) } if l == "before-upgrade")
        );
        assert!(matches!(request(&args(&["config", "snapshot", "list"])).unwrap(), ControlRequest::ConfigSnapshotList));
        assert!(
            matches!(request(&args(&["config", "snapshot", "show", "snap-1"])).unwrap(), ControlRequest::ConfigSnapshotShow { id } if id == "snap-1")
        );
        assert!(
            matches!(request(&args(&["config", "snapshot", "restore", "snap-1"])).unwrap(), ControlRequest::ConfigSnapshotRestore { id } if id == "snap-1")
        );
        assert!(
            matches!(request(&args(&["models", "inspect", "qwen3.5:4b"])).unwrap(), ControlRequest::ModelsInspect { model_ref } if model_ref == "qwen3.5:4b")
        );
        assert!(
            matches!(request(&args(&["models", "pull", "qwen3.5:4b"])).unwrap(), ControlRequest::ModelsPull { model_ref, device_id: None } if model_ref == "qwen3.5:4b")
        );
        assert!(
            matches!(request(&args(&["models", "pull", "qwen3.5:4b", "--device", "host-1"])).unwrap(), ControlRequest::ModelsPull { model_ref, device_id: Some(id) } if model_ref == "qwen3.5:4b" && id == "host-1")
        );
        assert!(request(&args(&["models", "pull", "qwen3.5:4b", "--device"])).is_err());
        assert!(
            matches!(request(&args(&["models", "test", "qwen3.5:4b"])).unwrap(), ControlRequest::ModelsTest { model } if model == "qwen3.5:4b")
        );
        assert!(
            matches!(request(&args(&["config", "apply", r#"{"ollamaResidency":{"keepModelReady":true}}"#])).unwrap(), ControlRequest::ConfigApply { payload } if payload["ollamaResidency"]["keepModelReady"] == true)
        );
        assert!(matches!(request(&args(&["engines", "status"])).unwrap(), ControlRequest::EnginesStatus));
        assert!(
            matches!(request(&args(&["engines", "update"])).unwrap(), ControlRequest::EnginesUpdate { engine, version: None } if engine == "llamacpp")
        );
        assert!(
            matches!(request(&args(&["engines", "update", "--engine", "llamacpp", "--version", "b12969"])).unwrap(), ControlRequest::EnginesUpdate { version: Some(v), .. } if v == "b12969")
        );
        assert!(request(&args(&["engines", "update", "--version"])).is_err());
        assert!(request(&args(&["engines", "update", "--engine", "ollama"])).is_err());
        assert!(matches!(request(&args(&["skills", "status"])).unwrap(), ControlRequest::SkillsStatus));
        assert!(matches!(request(&args(&["drive", r#"{"stage":"end"}"#])).unwrap(), ControlRequest::Drive { step } if step["stage"] == "end"));
        assert!(matches!(request(&args(&["motion", "play", "read", "--seconds", "20"])).unwrap(), ControlRequest::MotionPlay { name: Some(n), motion: None, seconds: Some(s), save: false } if n == "read" && s == 20.0));
        assert!(matches!(request(&args(&["motion", "play", r#"{"name":"wave2","duration":1,"keys":[{"t":0}]}"#, "--save"])).unwrap(), ControlRequest::MotionPlay { name: None, motion: Some(m), save: true, .. } if m["name"] == "wave2"));
        assert!(request(&args(&["motion", "play", "read", "--save"])).is_err());
        assert!(request(&args(&["motion", "play", "read", "--seconds", "NaN"])).is_err());
        assert!(request(&args(&["motion", "play", "read", "--seconds", "5", "--seconds", "6"])).is_err());
        assert!(request(&args(&["background", "explore", "--seconds", "inf"])).is_err());
        assert!(matches!(request(&args(&["background", "explore", "--seconds", "600"])).unwrap(), ControlRequest::Background { kind: Some(k), seconds: Some(_) } if k == "explore"));
        assert!(matches!(request(&args(&["background", "clear"])).unwrap(), ControlRequest::Background { kind: None, seconds: None }));
        assert!(matches!(request(&args(&["launch-at-login", "on"])).unwrap(), ControlRequest::LaunchAtLogin { enabled: Some(true) }));
        assert!(matches!(request(&args(&["activity"])).unwrap(), ControlRequest::Activity));
        assert!(matches!(request(&args(&["activity", "admit", "curiosity", "--idle", "300"])).unwrap(), ControlRequest::ActivityAdmit { profile, idle_seconds: 300 } if profile == "curiosity"));
        assert!(request(&args(&["activity", "admit", "curiosity", "--idle", "soon"])).is_err());
        assert!(matches!(request(&args(&["activity", "doing", "curiosity", "r1", "reading"])).unwrap(), ControlRequest::ActivityDoing { word, .. } if word == "reading"));
        assert!(matches!(request(&args(&["activity", "release", "personality", "r1"])).unwrap(), ControlRequest::ActivityRelease { profile, run_id } if run_id == "r1" && profile == "personality"));
        assert!(matches!(request(&args(&["mind"])).unwrap(), ControlRequest::MindRead));
        assert!(matches!(request(&args(&["mind", "propose", r#"{"mood":null}"#])).unwrap(), ControlRequest::MindPropose { proposal } if proposal["mood"].is_null()));
        assert!(request(&args(&["mind", "propose", "{oops"])).is_err());
        assert!(matches!(request(&args(&["mind", "memory-saved", "likes tea", "--removed"])).unwrap(), ControlRequest::MindMemorySaved { removed: true, .. }));
        assert!(matches!(request(&args(&["mind", "accept", "s3"])).unwrap(), ControlRequest::MindReview { accept: true, id } if id == "s3"));
        assert!(matches!(request(&args(&["mind", "reject", "s3"])).unwrap(), ControlRequest::MindReview { accept: false, .. }));
        assert!(matches!(request(&args(&["mind", "reset", "all"])).unwrap(), ControlRequest::MindReset { scope } if scope == "all"));
        assert!(request(&args(&["mind", "reset", "soul"])).is_err());
        assert!(matches!(request(&args(&["skills", "reset"])).unwrap(), ControlRequest::SkillsReset { name: None }));
        assert!(
            matches!(request(&args(&["skills", "reset", "opencode"])).unwrap(), ControlRequest::SkillsReset { name: Some(n) } if n == "opencode")
        );
        assert!(matches!(request(&args(&["ui", "state"])).unwrap(), ControlRequest::UiState));
        assert!(matches!(request(&args(&["ui", "actions"])).unwrap(), ControlRequest::UiActions));
        assert!(
            matches!(request(&args(&["ui", "call", "onboarding.completeAll"])).unwrap(), ControlRequest::UiCall { action, args } if action == "onboarding.completeAll" && args.is_null())
        );
        assert!(
            matches!(request(&args(&["ui", "call", "prompt.send", r#"{"text":"hi"}"#])).unwrap(), ControlRequest::UiCall { args, .. } if args["text"] == "hi")
        );
        assert!(request(&args(&["ui", "call", "prompt.send", "not json"])).is_err());
    }
    #[test]
    fn files_are_found_by_the_words_asked_for() {
        assert!(matches!(request(&args(&["files", "find", "my lease"])).unwrap(), ControlRequest::FilesFind { request, computer: None } if request == "my lease"));
        assert!(matches!(request(&args(&["files", "find", "my lease", "--on", "laptop"])).unwrap(), ControlRequest::FilesFind { computer: Some(computer), .. } if computer == "laptop"));
        assert!(request(&args(&["files", "find", " "])).is_err());
        assert!(request(&args(&["files", "find"])).is_err());
        assert!(matches!(request(&args(&["files", "change", r#"{"action":"delete","files":["a.txt"]}"#])).unwrap(), ControlRequest::FilesChange { change } if change["action"] == "delete"));
    }

    #[test]
    fn history_commands_name_one_conversation_and_its_message_ids() {
        assert!(matches!(
            request(&args(&["history", "list", "assistant-companion"])).unwrap(),
            ControlRequest::HistoryList { conversation_id, limit: None } if conversation_id == "assistant-companion"
        ));
        assert!(matches!(
            request(&args(&["history", "list", "assistant-companion", "--limit", "20"])).unwrap(),
            ControlRequest::HistoryList { limit: Some(20), .. }
        ));
        assert!(request(&args(&["history", "list", "assistant-companion", "--limit", "0"])).is_err());
        assert!(matches!(
            request(&args(&["history", "remove", "assistant-companion", "m1", "m2"])).unwrap(),
            ControlRequest::HistoryRemove { conversation_id, message_ids } if conversation_id == "assistant-companion" && message_ids == ["m1", "m2"]
        ));
        assert!(request(&args(&["history", "remove", "assistant-companion"])).is_err());
    }

    #[test]
    fn absent_socket_returns_useful_error() {
        let path = std::env::temp_dir()
            .join(format!("avatar-cli-missing-{}", std::process::id()))
            .join("control.sock");
        let error = exchange(&path, &ControlCall { agent: false, request: ControlRequest::Doctor }).unwrap_err();
        assert!(error.contains("Cannot connect to Assistant control endpoint"));
    }
}
