//! Native owner for the optional Developer API. It binds the standalone
//! `assistant-developer-api` gateway to the host's existing Ollama endpoint and
//! app storage. It never starts a model, Hermes, a tool or an OpenRTC session,
//! and ordinary Assistant clients do not use it.
use assistant_developer_api::{
    Gateway, IssueKey, IssuedKey, Running, RuntimeTargets, Settings, Snapshot,
};
use serde::Serialize;
use std::{collections::BTreeMap, sync::Arc};
use tauri::Manager;
use tokio::sync::Mutex;

/// Host-owned gateway state. The gateway holds an exclusive storage lock, so a
/// second process for the same app data cannot become a competing writer.
#[derive(Default)]
pub struct State {
    inner: Mutex<Owner>,
}
#[derive(Default)]
struct Owner {
    gateway: Option<Arc<Gateway>>,
    running: Option<Running>,
    listen_error: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    available: bool,
    unavailable_reason: Option<String>,
    snapshot: Option<Snapshot>,
    listen_error: Option<String>,
    /// Models the local runtime reports; sharing is still explicit per model.
    available_models: Vec<String>,
    /// Hermes agent profiles with a qualified native API target. Empty until the
    /// host can supply one; the UI must not show a nonfunctional agent toggle.
    available_agents: Vec<String>,
    responses_qualified: bool,
}

/// Accepts only the managed Ollama endpoint on this machine. A remote or
/// external-provider runtime cannot be shared through this gateway.
pub(crate) fn ollama_target() -> Result<url::Url, String> {
    shareable_endpoint(&crate::llm_backend::ollama_endpoint())
}

fn shareable_endpoint(endpoint: &str) -> Result<url::Url, String> {
    let mut url = url::Url::parse(endpoint)
        .map_err(|_| "The configured model runtime endpoint is not a valid URL.")?;
    if url.scheme() != "http" {
        return Err("Only a local, unencrypted Ollama endpoint can be shared.".into());
    }
    match url.host() {
        Some(url::Host::Domain("localhost")) => {
            url.set_ip_host(std::net::Ipv4Addr::LOCALHOST.into())
                .map_err(|_| "Cannot normalise the local model endpoint.")?;
        }
        Some(url::Host::Ipv4(ip)) if ip.is_loopback() => {}
        Some(url::Host::Ipv6(ip)) if ip.is_loopback() => {}
        _ => return Err("Only a loopback Ollama endpoint can be shared.".into()),
    }
    url.set_path("/");
    Ok(url)
}

async fn open_gateway(app: &tauri::AppHandle) -> Result<Arc<Gateway>, String> {
    let directory = app
        .path()
        .app_local_data_dir()
        .map_err(|_| "Developer API storage is unavailable.")?
        .join("developer-api");
    let ollama = ollama_target()?;
    let inventory = crate::llm_backend::status(app, None).await;
    let ollama_models = if inventory.provider == "ollama" {
        inventory.models
    } else {
        vec![]
    };
    let (llamacpp_origin, llamacpp_models) =
        crate::hermes_backend::developer_api_llamacpp_targets(app);
    let targets = RuntimeTargets {
        ollama,
        llamacpp: llamacpp_origin
            .as_deref()
            .and_then(|origin| shareable_endpoint(origin).ok()),
        ollama_models,
        llamacpp_models,
        // Not qualified against the installed runtime; the gateway reports 501.
        inference_responses: false,
        agents: BTreeMap::new(),
    };
    Gateway::open(&directory, targets)
}

async fn gateway(app: &tauri::AppHandle, owner: &mut Owner) -> Result<Arc<Gateway>, String> {
    if let Some(gateway) = &owner.gateway {
        return Ok(gateway.clone());
    }
    let opened = open_gateway(app).await?;
    owner.gateway = Some(opened.clone());
    Ok(opened)
}

/// Make the listener match persisted settings. Disabled means no socket.
async fn reconcile(owner: &mut Owner, gateway: &Arc<Gateway>) {
    let snapshot = gateway.snapshot();
    let wanted = snapshot.settings.enabled;
    let port_changed = snapshot.listening_url.as_deref().is_some_and(|url| {
        snapshot.settings.port != 0
            && url.rsplit(':').next().and_then(|p| p.parse::<u16>().ok())
                != Some(snapshot.settings.port)
    });
    if owner.running.is_some() && (!wanted || port_changed) {
        if let Some(running) = owner.running.take() {
            running.stop().await;
        }
    }
    if wanted && owner.running.is_none() {
        match gateway.start().await {
            Ok(running) => {
                owner.running = Some(running);
                owner.listen_error = None;
            }
            Err(error) => owner.listen_error = Some(error),
        }
    } else if !wanted {
        owner.listen_error = None;
    }
}

async fn status_of(app: &tauri::AppHandle, owner: &mut Owner) -> Status {
    let unavailable = |reason: String| Status {
        available: false,
        unavailable_reason: Some(reason),
        snapshot: None,
        listen_error: None,
        available_models: vec![],
        available_agents: vec![],
        responses_qualified: false,
    };
    let gateway = match gateway(app, owner).await {
        Ok(gateway) => gateway,
        Err(reason) => return unavailable(reason),
    };
    let models = crate::llm_backend::status(app, None).await;
    let mut available_models = if models.provider == "ollama" { models.models } else { vec![] };
    if let Some((id, _, _)) = crate::strata_engine::managed_inference_target().await {
        if !available_models.contains(&id) { available_models.push(id); }
    }
    Status {
        available: true,
        unavailable_reason: None,
        snapshot: Some(gateway.snapshot()),
        listen_error: owner.listen_error.clone(),
        available_models,
        available_agents: vec![],
        responses_qualified: false,
    }
}

/// Restore a previously enabled listener at launch. A busy port is reported in
/// status instead of silently choosing another port.
pub async fn restore(app: tauri::AppHandle) {
    let state = app.state::<State>();
    let mut owner = state.inner.lock().await;
    if let Ok(gateway) = gateway(&app, &mut owner).await {
        reconcile(&mut owner, &gateway).await;
    }
}

pub async fn status(app: tauri::AppHandle) -> Status {
    let state = app.state::<State>();
    let mut owner = state.inner.lock().await;
    status_of(&app, &mut owner).await
}

pub async fn configure(app: tauri::AppHandle, settings: Settings) -> Result<Status, String> {
    let state = app.state::<State>();
    let mut owner = state.inner.lock().await;
    let gateway = gateway(&app, &mut owner).await?;
    gateway.configure(settings)?;
    reconcile(&mut owner, &gateway).await;
    Ok(status_of(&app, &mut owner).await)
}

pub async fn issue_key(app: tauri::AppHandle, args: IssueKey) -> Result<IssuedKey, String> {
    let state = app.state::<State>();
    let mut owner = state.inner.lock().await;
    gateway(&app, &mut owner).await?.issue_key(args)
}

pub async fn revoke_key(app: tauri::AppHandle, id: String) -> Result<Status, String> {
    let state = app.state::<State>();
    let mut owner = state.inner.lock().await;
    gateway(&app, &mut owner).await?.revoke_key(&id)?;
    Ok(status_of(&app, &mut owner).await)
}

/// Stop sharing: disable the persisted setting and close the listener.
pub async fn proxy_enrolled(
    app: &tauri::AppHandle,
    request: crate::inference_hosting::ProxyRequest,
) -> Result<crate::inference_hosting::ProxyResponse, String> {
    let state = app.state::<State>();
    let mut owner = state.inner.lock().await;
    let gateway = gateway(app, &mut owner).await?;
    drop(owner);
    let response = crate::inference_hosting::proxy(app, gateway, request).await?;
    Ok(crate::inference_hosting::ProxyResponse {
        status: response.status,
        headers: response.headers.clone(),
        body: response.body,
    })
}

pub async fn stop_sharing(app: tauri::AppHandle) -> Result<Status, String> {
    let state = app.state::<State>();
    let mut owner = state.inner.lock().await;
    let gateway = gateway(&app, &mut owner).await?;
    let mut settings = gateway.snapshot().settings;
    settings.enabled = false;
    gateway.configure(settings)?;
    reconcile(&mut owner, &gateway).await;
    Ok(status_of(&app, &mut owner).await)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_loopback_ollama_endpoints_are_shareable() {
        for (host, ok) in [
            ("http://127.0.0.1:11434", true),
            ("http://localhost:11434", true),
            ("http://[::1]:11434", true),
            ("https://127.0.0.1:11434", false),
            ("http://192.168.1.10:11434", false),
            ("https://ollama.com", false),
        ] {
            assert_eq!(shareable_endpoint(host).is_ok(), ok, "{host}");
        }
    }
}
