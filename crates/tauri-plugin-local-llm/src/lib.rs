use serde::{Deserialize, Serialize};
use tauri::{
    ipc::Channel,
    plugin::{Builder, TauriPlugin},
    Runtime,
};

#[cfg(target_os = "ios")]
use tauri::{plugin::PluginHandle, Manager};

mod qualification;
pub use qualification::wiring_requested;
use qualification::Qualification;

#[cfg(target_os = "ios")]
tauri::ios_plugin_binding!(init_plugin_local_llm);

/// Matches `LIVE_RAM_HEADROOM_BYTES` in the shared fit evaluator: the app must
/// keep this much memory free beyond the model's measured peak.
const LIVE_RAM_HEADROOM: u64 = 2 * 1024 * 1024 * 1024;
const UNSUPPORTED: &str = "On-device replies are unavailable on this device — replies go to your desktop.";
const NOT_QUALIFIED: &str = "Not qualified on this iPhone yet — replies go to your desktop.";

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct ModelPin {
    id: &'static str,
    label: &'static str,
    repo: &'static str,
    revision: &'static str,
    file: &'static str,
    bytes: u64,
    sha256: &'static str,
    runtime_revision: &'static str,
    context_tokens: u32,
    estimated_peak_bytes: u64,
}

fn model_pin() -> ModelPin {
    serde_json::from_str(include_str!("../model.json")).expect("valid on-device model pin")
}

#[derive(Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
struct Hardware {
    simulator: bool,
    runtime_supported: bool,
    hardware_class: String,
    total_ram_bytes: u64,
    available_ram_bytes: u64,
    available_ram_source: String,
    app_memory_bytes: u64,
    installed: bool,
    loaded: bool,
    unload_reason: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Status {
    model: ModelPin,
    qualification: Qualification,
    reason: Option<&'static str>,
    live_ram_headroom_bytes: u64,
    #[serde(flatten)]
    hardware: Hardware,
}

impl Status {
    fn from_hardware(hardware: Hardware) -> Self {
        let model = model_pin();
        let receipts = serde_json::from_str::<Vec<qualification::Receipt<'_>>>(
            include_str!("../qualification.json"),
        )
        .expect("valid reviewed on-device qualification receipts");
        let qualification = qualification::evaluate(&hardware, &model, &receipts, wiring_requested());
        let reason = if !hardware.runtime_supported {
            Some(UNSUPPORTED)
        } else if qualification == Qualification::Unqualified {
            Some(NOT_QUALIFIED)
        } else {
            None
        };
        Self {
            model,
            qualification,
            reason,
            live_ram_headroom_bytes: LIVE_RAM_HEADROOM,
            hardware,
        }
    }

    #[cfg(target_os = "ios")]
    fn require_enabled(&self) -> Result<(), String> {
        self.reason.map_or(Ok(()), |reason| Err(reason.into()))
    }
}

#[cfg(target_os = "ios")]
struct NativeLlm<R: Runtime>(PluginHandle<R>);

#[cfg(target_os = "ios")]
impl<R: Runtime> NativeLlm<R> {
    async fn call<T: serde::de::DeserializeOwned>(
        &self,
        method: &str,
        args: impl Serialize,
    ) -> Result<T, String> {
        self.0.run_mobile_plugin_async(method, args).await.map_err(|err| err.to_string())
    }

    async fn status(&self) -> Result<Status, String> {
        self.call("status", model_pin()).await.map(Status::from_hardware)
    }
}

#[tauri::command]
async fn status<R: Runtime>(app: tauri::AppHandle<R>) -> Result<Status, String> {
    #[cfg(target_os = "ios")]
    return app.state::<NativeLlm<R>>().status().await;
    #[cfg(not(target_os = "ios"))]
    {
        let _ = app;
        Ok(Status::from_hardware(Hardware::default()))
    }
}

#[tauri::command]
async fn install<R: Runtime>(app: tauri::AppHandle<R>) -> Result<Status, String> {
    #[cfg(target_os = "ios")]
    {
        let plugin = app.state::<NativeLlm<R>>();
        plugin.status().await?.require_enabled()?;
        plugin.call::<()>("install", model_pin()).await?;
        plugin.status().await
    }
    #[cfg(not(target_os = "ios"))]
    unsupported(app)
}

#[tauri::command]
async fn remove<R: Runtime>(app: tauri::AppHandle<R>) -> Result<Status, String> {
    #[cfg(target_os = "ios")]
    {
        let plugin = app.state::<NativeLlm<R>>();
        plugin.call::<()>("remove", model_pin()).await?;
        plugin.status().await
    }
    #[cfg(not(target_os = "ios"))]
    unsupported(app)
}

#[cfg(target_os = "ios")]
async fn ensure_loaded<R: Runtime>(plugin: &NativeLlm<R>) -> Result<Status, String> {
    let status = plugin.status().await?;
    status.require_enabled()?;
    if !status.hardware.installed {
        return Err("Download the on-device model first.".into());
    }
    if !status.hardware.loaded {
        plugin.call::<()>("loadModel", serde_json::json!({
            "model": status.model,
            "requiredAvailableBytes": status.model.estimated_peak_bytes + LIVE_RAM_HEADROOM,
        })).await?;
    }
    plugin.status().await
}

#[tauri::command]
async fn load<R: Runtime>(app: tauri::AppHandle<R>) -> Result<Status, String> {
    #[cfg(target_os = "ios")]
    return ensure_loaded(&*app.state::<NativeLlm<R>>()).await;
    #[cfg(not(target_os = "ios"))]
    unsupported(app)
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Generation {
    reply_text: String,
    latency_ms: f64,
    first_token_ms: f64,
    tokens_per_second: f64,
    generated_tokens: u32,
    peak_app_memory_bytes: u64,
    served_context_tokens: u32,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct GenerationResult {
    qualification: Qualification,
    #[serde(flatten)]
    generation: Generation,
}

#[tauri::command]
async fn generate<R: Runtime>(
    app: tauri::AppHandle<R>,
    prompt: String,
    on_delta: Channel<String>,
) -> Result<GenerationResult, String> {
    #[cfg(target_os = "ios")]
    {
        let prompt = prompt.trim();
        if prompt.is_empty() || prompt.len() > 32_000 {
            return Err("Enter a prompt of up to 32,000 bytes.".into());
        }
        let plugin = app.state::<NativeLlm<R>>();
        let status = ensure_loaded(&plugin).await?;
        let generation = plugin.call("generate", serde_json::json!({
            "prompt": prompt,
            "onDelta": on_delta,
        })).await?;
        Ok(GenerationResult { qualification: status.qualification, generation })
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = (prompt, on_delta);
        unsupported(app)
    }
}

#[tauri::command]
async fn cancel<R: Runtime>(app: tauri::AppHandle<R>) -> Result<(), String> {
    #[cfg(target_os = "ios")]
    return app.state::<NativeLlm<R>>().call("cancel", ()).await;
    #[cfg(not(target_os = "ios"))]
    unsupported(app)
}

#[tauri::command]
async fn unload<R: Runtime>(app: tauri::AppHandle<R>) -> Result<(), String> {
    #[cfg(target_os = "ios")]
    return app.state::<NativeLlm<R>>().call("unload", ()).await;
    #[cfg(not(target_os = "ios"))]
    unsupported(app)
}

#[cfg(not(target_os = "ios"))]
fn unsupported<T, R: Runtime>(_app: tauri::AppHandle<R>) -> Result<T, String> {
    Err("The on-device model runtime is currently supported on iOS only.".into())
}

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("local-llm")
        .invoke_handler(tauri::generate_handler![status, install, remove, load, generate, cancel, unload])
        .setup(|_app, _api| {
            #[cfg(target_os = "ios")]
            _app.manage(NativeLlm(_api.register_ios_plugin(init_plugin_local_llm)?));
            Ok(())
        })
        .build()
}
