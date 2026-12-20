//! Native Hermes API projection. API credentials grant one profile alias, and
//! returned native resources are bound durably before being revealed to clients.
use crate::{
    gateway::{cors, error, stream_response, Lease},
    store, ClientKey, Gateway, Settings,
};
use axum::{
    body::{to_bytes, Body},
    http::{HeaderValue, Method, Request, StatusCode},
    response::{IntoResponse, Response},
};
use futures_util::StreamExt;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::sync::watch;

fn namespace(key: &str, alias: &str, value: &str) -> String {
    format!(
        "external-{:x}",
        Sha256::digest(format!("{}:{}:{}:{alias}:{value}", key.len(), key, alias.len()).as_bytes())
    )
}
fn remember_value(owner: &Gateway, key: &str, alias: &str, value: &Value) -> crate::Result<()> {
    let mut ids = vec![];
    for (field, kind) in [
        ("run_id", "run"),
        ("session_id", "session"),
        ("response_id", "response"),
    ] {
        if let Some(id) = value.get(field).and_then(Value::as_str) {
            ids.push((kind, id));
        }
    }
    if let Some(id) = value.get("id").and_then(Value::as_str) {
        if id.starts_with("resp_")
            || value.get("object").and_then(Value::as_str) == Some("response")
        {
            ids.push(("response", id));
        }
    }
    let mut s = owner.inner.lock().unwrap();
    for (kind, id) in ids {
        s.store.remember(key, alias, kind, id)?;
    }
    drop(s);
    if let Some(response) = value.get("response") {
        remember_value(owner, key, alias, response)?;
    }
    Ok(())
}
pub(crate) struct Observer {
    owner: Arc<Gateway>,
    key: String,
    alias: String,
    pending: Vec<u8>,
}
impl Observer {
    pub fn remember_session(&self, id: &str) -> crate::Result<()> {
        self.owner
            .inner
            .lock()
            .unwrap()
            .store
            .remember(&self.key, &self.alias, "session", id)
    }
    pub fn observe(&mut self, bytes: &[u8]) -> crate::Result<()> {
        for byte in bytes {
            if self.pending.len() >= 256 * 1024 {
                return Err("Hermes SSE event exceeded its limit.".into());
            }
            self.pending.push(*byte);
            if *byte == b'\n' {
                let line = std::mem::take(&mut self.pending);
                if let Some(data) = line.strip_prefix(b"data:") {
                    if let Ok(value) = serde_json::from_slice::<Value>(data) {
                        remember_value(&self.owner, &self.key, &self.alias, &value)?;
                    }
                }
            }
        }
        Ok(())
    }
}
#[allow(clippy::too_many_arguments)]
pub(crate) async fn handle(
    owner: Arc<Gateway>,
    request: Request<Body>,
    key: ClientKey,
    settings: Settings,
    mut lease: Lease,
    mut changed: watch::Receiver<u64>,
    deadline: Instant,
    origin: Option<HeaderValue>,
) -> Response {
    let path = request.uri().path();
    let segments: Vec<_> = path.trim_start_matches('/').split('/').collect();
    let Some(alias) = segments.get(1).copied().filter(|a| store::identifier(a)) else {
        return cors(
            error(
                StatusCode::NOT_FOUND,
                "unknown_agent",
                "Unknown agent endpoint.",
            ),
            origin,
        );
    };
    let Some(target) = owner
        .targets
        .agents
        .get(alias)
        .filter(|_| {
            key.agents.iter().any(|a| a == alias) && settings.agents.iter().any(|a| a == alias)
        })
        .cloned()
    else {
        return cors(
            error(
                StatusCode::FORBIDDEN,
                "agent_denied",
                "This key does not grant that agent.",
            ),
            origin,
        );
    };
    lease.scope(true, alias);
    let rest = &segments[2..];
    let method = request.method();
    let create = method == Method::POST
        && matches!(
            rest,
            ["v1", "chat", "completions"] | ["v1", "responses"] | ["v1", "runs"]
        );
    let inspect =
        method == Method::GET && matches!(rest, ["v1", "models"] | ["v1", "capabilities"]);
    let resource = match rest {
        ["v1", "runs", id] if method == Method::GET => Some(("run", *id)),
        ["v1", "runs", id, "events"] if method == Method::GET => Some(("run", *id)),
        ["v1", "runs", id, "stop"] if method == Method::POST => Some(("run", *id)),
        ["v1", "runs", id, "approval"] if method == Method::POST && key.allow_approvals => {
            Some(("run", *id))
        }
        ["v1", "responses", id] if method == Method::GET => Some(("response", *id)),
        _ => None,
    };
    if !create && !inspect && resource.is_none() {
        return cors(
            error(
                StatusCode::NOT_FOUND,
                "unknown_endpoint",
                "This agent endpoint is not enabled for this key.",
            ),
            origin,
        );
    }
    if rest.get(1) == Some(&"responses") && !target.responses {
        return cors(
            error(
                StatusCode::NOT_IMPLEMENTED,
                "unsupported_endpoint",
                "This Hermes runtime has not qualified Responses.",
            ),
            origin,
        );
    }
    if let Some((kind, id)) = resource {
        if !owner
            .inner
            .lock()
            .unwrap()
            .store
            .owns(&key.id, alias, kind, id)
        {
            return cors(
                error(
                    StatusCode::NOT_FOUND,
                    "unknown_resource",
                    "Resource not found for this API key.",
                ),
                origin,
            );
        }
    }
    // The initial protocol deliberately rejects ad-hoc query selectors. Native
    // events resume with Last-Event-ID, which cannot change the resource target.
    if request.uri().query().is_some() {
        return cors(
            error(
                StatusCode::BAD_REQUEST,
                "invalid_path",
                "Use Last-Event-ID for event continuation.",
            ),
            origin,
        );
    }
    let alias = alias.to_owned();
    let relative = rest.join("/");
    let (parts, body) = request.into_parts();
    let mut url = target.base_url.clone();
    let base = url.path().trim_end_matches('/');
    url.set_path(&format!("{base}/{relative}"));
    let mut upstream = owner
        .http
        .request(parts.method.clone(), url)
        .bearer_auth(&target.bearer);
    if parts.method == Method::POST {
        let bytes = match tokio::time::timeout(
            Duration::from_secs(15),
            to_bytes(body, settings.max_body_bytes),
        )
        .await
        {
            Ok(Ok(v)) => v,
            _ => {
                return cors(
                    error(
                        StatusCode::PAYLOAD_TOO_LARGE,
                        "request_limit",
                        "Request exceeded its size or read-time limit.",
                    ),
                    origin,
                )
            }
        };
        let mut value: Value = if bytes.is_empty() {
            json!({})
        } else {
            match serde_json::from_slice(&bytes) {
                Ok(Value::Object(v)) => Value::Object(v),
                _ => {
                    return cors(
                        error(
                            StatusCode::BAD_REQUEST,
                            "invalid_json",
                            "Send a JSON object.",
                        ),
                        origin,
                    )
                }
            }
        };
        if [
            "provider",
            "api_key",
            "base_url",
            "api_base",
            "headers",
            "tools",
            "tool_choice",
            "model_options",
        ]
        .iter()
        .any(|f| value.get(f).is_some())
        {
            return cors(
                error(
                    StatusCode::BAD_REQUEST,
                    "profile_override_denied",
                    "The shared Hermes profile owns its model and tool configuration.",
                ),
                origin,
            );
        }
        if create {
            // Generic SDK model identifiers must not override profile assignment.
            if let Some(model) = value.get("model").and_then(Value::as_str) {
                if model != alias && model != "hermes-agent" {
                    return cors(
                        error(
                            StatusCode::BAD_REQUEST,
                            "invalid_agent_model",
                            "Use the agent alias or hermes-agent as the model.",
                        ),
                        origin,
                    );
                }
            }
            value.as_object_mut().unwrap().remove("model");
            for (field, kind) in [
                ("session_id", "session"),
                ("previous_response_id", "response"),
            ] {
                if let Some(id) = value.get(field) {
                    if !id.as_str().is_some_and(|id| {
                        owner
                            .inner
                            .lock()
                            .unwrap()
                            .store
                            .owns(&key.id, &alias, kind, id)
                    }) {
                        return cors(
                            error(
                                StatusCode::NOT_FOUND,
                                "unknown_resource",
                                "Continuation does not belong to this API key.",
                            ),
                            origin,
                        );
                    }
                }
            }
            if let Some(session) = parts.headers.get("x-hermes-session-id") {
                if !session.to_str().is_ok_and(|id| {
                    owner
                        .inner
                        .lock()
                        .unwrap()
                        .store
                        .owns(&key.id, &alias, "session", id)
                }) {
                    return cors(
                        error(
                            StatusCode::NOT_FOUND,
                            "unknown_resource",
                            "Session does not belong to this API key.",
                        ),
                        origin,
                    );
                }
                upstream = upstream.header("x-hermes-session-id", session);
            }
            let conversation = parts
                .headers
                .get("x-hermes-session-key")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("default");
            if conversation.len() > 256 {
                return cors(
                    error(
                        StatusCode::BAD_REQUEST,
                        "invalid_session_key",
                        "Session key exceeded its limit.",
                    ),
                    origin,
                );
            }
            upstream = upstream.header(
                "x-hermes-session-key",
                namespace(&key.id, &alias, conversation),
            );
        }
        upstream = upstream.json(&value);
    }
    if let Some(value) = parts.headers.get("idempotency-key") {
        let Ok(value) = value.to_str() else {
            return cors(
                error(
                    StatusCode::BAD_REQUEST,
                    "invalid_idempotency_key",
                    "Invalid idempotency key.",
                ),
                origin,
            );
        };
        if value.is_empty() || value.len() > 256 {
            return cors(
                error(
                    StatusCode::BAD_REQUEST,
                    "invalid_idempotency_key",
                    "Idempotency key exceeded its limit.",
                ),
                origin,
            );
        }
        upstream = upstream.header("idempotency-key", namespace(&key.id, &alias, value));
    }
    if let Some(cursor) = parts.headers.get("last-event-id") {
        if cursor.as_bytes().len() > 128 {
            return cors(
                error(
                    StatusCode::BAD_REQUEST,
                    "invalid_cursor",
                    "Event cursor exceeded its limit.",
                ),
                origin,
            );
        }
        upstream = upstream.header("last-event-id", cursor);
    }
    if changed.has_changed().unwrap_or(true) || !owner.inner.lock().unwrap().store.live(&key.id) {
        return cors(
            error(
                StatusCode::SERVICE_UNAVAILABLE,
                "access_changed",
                "API access changed before forwarding.",
            ),
            origin,
        );
    }
    let response = tokio::select! {
        value=upstream.send()=>match value{Ok(v)=>v,Err(_)=>return cors(error(StatusCode::BAD_GATEWAY,"upstream_unavailable","The shared Hermes runtime is unavailable."),origin)},
        _=changed.changed()=>return cors(error(StatusCode::SERVICE_UNAVAILABLE,"access_changed","API access changed. Read the existing run before submitting again."),origin),
        _=tokio::time::sleep_until(deadline.into())=>return cors(error(StatusCode::GATEWAY_TIMEOUT,"upstream_timeout","Hermes did not respond in time. Do not assume the run stopped."),origin),
    };
    let status = response.status();
    if response
        .headers()
        .get("content-type")
        .is_some_and(|h| h.as_bytes().starts_with(b"text/event-stream"))
    {
        let observer = Observer {
            owner: owner.clone(),
            key: key.id.clone(),
            alias,
            pending: vec![],
        };
        return stream_response(response, lease, changed, deadline, origin, Some(observer));
    }
    let session_header = response.headers().get("x-hermes-session-id").cloned();
    if let Some(session) = session_header.as_ref().and_then(|v| v.to_str().ok()) {
        if owner
            .inner
            .lock()
            .unwrap()
            .store
            .remember(&key.id, &alias, "session", session)
            .is_err()
        {
            return cors(
                error(
                    StatusCode::BAD_GATEWAY,
                    "ownership_unavailable",
                    "Could not record the native session identity.",
                ),
                origin,
            );
        }
    }
    let content_type = response.headers().get("content-type").cloned();
    let mut bytes = Vec::new();
    let mut stream = response.bytes_stream();
    loop {
        let next = tokio::select! {next=stream.next()=>next,_=changed.changed()=>return cors(error(StatusCode::SERVICE_UNAVAILABLE,"access_changed","API access changed; inspect the existing run."),origin),_=tokio::time::sleep_until(deadline.into())=>return cors(error(StatusCode::GATEWAY_TIMEOUT,"upstream_timeout","Hermes response timed out; inspect the existing run."),origin)};
        let Some(chunk) = next else { break };
        let Ok(chunk) = chunk else {
            return cors(
                error(
                    StatusCode::BAD_GATEWAY,
                    "upstream_unavailable",
                    "Hermes response was interrupted; inspect the existing run.",
                ),
                origin,
            );
        };
        if bytes.len() + chunk.len() > 32 * 1024 * 1024 {
            return cors(
                error(
                    StatusCode::BAD_GATEWAY,
                    "upstream_limit",
                    "Hermes response exceeded its limit.",
                ),
                origin,
            );
        }
        bytes.extend_from_slice(&chunk);
    }
    if status.is_success() {
        let Ok(mut value) = serde_json::from_slice::<Value>(&bytes) else {
            return cors(
                error(
                    StatusCode::BAD_GATEWAY,
                    "invalid_upstream",
                    "Invalid Hermes API response.",
                ),
                origin,
            );
        };
        if relative == "v1/capabilities" {
            let allowed = [
                "models",
                "chat_completions",
                "responses",
                "run_status",
                "run_events",
                "run_stop",
                "run_approval",
                "runs",
            ];
            if let Some(endpoints) = value.get_mut("endpoints").and_then(Value::as_object_mut) {
                endpoints.retain(|name, _| {
                    allowed.contains(&name.as_str())
                        && (name != "run_approval" || key.allow_approvals)
                        && (name != "responses" || target.responses)
                });
            }
            if let Some(features) = value.get_mut("features").and_then(Value::as_object_mut) {
                features.retain(|name, _| {
                    [
                        "chat_completions",
                        "chat_completions_streaming",
                        "responses_api",
                        "responses_streaming",
                        "run_submission",
                        "runs_idempotency",
                        "run_events",
                        "run_stop",
                        "run_approval",
                    ]
                    .contains(&name.as_str())
                });
                if !key.allow_approvals {
                    features.remove("run_approval");
                }
                if !target.responses {
                    features.remove("responses_api");
                    features.remove("responses_streaming");
                }
            }
            bytes = serde_json::to_vec(&value).unwrap();
        }
        if remember_value(&owner, &key.id, &alias, &value).is_err() {
            return cors(error(StatusCode::BAD_GATEWAY,"ownership_unavailable","Could not record native resource ownership; inspect admission before retrying."),origin);
        }
    }
    let mut result = (status, bytes).into_response();
    if let Some(h) = content_type {
        result.headers_mut().insert("content-type", h);
    }
    if let Some(h) = session_header {
        result.headers_mut().insert("x-hermes-session-id", h);
    }
    cors(result, origin)
}
