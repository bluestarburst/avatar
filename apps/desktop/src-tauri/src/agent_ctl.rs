//! Local owner control; deliberately separate from the optional Developer API.
#[path = "ctl_protocol.rs"]
mod protocol;
use crate::self_config_approval::{self as approval, ApprovalView, Broker, SummaryRow};
use protocol::{ControlCall, ControlRequest, ControlResponse};
use serde_json::{json, Value};
use tauri::Emitter;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};

/// Hermes sets this in every process it launches, so `avatar` run by an
/// agent identifies itself. The owner's own terminal does not carry it.
pub(crate) use protocol::{endpoint, CALLER_AGENT, CALLER_ENV};

const COMMAND_DISPLAY_LIMIT: usize = 600;

fn short(text: &str, limit: usize) -> String {
    let flat = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if flat.chars().count() <= limit {
        return flat;
    }
    format!("{}…", flat.chars().take(limit).collect::<String>())
}

fn row(label: &str, value: impl Into<String>) -> SummaryRow {
    SummaryRow { label: label.into(), value: value.into() }
}

fn ids(items: Option<&Value>, key: &str) -> Vec<String> {
    items
        .and_then(Value::as_array)
        .map(|items| items.iter().filter_map(|item| item[key].as_str().map(str::to_owned)).collect())
        .unwrap_or_default()
}

const HISTORY_LIST_DEFAULT: usize = 50;
const HISTORY_LIST_MAX: usize = 500;
/// The replicated `message_removed` event carries at most this many ids.
const HISTORY_REMOVE_MAX: usize = 64;
const HISTORY_PREVIEW_CHARS: usize = 160;

/// A refused restore changes nothing, so the command must not look like it worked.
fn restored_or_refused(result: Value) -> Result<Value, String> {
    if result["restored"] == true {
        return Ok(result);
    }
    Err("Access was not changed: this device is unknown, or its access changed since that time. Run `avatar devices list` and pass the device's current revokedAt.".into())
}

/// Every message of a projected transcript, divergent branches included, as
/// short rows an agent can pick ids from.
fn history_rows(conversation_id: &str, transcript: &Value, limit: usize) -> Value {
    fn collect<'a>(items: &'a [Value], out: &mut Vec<&'a Value>) {
        for item in items {
            if item["kind"] == "message" {
                out.push(&item["message"]);
            } else if let Some(branches) = item["divergence"]["branches"].as_array() {
                for branch in branches {
                    collect(branch["items"].as_array().map_or(&[], Vec::as_slice), out);
                }
            }
        }
    }
    let mut messages = Vec::new();
    collect(transcript["items"].as_array().map_or(&[], Vec::as_slice), &mut messages);
    let total = messages.len();
    let keep = limit.clamp(1, HISTORY_LIST_MAX);
    let rows: Vec<Value> = messages[total.saturating_sub(keep)..]
        .iter()
        .map(|message| {
            let text = message["text"].as_str().map(str::to_owned).unwrap_or_else(|| {
                message["parts"].as_array().map_or_else(String::new, |parts| {
                    parts.iter().filter(|part| part["kind"] == "text").filter_map(|part| part["text"].as_str()).collect::<Vec<_>>().join("\n")
                })
            });
            json!({
                "messageId": message["messageId"],
                "role": message["role"],
                "createdAt": message["createdAt"],
                "preview": short(&text, HISTORY_PREVIEW_CHARS),
            })
        })
        .collect();
    json!({ "conversationId": conversation_id, "total": total, "messages": rows })
}

/// What the owner is asked to approve, or `None` for a command that only reads.
/// Every command that changes configuration, models or devices needs approval
/// when an agent runs it.
fn approval_view(request: &ControlRequest) -> Option<ApprovalView> {
    let (title, detail, command, mut summary) = match request {
        ControlRequest::ModelsPull { model_ref, device_id } => {
            let target = crate::computer_name::load().unwrap_or_else(|| "This computer".into());
            let device_arg = device_id.as_ref().map(|id| format!(" --device {id}")).unwrap_or_default();
            (
                format!("Download model {model_ref}?"),
                "Downloads the model to Ollama on this computer and checks its context window. Your selected model stays the same.".to_string(),
                format!("avatar models pull {model_ref}{device_arg}"),
                vec![row("Model", model_ref.clone()), row("Download to", target)],
            )
        }
        ControlRequest::ConfigApply { payload } => {
            let configs = ids(payload.get("modelConfigs"), "configId");
            let profiles = ids(payload.get("profiles"), "templateId");
            let mut summary = Vec::new();
            if !configs.is_empty() {
                let shared = if configs.iter().any(|id| id == "default") { " (the shared default, used by every profile without its own)" } else { "" };
                summary.push(row("Model configs", format!("{}{shared}", configs.join(", "))));
            }
            if !profiles.is_empty() {
                summary.push(row("Profiles", profiles.join(", ")));
            }
            if let Some(model) = payload.get("testModel").and_then(Value::as_str) {
                summary.push(row("Tested first", model));
            }
            if let Some(keep) = payload.pointer("/ollamaResidency/keepModelReady").and_then(Value::as_bool) {
                summary.push(row("Keep the model ready", if keep { "On" } else { "Off" }));
            }
            summary.push(row("Safety", "Saves a snapshot first and restores it if the result fails its checks"));
            (
                "Apply configuration changes?".to_string(),
                "Changes the settings listed below and keeps a snapshot to roll back to.".to_string(),
                format!("avatar config apply {}", short(&payload.to_string(), COMMAND_DISPLAY_LIMIT)),
                summary,
            )
        }
        ControlRequest::ConfigSnapshotRestore { id } => (
            "Restore a saved configuration?".to_string(),
            "Replaces the current profiles, model configs and Keep-the-model-ready setting with the snapshot.".to_string(),
            format!("avatar config snapshot restore {id}"),
            vec![row("Snapshot", id.clone())],
        ),
        ControlRequest::ModelConfigsPut { config } => {
            let id = config["configId"].as_str().unwrap_or("(unnamed)");
            (
                format!("Save model config {id}?"),
                "Creates or replaces this shared model config.".to_string(),
                format!("avatar model-configs put {}", short(&config.to_string(), COMMAND_DISPLAY_LIMIT)),
                vec![row("Model config", if id == "default" { "default (the shared default, used by every profile without its own)".to_string() } else { id.to_string() })],
            )
        }
        ControlRequest::ModelConfigsRemove { config_id } => (
            format!("Remove model config {config_id}?"),
            "Removes this shared model config.".to_string(),
            format!("avatar model-configs remove {config_id}"),
            vec![row("Model config", config_id.clone())],
        ),
        ControlRequest::ProfilesPut { template } => {
            let id = template["templateId"].as_str().unwrap_or("(unnamed)");
            (
                format!("Save profile {id}?"),
                "Creates or replaces this profile template.".to_string(),
                format!("avatar profiles put {}", short(&template.to_string(), COMMAND_DISPLAY_LIMIT)),
                vec![row("Profile", id)],
            )
        }
        ControlRequest::ProfilesRemove { template_id } => (
            format!("Remove profile {template_id}?"),
            "Removes this profile template.".to_string(),
            format!("avatar profiles remove {template_id}"),
            vec![row("Profile", template_id.clone())],
        ),
        ControlRequest::HistoryRemove { conversation_id, message_ids } => {
            let count = message_ids.len();
            (
                format!("Delete {count} message{} from {conversation_id}?", if count == 1 { "" } else { "s" }),
                "Removes these messages from the conversation on every device. Hermes' own session and memories are not changed.".to_string(),
                short(&format!("avatar history remove {conversation_id} {}", message_ids.join(" ")), COMMAND_DISPLAY_LIMIT),
                vec![row("Conversation", conversation_id.clone()), row("Messages", short(&message_ids.join(", "), COMMAND_DISPLAY_LIMIT))],
            )
        }
        ControlRequest::OllamaResidencySet { enabled } => (
            format!("Turn Keep the model ready {}?", if *enabled { "on" } else { "off" }),
            "Changes whether this computer keeps Avatar's local model loaded in memory.".to_string(),
            format!("avatar ollama residency set {}", if *enabled { "on" } else { "off" }),
            vec![row("Keep the model ready", if *enabled { "On" } else { "Off" })],
        ),
        ControlRequest::LaunchAtLogin { enabled: Some(enabled) } => (
            format!("Turn launch at login {}?", if *enabled { "on" } else { "off" }),
            "Changes whether Avatar starts when you sign in to this computer.".to_string(),
            format!("avatar launch-at-login {}", if *enabled { "on" } else { "off" }),
            vec![row("Launch at login", if *enabled { "On" } else { "Off" })],
        ),
        ControlRequest::DevicesRevoke { device_id } => (
            "Remove a paired device?".to_string(),
            "Cuts this device off from the conversation until it is paired again.".to_string(),
            format!("avatar devices revoke {device_id}"),
            vec![row("Device", device_id.clone())],
        ),
        ControlRequest::LlamaInstall => (
            "Install Avatar llama.cpp?".to_string(),
            format!("Downloads llama.cpp {} from its official release and installs it for this app.", crate::fast_llama::BUILD),
            "avatar llama install".to_string(),
            vec![row("Build", crate::fast_llama::BUILD)],
        ),
        ControlRequest::LlamaDownload { files } => (
            "Download model files to Avatar llama.cpp?".to_string(),
            "Downloads these files from Hugging Face to this computer.".to_string(),
            "avatar llama download".to_string(),
            files.as_array().map(|files| files.iter().take(8).map(|file| row("File",
                format!("{}/{}", file["repo"].as_str().unwrap_or("?"), file["path"].as_str().unwrap_or("?")))).collect()).unwrap_or_default(),
        ),
        ControlRequest::LlamaServe { request } => (
            "Start a model on Avatar llama.cpp?".to_string(),
            "Loads the model on this computer and points Hermes' avatar-llama provider at it.".to_string(),
            "avatar llama serve".to_string(),
            vec![row("Model", request["file"].as_str().unwrap_or("?")), row("Window", request["window"].to_string())],
        ),
        ControlRequest::LlamaStop => (
            "Stop Avatar llama.cpp?".to_string(),
            "Unloads its model. Replies that use it fail until it starts again.".to_string(),
            "avatar llama stop".to_string(),
            Vec::new(),
        ),
        ControlRequest::LlamaRemove { model } => (
            format!("Remove {model} from Avatar llama.cpp?"),
            "Deletes its files from this computer. Avatar llama.cpp stops first if it serves this model.".to_string(),
            format!("avatar llama remove {model}"),
            vec![row("Model", model.clone())],
        ),
        ControlRequest::Limits { changes } if changes.as_object().is_none_or(|changes| !changes.is_empty()) => {
            let value = |name: &str| changes.get(name).map(|value| if value.is_null() { "Automatic".to_string() } else { value.to_string() });
            (
                "Change how much local models may use?".to_string(),
                "Restarts the local model between requests with these limits. Lower limits can make replies slower.".to_string(),
                "avatar limits".to_string(),
                [("GPU memory cap (%)", "vramPercent"), ("RAM to leave free (GB)", "keepFreeGib"), ("Most chats at once", "maxChats")]
                    .into_iter().filter_map(|(label, name)| Some(row(label, value(name)?))).collect(),
            )
        }
        ControlRequest::StrataPrepare { request } => (
            "Download a model to Strata?".to_string(),
            format!("Installs Strata {} from its official release when needed, then downloads and prepares this model.", crate::strata_engine::CONTROL),
            "avatar strata prepare".to_string(),
            vec![row("Model", request["model"].as_str().unwrap_or("?"))],
        ),
        ControlRequest::StrataServe { request } => (
            "Start a model on Strata?".to_string(),
            "Loads the model on this computer and points Hermes' strata provider at it. Avatar llama.cpp stops first.".to_string(),
            "avatar strata serve".to_string(),
            vec![row("Model", request["model"].as_str().unwrap_or("?")), row("Window", request["window"].to_string())],
        ),
        ControlRequest::StrataStop => (
            "Stop Strata?".to_string(),
            "Unloads its model. Replies that use it fail until it starts again.".to_string(),
            "avatar strata stop".to_string(),
            Vec::new(),
        ),
        ControlRequest::StrataRemove { model } => (
            format!("Remove {model} from Strata?"),
            "Deletes its files from this computer. Strata stops first if it serves this model.".to_string(),
            format!("avatar strata remove {model}"),
            vec![row("Model", model.clone())],
        ),
        ControlRequest::EnginesUpdate { engine, version } => {
            let target = version.clone().unwrap_or_else(|| "the qualified build or newer".into());
            (
                format!("Update the {engine} engine?"),
                "Pins this llama.cpp build in Hermes and installs it. Hermes restarts its local model server on the new build.".to_string(),
                format!("avatar engines update --engine {engine}{}", version.as_ref().map(|v| format!(" --version {v}")).unwrap_or_default()),
                vec![row("Engine", engine.clone()), row("Build", target)],
            )
        }
        ControlRequest::DevicesRestore { device_id, expected_revoked_at } => (
            "Restore a paired device?".to_string(),
            "Lets this device use all your computers and shared chats again.".to_string(),
            format!("avatar devices restore {device_id} {expected_revoked_at}"),
            vec![row("Device", device_id.clone())],
        ),
        ControlRequest::SkillsReset { name } => (
            "Reinstall Avatar's skills?".to_string(),
            "Replaces Avatar's managed Hermes skills with this build's text in every profile. A locally changed copy is kept beside the skill.".to_string(),
            format!("avatar skills reset{}", name.as_ref().map(|name| format!(" {name}")).unwrap_or_default()),
            vec![row("Skills", name.clone().unwrap_or_else(|| "All managed skills".into()))],
        ),
        ControlRequest::MindReview { id, accept } => (
            format!("{} this personality suggestion?", if *accept { "Accept" } else { "Reject" }),
            "Changes what Avatar has learned about how to act with you.".to_string(),
            format!("avatar mind {} {id}", if *accept { "accept" } else { "reject" }),
            vec![row("Suggestion", id.clone())],
        ),
        ControlRequest::MindForget { id } => (
            "Make Avatar forget this?".to_string(),
            "Removes a learned item, an interest, or something from Avatar's hobbies with its files.".to_string(),
            format!("avatar mind forget {id}"),
            vec![row("Item", id.clone())],
        ),
        ControlRequest::MindReset { scope } => (
            format!("Reset Avatar's {scope}?"),
            "Clears this part of Avatar's personality state. Hermes memories it already saved stay until you remove them.".to_string(),
            format!("avatar mind reset {scope}"),
            vec![row("Reset", scope.clone())],
        ),
        ControlRequest::UiCall { action, args } => {
            let shown = if args.is_null() { String::new() } else { format!(" {}", short(&args.to_string(), COMMAND_DISPLAY_LIMIT)) };
            (
                format!("Run the Avatar action {action}?"),
                "Runs this action in the Avatar window, exactly as its button or setting would.".to_string(),
                format!("avatar ui call {action}{shown}"),
                vec![row("Action", action.clone())],
            )
        }
        _ => return None,
    };
    summary.push(row("Asked by", "An agent running avatar"));
    Some(ApprovalView { title, detail, command, summary })
}

/// Hold an agent's change until the owner approves exactly this command. Owner
/// terminals and commands that only read go straight through.
async fn authorize(
    broker: &Broker,
    call: &ControlCall,
    agent_process: bool,
    ttl: std::time::Duration,
) -> Result<(), String> {
    if !(call.agent || agent_process) {
        return Ok(());
    }
    if matches!(&call.request, ControlRequest::UiCall { action, .. } if action.starts_with("auth.")) {
        return Err("Agents cannot access account authentication actions.".into());
    }
    let Some(view) = approval_view(&call.request) else {
        return Ok(());
    };
    let digest = approval::digest(&serde_json::to_string(&call.request).map_err(|e| e.to_string())?);
    let grant = broker
        .request(digest.clone(), view, ttl)
        .await
        .map_err(|refusal| refusal.message())?;
    grant.consume(&digest)
}

/// The same Hermes local-runtime operation the llama.cpp card runs.
async fn local_engine(app: &tauri::AppHandle, command: Value) -> Result<Value, String> {
    let result = crate::hermes_backend::management_request(app, "POST".into(), "/assistant/models/control".into(), None, Some(command), None).await?;
    if result["status"] == "ok" { Ok(result) } else { Err(result["reason"].as_str().unwrap_or("Hermes could not complete the engine step.").to_string()) }
}

async fn dispatch(app: tauri::AppHandle, request: ControlRequest) -> Result<Value, String> {
    use assistant_conversation_store::replica_store::ReplicaRequest;
    use assistant_conversation_store::PairingRepositoryRequest as Pairing;
    fn value<T: serde::Serialize>(v: T) -> Result<Value, String> {
        serde_json::to_value(v).map_err(|e| e.to_string())
    }
    match request {
        ControlRequest::Doctor => Ok(
            json!({"health": crate::assistant_desktop_health(), "setup": crate::assistant_setup::status(&app)?, "hermes": crate::hermes_backend::status(&app), "ollama": crate::llm_backend::status(&app, None).await, "fabric": crate::fabric_admin::status(&app).await, "skills": crate::hermes_backend::skills_status(&app).ok(), "developerApi": crate::developer_api::status(app).await}),
        ),
        ControlRequest::DeviceIdentity => value(crate::device_identity::load_or_create(&app)?),
        ControlRequest::SetupStatus => value(crate::assistant_setup::status(&app)?),
        ControlRequest::HermesStatus => value(crate::hermes_backend::status(&app)),
        ControlRequest::OllamaStatus => value(crate::llm_backend::status(&app, None).await),
        ControlRequest::Capabilities => Ok(json!({
            "commands": [
                "doctor",
                "device identity",
                "devices list",
                "devices revoke",
                "devices restore",
                "profiles list",
                "profiles put",
                "profiles remove",
                "files find <request>",
                "files change <json|->",
                "history list <conversation> [--limit N]",
                "history remove <conversation> <message-id>...",
                "model-configs list",
                "model-configs put",
                "model-configs remove",
                "ollama status",
                "ollama residency get",
                "ollama residency set",
                "models inspect",
                "models pull [--device <device-id>]",
                "models test",
                "config read [--hosts]",
                "config snapshot create",
                "config snapshot list",
                "config snapshot show",
                "config snapshot restore",
                "config apply",
                "setup status",
                "hermes status",
                "engines status",
                "engines update [--engine llamacpp] [--version bNNNNN]",
                "skills status",
                "skills reset [<skill>]",
                "ui state",
                "ui actions",
                "ui call <action> [<json>]",
                "launch-at-login [on|off]",
                "motion list",
                "motion play <name|json|file.json|-> [--seconds N] [--save]",
                "motion stop",
                "motion remove <name>",
                "drive <json|->",
                "background <explore|research|clear> [--seconds N]",
                "profiles status",
                "activity",
                "activity admit <curiosity|personality> --idle <seconds>",
                "activity release <curiosity|personality>",
                "mind",
                "mind conversation",
                "mind propose <json|->",
                "mind offer <run-id>",
                "mind choose <json|->",
                "mind finish <json|->",
                "mind context",
                "mind memory-saved <text> [--removed]",
                "mind accept|reject <id>",
                "mind forget <id>",
                "mind reset <mood|interests|hobbies|learned|all>",
                "capabilities"
            ]
        })),
        ControlRequest::ConfigRead { hosts_only } => {
            crate::self_config::config_read(&app, hosts_only).await
        }
        ControlRequest::FilesFind { request, computer } => crate::file_search::find(&app, &request, computer.as_deref()).await,
        // Asks for approval itself, once it knows every exact file.
        ControlRequest::FilesChange { change } => crate::file_changes::change(&app, change).await,
        ControlRequest::FilesProvide { tool, input } => crate::file_search::provide(&app, &tool, input).await,
        ControlRequest::ModelConfigsList => crate::self_config::model_configs_list(&app).await,
        ControlRequest::SkillsStatus => crate::hermes_backend::skills_status(&app),
        ControlRequest::SkillsReset { name } => crate::hermes_backend::skills_reset(&app, name.as_deref()),
        ControlRequest::UiState => crate::ctl_ui::request(&app, "state", None, Value::Null).await,
        ControlRequest::UiActions => crate::ctl_ui::request(&app, "actions", None, Value::Null).await,
        ControlRequest::UiCall { action, args } => crate::ctl_ui::request(&app, "call", Some(action), args).await,
        ControlRequest::LaunchAtLogin { enabled } => {
            let identifier = app.config().identifier.clone();
            value(match enabled { Some(enabled) => crate::launch_at_login::set(&identifier, enabled)?, None => crate::launch_at_login::status(&identifier) })
        }
        ControlRequest::MotionList => crate::avatar_motion::list(&app),
        ControlRequest::MotionPlay { name, motion, seconds, save } => crate::avatar_motion::play(&app, name, motion, seconds, save).await,
        ControlRequest::MotionStop => crate::avatar_motion::stop(&app).await,
        ControlRequest::Drive { step } => crate::avatar_motion::drive(&app, &step).await,
        ControlRequest::MotionRemove { name } => crate::avatar_motion::remove(&app, &name),
        ControlRequest::Background { kind, seconds } => {
            if kind.as_deref() == Some("research") {
                crate::avatar_activity::priority(&app, seconds.unwrap_or(600.0).clamp(1.0, 3600.0) as u64);
            }
            crate::avatar_motion::background(&app, kind, seconds).await
        }
        ControlRequest::Activity => crate::avatar_activity::snapshot(&app).await,
        ControlRequest::ActivityAdmit { profile, idle_seconds } => crate::avatar_activity::admit(&app, &profile, idle_seconds).await,
        ControlRequest::ActivityDoing { profile, run_id, word } => crate::avatar_activity::doing(&app, &profile, &run_id, &word).await,
        ControlRequest::ActivityRelease { profile, run_id } => crate::avatar_activity::release(&app, &profile, &run_id).await,
        ControlRequest::MindRead => crate::avatar_mind::public(&app),
        ControlRequest::MindConversation { run_id } => crate::avatar_mind::conversation(&app, &run_id).await,
        ControlRequest::MindPropose { proposal } => crate::avatar_activity::commit_result("personality", proposal["runId"].as_str().unwrap_or_default(), || crate::avatar_mind::propose(&app, &proposal)),
        ControlRequest::MindOffer { run_id } => crate::avatar_activity::commit_result("curiosity", &run_id, || crate::avatar_mind::offer(&app, &run_id)),
        ControlRequest::MindChoose { choice } => crate::avatar_activity::commit_claimed("curiosity", choice["runId"].as_str().unwrap_or_default(), |until| crate::avatar_mind::choose(&app, &choice, until)),
        ControlRequest::MindFinish { result } => crate::avatar_activity::commit_result("curiosity", result["runId"].as_str().unwrap_or_default(), || crate::avatar_mind::finish(&app, &result)),
        ControlRequest::MindContext => crate::avatar_mind::read(&app).map(|mind| json!({ "context": mind.context(crate::avatar_mind::now_ms(), crate::hermes_backend::background_extras_on()) })),
        ControlRequest::MindMemorySaved { text, removed } => {
            crate::avatar_mind::update(&app, |mind, _| Ok(json!({ "matched": mind.memory_receipt(&text, removed) })))
        }
        ControlRequest::MindReview { id, accept } => crate::avatar_mind::owner_change(&app, &json!({ "action": "review", "id": id, "accept": accept })).await,
        ControlRequest::MindForget { id } => crate::avatar_mind::owner_change(&app, &json!({ "action": "forget", "id": id })).await,
        ControlRequest::MindReset { scope } => crate::avatar_mind::owner_change(&app, &json!({ "action": "reset", "scope": scope })).await,
        ControlRequest::ModelConfigsPut { config } => {
            crate::self_config::model_configs_put(&app, config).await
        }
        ControlRequest::ModelConfigsRemove { config_id } => {
            crate::self_config::model_configs_remove(&app, config_id).await
        }
        ControlRequest::OllamaResidencyGet => crate::self_config::ollama_residency_get(&app),
        ControlRequest::OllamaResidencySet { enabled } => {
            crate::self_config::ollama_residency_set(&app, enabled).await
        }
        ControlRequest::ConfigSnapshotCreate { label } => {
            crate::self_config::snapshot_create(&app, label).await
        }
        ControlRequest::ConfigSnapshotList => crate::self_config::snapshot_list(&app),
        ControlRequest::ConfigSnapshotShow { id } => crate::self_config::snapshot_show(&app, &id),
        ControlRequest::ConfigSnapshotRestore { id } => {
            crate::self_config::snapshot_restore(&app, &id).await
        }
        ControlRequest::ModelsInspect { model_ref } => value(crate::self_config::models_inspect(&model_ref).await?),
        ControlRequest::ModelsPull { model_ref, .. } => crate::self_config::models_pull(&app, &model_ref).await,
        ControlRequest::ModelsTest { model } => crate::self_config::models_test(&model).await,
        ControlRequest::EnginesStatus => local_engine(&app, json!({"operation": "local_runtime_engine_status"})).await,
        ControlRequest::LlamaStatus => crate::fast_llama::status(&app).await,
        ControlRequest::LlamaInstall => { crate::fast_llama::install(&app).await?; crate::fast_llama::status(&app).await }
        ControlRequest::LlamaDownload { files } => {
            let files = serde_json::from_value(files).map_err(|_| "Model files are [{repo, path, saveAs, sha256?}].".to_string())?;
            crate::fast_llama::download(&app, files).await
        }
        ControlRequest::LlamaServe { request } => {
            let request = serde_json::from_value(request).map_err(|_| "A serve request is {file, window, spec?, draft?, draftMax?, lazy}.".to_string())?;
            crate::fast_llama::serve(&app, request).await
        }
        ControlRequest::LlamaStop => Ok(crate::fast_llama::stop(&app).await),
        ControlRequest::LlamaRemove { model } => crate::fast_llama::remove(&app, &model).await,
        ControlRequest::Limits { changes } => crate::strata_engine::limits(&app, &changes).await,
        ControlRequest::StrataStatus => crate::strata_engine::status(&app).await,
        ControlRequest::StrataPrepare { request } => {
            let request = serde_json::from_value(request).map_err(|e| format!("Invalid Strata request: {e}"))?;
            crate::strata_engine::prepare(&app, request).await
        }
        ControlRequest::StrataServe { request } => {
            let request = serde_json::from_value(request).map_err(|e| format!("Invalid Strata request: {e}"))?;
            crate::strata_engine::serve(&app, request).await
        }
        ControlRequest::StrataStop => Ok(crate::strata_engine::stop(&app).await),
        ControlRequest::StrataRemove { model } => crate::strata_engine::remove(&app, &model).await,
        ControlRequest::EnginesUpdate { version, .. } => {
            let mut command = json!({"operation": "local_runtime_update_engine"});
            if let Some(version) = version { command["version"] = json!(version); }
            local_engine(&app, command).await
        }
        ControlRequest::ConfigApply { payload } => {
            crate::self_config::config_apply(&app, payload).await
        }
        ControlRequest::ProfilesList => {
            crate::assistant_desktop_history_replica(app, ReplicaRequest::ProfileTemplates {}).await
        }
        ControlRequest::ProfilesStatus => crate::avatar_activity::profiles_status(&app).await,
        ControlRequest::HistoryList { conversation_id, limit } => {
            let transcript = crate::assistant_desktop_history_replica(
                app,
                ReplicaRequest::Transcript { conversation_id: conversation_id.clone() },
            )
            .await?;
            Ok(history_rows(&conversation_id, &transcript, limit.unwrap_or(HISTORY_LIST_DEFAULT)))
        }
        ControlRequest::HistoryRemove { conversation_id, message_ids } => {
            if message_ids.is_empty() || message_ids.len() > HISTORY_REMOVE_MAX {
                return Err(format!("Name between 1 and {HISTORY_REMOVE_MAX} message ids."));
            }
            let mut unique = message_ids;
            unique.sort();
            unique.dedup();
            let result = crate::assistant_desktop_history_replica(
                app.clone(),
                ReplicaRequest::Author {
                    stream_id: format!("thread:{conversation_id}"),
                    event: json!({"kind": "message_removed", "conversationId": conversation_id, "messageIds": unique}),
                },
            )
            .await?;
            let _ = app.emit("assistant://replica-changed", ());
            Ok(result)
        }
        // Unpair here if paired, then revoke in the signed roster, which also
        // covers identities this computer never paired.
        ControlRequest::DevicesRevoke { device_id } => {
            crate::assistant_desktop_conversation_pairing(
                app.clone(),
                Pairing::RevokeDevice {
                    device_id: device_id.clone(),
                    revoked_at: chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
                },
            )
            .await?;
            let result = crate::assistant_desktop_history_replica(
                app.clone(),
                ReplicaRequest::RevokeRosterDevice { device_id },
            )
            .await?;
            let _ = app.emit("assistant://replica-changed", ());
            Ok(result)
        }
        ControlRequest::DevicesRestore { device_id, expected_revoked_at } => {
            let result = crate::assistant_desktop_history_replica(
                app.clone(),
                ReplicaRequest::RestoreDevice { device_id, expected_revoked_at },
            )
            .await?;
            let result = restored_or_refused(result)?;
            let _ = app.emit("assistant://replica-changed", ());
            Ok(result)
        }
        ControlRequest::ProfilesPut { template } => {
            let result = crate::assistant_desktop_history_replica(
                app.clone(),
                ReplicaRequest::Author {
                    stream_id: "profiles".into(),
                    event: json!({"kind": "profile_template_put", "template": template}),
                },
            )
            .await?;
            let _ = app.emit("assistant://replica-changed", ());
            Ok(result)
        }
        ControlRequest::ProfilesRemove { template_id } => {
            if template_id == "assistant-companion" {
                return Err("The default Avatar profile cannot be removed.".into());
            }
            let result = crate::assistant_desktop_history_replica(
                app.clone(),
                ReplicaRequest::Author {
                    stream_id: "profiles".into(),
                    event: json!({"kind": "profile_template_removed", "templateId": template_id}),
                },
            )
            .await?;
            let _ = app.emit("assistant://replica-changed", ());
            Ok(result)
        }
        request => {
            let pairing = match request {
                ControlRequest::DevicesList => Pairing::ListPairedDevices {},
                _ => unreachable!(),
            };
            value(
                crate::assistant_desktop_conversation_pairing(app, pairing)
                    .await?
                    .payload,
            )
        }
    }
}

async fn serve<S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin>(
    stream: S,
    app: tauri::AppHandle,
    agent_process: bool,
) {
    const MAX_REQUEST_BYTES: usize = 2 * 1024 * 1024;
    let (read, mut write) = tokio::io::split(stream);
    let mut line = String::new();
    // Bound only reading the request line; long-running commands like `models pull`,
    // `models test`, and `config apply` execute without an artificial dispatch timeout.
    let read = tokio::time::timeout(
        std::time::Duration::from_secs(30),
        BufReader::new(read)
            .take((MAX_REQUEST_BYTES + 1) as u64)
            .read_line(&mut line),
    )
    .await;
    let response = match read {
        Ok(Ok(n)) if n > 0 && n <= MAX_REQUEST_BYTES && line.ends_with('\n') => {
            match serde_json::from_str::<ControlCall>(&line) {
                Ok(call) => ControlResponse::from_result(async {
                    if let ControlRequest::ModelsPull { model_ref, device_id } = &call.request {
                        crate::self_config::validate_model_ref(model_ref)?;
                        if let Some(target) = device_id {
                            let local_id = crate::device_identity::load_or_create(&app)?;
                            if target != &local_id {
                                return Err("This command downloads to Ollama on this computer only. Use Settings → Computer for the target device, or run the command there.".into());
                            }
                        }
                    }
                    authorize(Broker::global(), &call, agent_process, approval::ttl()).await?;
                    dispatch(app, call.request).await
                }.await),
                Err(e) => ControlResponse::from_result(Err(format!("Invalid request: {e}"))),
            }
        }
        _ => ControlResponse::from_result(Err("Invalid or oversized request".into())),
    };
    if let Ok(mut data) = serde_json::to_vec(&response) {
        data.push(b'\n');
        let _ = write.write_all(&data).await;
    }
}

#[cfg(unix)]
fn unix_peer_pid(stream: &tokio::net::UnixStream) -> Option<u32> {
    let pid = stream.peer_cred().ok()?.pid()?;
    u32::try_from(pid).ok().filter(|pid| *pid != 0)
}

#[cfg(unix)]
fn unix_peer_needs_approval(stream: &tokio::net::UnixStream) -> bool {
    unix_peer_pid(stream)
        .and_then(crate::hidden_process::unix_process_is_owned)
        .unwrap_or(true)
}

#[cfg(unix)]
pub fn start(app: tauri::AppHandle) -> Result<(), String> {
    use std::os::unix::fs::{FileTypeExt, MetadataExt, PermissionsExt};
    let path = protocol::endpoint()?;
    let parent = path
        .parent()
        .ok_or("Control socket needs a parent directory")?;
    if !parent.exists() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o700))
            .map_err(|e| e.to_string())?;
    }
    let meta = std::fs::symlink_metadata(parent).map_err(|e| e.to_string())?;
    if !meta.is_dir() || meta.uid() != unsafe { libc::geteuid() } || meta.mode() & 0o077 != 0 {
        return Err("Control socket parent must be an owner-only directory".into());
    }
    if let Ok(meta) = std::fs::symlink_metadata(&path) {
        if !meta.file_type().is_socket() || meta.uid() != unsafe { libc::geteuid() } {
            return Err("Refusing to replace control endpoint".into());
        }
        if std::os::unix::net::UnixStream::connect(&path).is_ok() {
            return Err("Control endpoint is already active".into());
        }
        std::fs::remove_file(&path).map_err(|e| e.to_string())?;
    }
    let listener = std::os::unix::net::UnixListener::bind(&path).map_err(|e| e.to_string())?;
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600))
        .map_err(|e| e.to_string())?;
    listener.set_nonblocking(true).map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn(async move {
        let listener = match tokio::net::UnixListener::from_std(listener) {
            Ok(l) => l,
            Err(e) => {
                eprintln!("[avatar] {e}");
                return;
            }
        };
        while let Ok((stream, _)) = listener.accept().await {
            let needs_approval = unix_peer_needs_approval(&stream);
            tauri::async_runtime::spawn(serve(stream, app.clone(), needs_approval));
        }
    });
    Ok(())
}

#[cfg(windows)]
pub fn start(app: tauri::AppHandle) -> Result<(), String> {
    use tokio::net::windows::named_pipe::ServerOptions;
    use windows_sys::Win32::{
        Foundation::{CloseHandle, LocalFree},
        Security::{
            Authorization::{
                ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW,
            },
            GetTokenInformation, TokenUser, SECURITY_ATTRIBUTES, TOKEN_QUERY, TOKEN_USER,
        },
        System::Threading::{GetCurrentProcess, OpenProcessToken},
    };
    fn create(
        path: &std::path::Path,
        first: bool,
    ) -> Result<tokio::net::windows::named_pipe::NamedPipeServer, String> {
        let mut descriptor = std::ptr::null_mut();
        unsafe {
            let mut token = std::ptr::null_mut();
            if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0 {
                return Err(std::io::Error::last_os_error().to_string());
            }
            let mut size = 0;
            GetTokenInformation(token, TokenUser, std::ptr::null_mut(), 0, &mut size);
            let mut data = vec![
                0usize;
                (size as usize + std::mem::size_of::<usize>() - 1)
                    / std::mem::size_of::<usize>()
            ];
            let ok = GetTokenInformation(
                token,
                TokenUser,
                data.as_mut_ptr() as *mut _,
                size,
                &mut size,
            );
            CloseHandle(token);
            if ok == 0 {
                return Err(std::io::Error::last_os_error().to_string());
            }
            let user = &*(data.as_ptr() as *const TOKEN_USER);
            let mut sid = std::ptr::null_mut();
            if ConvertSidToStringSidW(user.User.Sid, &mut sid) == 0 {
                return Err(std::io::Error::last_os_error().to_string());
            }
            let mut length = 0;
            while *sid.add(length) != 0 {
                length += 1;
            }
            let sid_text = String::from_utf16_lossy(std::slice::from_raw_parts(sid, length));
            LocalFree(sid as _);
            let sddl: Vec<u16> = format!("D:P(A;;GA;;;{sid_text})\0")
                .encode_utf16()
                .collect();
            if ConvertStringSecurityDescriptorToSecurityDescriptorW(
                sddl.as_ptr(),
                1,
                &mut descriptor,
                std::ptr::null_mut(),
            ) == 0
            {
                return Err(std::io::Error::last_os_error().to_string());
            }
            let mut attrs = SECURITY_ATTRIBUTES {
                nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
                lpSecurityDescriptor: descriptor,
                bInheritHandle: 0,
            };
            let result = ServerOptions::new()
                .first_pipe_instance(first)
                .reject_remote_clients(true)
                .create_with_security_attributes_raw(path, &mut attrs as *mut _ as *mut _)
                .map_err(|e| e.to_string());
            LocalFree(descriptor as _);
            result
        }
    }
    fn client_pid(server: &tokio::net::windows::named_pipe::NamedPipeServer) -> Option<u32> {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::System::Pipes::GetNamedPipeClientProcessId;
        let mut pid = 0;
        (unsafe { GetNamedPipeClientProcessId(server.as_raw_handle() as _, &mut pid) } != 0).then_some(pid)
    }
    let path = protocol::endpoint()?;
    // Create inside the async runtime, but surface first-instance failure at startup.
    let (tx, rx) = std::sync::mpsc::sync_channel(1);
    tauri::async_runtime::spawn(async move {
        let mut server = match create(&path, true) {
            Ok(s) => {
                let _ = tx.send(Ok(()));
                s
            }
            Err(e) => {
                let _ = tx.send(Err(e));
                return;
            }
        };
        loop {
            if let Err(e) = server.connect().await {
                eprintln!("[avatar] {e}");
                return;
            }
            let next = match create(&path, false) {
                Ok(s) => s,
                Err(e) => {
                    eprintln!("[avatar] {e}");
                    return;
                }
            };
            let agent_process = client_pid(&server).is_some_and(crate::hidden_process::is_owned_by_app);
            tauri::async_runtime::spawn(serve(server, app.clone(), agent_process));
            server = next;
        }
    });
    rx.recv().map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use std::time::Duration;

    fn call(agent: bool, json: &str) -> ControlCall {
        let mut call: ControlCall = serde_json::from_str(json).unwrap();
        call.agent = agent;
        call
    }

    #[test]
    fn a_refused_device_restore_is_an_error() {
        assert_eq!(restored_or_refused(json!({"restored": true})), Ok(json!({"restored": true})));
        assert!(restored_or_refused(json!({"restored": false})).unwrap_err().contains("devices list"));
    }

    const MUTATING: &[&str] = &[
        r#"{"command":"models_pull","model_ref":"qwen3:4b"}"#,
        r#"{"command":"config_apply","payload":{"modelConfigs":[{"configId":"default"}]}}"#,
        r#"{"command":"config_snapshot_restore","id":"snap-1"}"#,
        r#"{"command":"model_configs_put","config":{"configId":"fast"}}"#,
        r#"{"command":"model_configs_remove","config_id":"fast"}"#,
        r#"{"command":"profiles_put","template":{"templateId":"builder"}}"#,
        r#"{"command":"profiles_remove","template_id":"builder"}"#,
        r#"{"command":"ollama_residency_set","enabled":true}"#,
        r#"{"command":"devices_revoke","device_id":"phone"}"#,
        r#"{"command":"devices_restore","device_id":"phone","expected_revoked_at":"v1"}"#,
        r#"{"command":"engines_update","engine":"llamacpp"}"#,
        r#"{"command":"ui_call","action":"onboarding.completeAll"}"#,
        r#"{"command":"skills_reset"}"#,
        r#"{"command":"llama_install"}"#,
        r#"{"command":"llama_download","files":[]}"#,
        r#"{"command":"llama_serve","request":{"file":"m.gguf","window":65536}}"#,
        r#"{"command":"llama_stop"}"#,
        r#"{"command":"strata_prepare","request":{"model":"m"}}"#,
        r#"{"command":"strata_serve","request":{"model":"m","window":65536}}"#,
        r#"{"command":"strata_stop"}"#,
        r#"{"command":"limits","changes":{"maxChats":1}}"#,
        r#"{"command":"strata_remove","model":"m"}"#,
        r#"{"command":"ui_call","action":"replica.modelConfigs","args":[]}"#,
        r#"{"command":"history_remove","conversation_id":"assistant-companion","message_ids":["m1"]}"#,
    ];
    const READ_ONLY: &[&str] = &[
        r#"{"command":"doctor"}"#,
        r#"{"command":"config_read"}"#,
        r#"{"command":"config_read","hosts_only":true}"#,
        r#"{"command":"config_snapshot_create"}"#,
        r#"{"command":"config_snapshot_list"}"#,
        r#"{"command":"models_inspect","model_ref":"qwen3:4b"}"#,
        r#"{"command":"models_test","model":"qwen3:4b"}"#,
        r#"{"command":"model_configs_list"}"#,
        r#"{"command":"profiles_list"}"#,
        r#"{"command":"ollama_residency_get"}"#,
        r#"{"command":"devices_list"}"#,
        r#"{"command":"engines_status"}"#,
        r#"{"command":"llama_status"}"#,
        r#"{"command":"strata_status"}"#,
        r#"{"command":"limits","changes":{}}"#,
        r#"{"command":"ui_state"}"#,
        r#"{"command":"skills_status"}"#,
        r#"{"command":"ui_actions"}"#,
        r#"{"command":"history_list","conversation_id":"assistant-companion","limit":20}"#,
        r#"{"command":"files_find","request":"my lease"}"#,
    ];

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    #[test]
    #[ignore = "subprocess for unix_control_socket_enforces_approval_by_peer_process"]
    fn unix_control_client() {
        use std::io::{Read, Write};

        assert!(std::env::var_os(CALLER_ENV).is_none());
        let path = std::env::var_os("ASSISTANT_TEST_CONTROL_SOCKET").unwrap();
        if std::env::var_os("ASSISTANT_TEST_CONTROL_NEW_SESSION").is_some() {
            // SAFETY: setsid takes no arguments and only changes this subprocess.
            assert!(unsafe { libc::setsid() } > 0);
        }
        let mut stream = std::os::unix::net::UnixStream::connect(path).unwrap();
        stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        writeln!(stream, "{}", MUTATING[0]).unwrap();
        // Remain alive while the server resolves the socket's peer PID.
        assert_eq!(stream.read(&mut [0]).unwrap(), 0);
    }

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    #[tokio::test]
    async fn unix_control_socket_enforces_approval_by_peer_process() {
        use tokio::net::{UnixListener, UnixStream};
        use wait_timeout::ChildExt;

        // Keep the path short enough for macOS sockaddr_un.
        let dir = tempfile::tempdir_in("/tmp").unwrap();
        let path = dir.path().join("control.sock");
        let listener = UnixListener::bind(&path).unwrap();
        let broker = Broker::default();
        let ttl = Duration::from_millis(20);

        for (custom_group, new_session) in [(false, false), (true, false), (false, true)] {
            let mut command = crate::hidden_process::command(std::env::current_exe().unwrap());
            command
                .args(["--exact", "agent_ctl::tests::unix_control_client", "--ignored"])
                .env("ASSISTANT_TEST_CONTROL_SOCKET", &path)
                .env_remove(CALLER_ENV);
            if custom_group {
                command.process_group(0);
            }
            if new_session {
                command.env("ASSISTANT_TEST_CONTROL_NEW_SESSION", "1");
            }
            let mut child = command.spawn().unwrap();
            let result = async {
                let (mut stream, _) = tokio::time::timeout(Duration::from_secs(5), listener.accept())
                    .await.unwrap().unwrap();
                assert_eq!(unix_peer_pid(&stream), Some(child.id()));
                let needs_approval = unix_peer_needs_approval(&stream);
                let mut line = String::new();
                BufReader::new(&mut stream).read_line(&mut line).await.unwrap();
                let call: ControlCall = serde_json::from_str(&line).unwrap();
                assert!(!call.agent);
                authorize(&broker, &call, needs_approval, ttl).await
            }.await;
            let status = child.wait_timeout(Duration::from_secs(5)).unwrap();
            if status.is_none() {
                child.kill().unwrap();
                child.wait().unwrap();
            }
            assert!(status.is_some_and(|status| status.success()));
            assert!(result.unwrap_err().contains("did not approve"));
        }

        // The server process itself has no owned ancestry, just like an owner terminal.
        let _owner = UnixStream::connect(&path).await.unwrap();
        let (stream, _) = listener.accept().await.unwrap();
        authorize(&broker, &call(false, MUTATING[0]), unix_peer_needs_approval(&stream), ttl)
            .await.unwrap();
    }

    #[test]
    fn every_change_needs_approval_and_nothing_that_only_reads_does() {
        for json in MUTATING {
            assert!(approval_view(&call(true, json).request).is_some(), "{json}");
        }
        for json in READ_ONLY {
            assert!(approval_view(&call(true, json).request).is_none(), "{json}");
        }
    }

    #[test]
    fn the_card_names_the_exact_command_and_flags_the_shared_default() {
        let view = approval_view(&call(true, r#"{"command":"config_apply","payload":{"testModel":"m-64k","modelConfigs":[{"configId":"default"}],"ollamaResidency":{"keepModelReady":true}}}"#).request).unwrap();
        assert!(view.command.starts_with("avatar config apply {"));
        assert!(view.command.contains("\"configId\":\"default\""));
        let configs = view.summary.iter().find(|row| row.label == "Model configs").unwrap();
        assert!(configs.value.contains("shared default"));
        let pull = approval_view(&call(true, r#"{"command":"models_pull","model_ref":"qwen3:4b"}"#).request).unwrap();
        assert_eq!(pull.command, "avatar models pull qwen3:4b");
        assert!(pull.summary.iter().any(|row| row.label == "Download to"));
        let hosted = approval_view(&call(true, r#"{"command":"models_pull","model_ref":"qwen3:4b","device_id":"host-1"}"#).request).unwrap();
        assert_eq!(hosted.command, "avatar models pull qwen3:4b --device host-1");
    }

    #[tokio::test]
    async fn an_agent_change_is_refused_when_the_owner_does_not_answer() {
        let broker = Broker::default();
        let error = authorize(&broker, &call(true, MUTATING[0]), false, Duration::from_millis(40))
            .await
            .unwrap_err();
        assert!(error.contains("did not approve"), "{error}");
        // The process check alone is enough, so dropping the marker does not skip approval.
        let error = authorize(&broker, &call(false, MUTATING[1]), true, Duration::from_millis(40))
            .await
            .unwrap_err();
        assert!(error.contains("did not approve"), "{error}");
    }

    #[tokio::test]
    async fn an_agent_change_runs_only_after_the_owner_approves_it() {
        let broker = Arc::new(Broker::default());
        let waiting = {
            let broker = broker.clone();
            tokio::spawn(async move {
                authorize(&broker, &call(true, MUTATING[0]), false, Duration::from_secs(5)).await
            })
        };
        let pending = loop {
            if let Some(row) = broker.pending().into_iter().next() {
                break row;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        };
        assert_eq!(pending.view.command, "avatar models pull qwen3:4b");
        broker.decide(&pending.id, true).unwrap();
        waiting.await.unwrap().unwrap();
        // The approval was spent: the same command asked again waits for a new one.
        let again = authorize(&broker, &call(true, MUTATING[0]), false, Duration::from_millis(40)).await;
        assert!(again.is_err());
    }

    #[tokio::test]
    async fn an_approval_for_one_command_does_not_run_another() {
        let broker = Arc::new(Broker::default());
        let waiting = {
            let broker = broker.clone();
            tokio::spawn(async move {
                authorize(&broker, &call(true, MUTATING[0]), false, Duration::from_secs(5)).await
            })
        };
        let pending = loop {
            if let Some(row) = broker.pending().into_iter().next() {
                break row;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        };
        // The card is about the pull; a different command shows its own card.
        let other = {
            let broker = broker.clone();
            tokio::spawn(async move {
                authorize(&broker, &call(true, MUTATING[1]), false, Duration::from_millis(60)).await
            })
        };
        assert!(other.await.unwrap().is_err());
        broker.decide(&pending.id, false).unwrap();
        assert!(waiting.await.unwrap().unwrap_err().contains("denied"));
    }

    #[tokio::test]
    async fn the_owner_terminal_and_read_only_commands_are_not_held() {
        let broker = Broker::default();
        for json in MUTATING {
            authorize(&broker, &call(false, json), false, Duration::from_millis(10)).await.unwrap();
        }
        for json in READ_ONLY {
            authorize(&broker, &call(true, json), true, Duration::from_millis(10)).await.unwrap();
        }
        assert!(broker.pending().is_empty());
    }
}
