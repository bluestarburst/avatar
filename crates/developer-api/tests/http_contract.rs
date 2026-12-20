//! Tests at the public HTTP boundary; the fixture represents only the provider,
//! while the actual gateway owns authentication, admission, streaming and disk.
use assistant_developer_api::{Gateway, IssueKey, Running, RuntimeTargets};
use axum::{
    body::{Body, Bytes},
    extract::State,
    http::{Request, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use futures_util::StreamExt;
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    sync::{Arc, Mutex},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::{net::TcpListener, sync::Notify, task::JoinHandle};

struct Server {
    url: String,
    task: JoinHandle<()>,
}
impl Drop for Server {
    fn drop(&mut self) {
        self.task.abort();
    }
}
async fn serve(router: Router) -> Server {
    let socket = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", socket.local_addr().unwrap());
    Server {
        url,
        task: tokio::spawn(async move {
            axum::serve(socket, router).await.unwrap();
        }),
    }
}
#[derive(Clone, Default)]
struct Provider {
    calls: Arc<Mutex<Vec<(String, Value, bool)>>>,
    release: Arc<Notify>,
}
async fn completion(State(state): State<Provider>, request: Request<Body>) -> Response {
    let path = request.uri().path().to_owned();
    let leaked = request.headers().contains_key("authorization")
        || request.headers().contains_key("x-api-key");
    let bytes = axum::body::to_bytes(request.into_body(), 1024 * 1024)
        .await
        .unwrap();
    let v: Value = serde_json::from_slice(&bytes).unwrap();
    state.calls.lock().unwrap().push((path, v.clone(), leaked));
    if v.get("messages")
        .and_then(Value::as_array)
        .is_some_and(|m| m[0]["content"] == "provider-error")
    {
        return (
            StatusCode::TOO_MANY_REQUESTS,
            Json(json!({"error":{"code":"provider_busy","details":[1,2]}})),
        )
            .into_response();
    }
    if v["stream"] == true {
        let stream = async_stream::stream! {
            yield Ok::<_,std::io::Error>(Bytes::from_static(b"data: {\"choices\":[{\"delta\":{\"content\":\"first\"}}]}\n\n"));
            state.release.notified().await;
            yield Ok::<_,std::io::Error>(Bytes::from_static(b"data: [DONE]\n\n"));
        };
        return Response::builder()
            .header("content-type", "text/event-stream")
            .body(Body::from_stream(stream))
            .unwrap();
    }
    Json(json!({"choices":[{"message":{"content":"provider reply","tool_calls":[{"function":{"name":"client_function","arguments":"{}"}}]}}],"provider_field":{"preserved":true}})).into_response()
}
async fn provider() -> (Server, Provider) {
    let p = Provider::default();
    let router=Router::new().route("/v1/models",get(||async{Json(json!({"object":"list","data":[{"id":"shared-model","owned_by":"local"},{"id":"private-model","owned_by":"local"}]}))}))
        .route("/v1/chat/completions",post(completion)).route("/v1/messages",post(completion)).with_state(p.clone());
    (serve(router).await, p)
}
fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs()
}
fn grant(rpm: u32) -> IssueKey {
    IssueKey {
        name: "test client".into(),
        models: vec!["shared-model".into()],
        agents: vec![],
        requests_per_minute: rpm,
        max_concurrent: 1,
        expires_at: now() + 3600,
        allow_approvals: false,
    }
}
async fn gateway(dir: &std::path::Path, upstream: &str) -> (Arc<Gateway>, Running, String) {
    let g = Gateway::open(
        dir,
        RuntimeTargets {
            ollama: upstream.parse().unwrap(),
            llamacpp: None,
            ollama_models: vec!["shared-model".into()],
            llamacpp_models: vec![],
            inference_responses: false,
            agents: BTreeMap::new(),
        },
    )
    .unwrap();
    let mut settings = g.snapshot().settings;
    settings.enabled = true;
    settings.models = vec!["shared-model".into()];
    settings.max_concurrent = 1;
    g.configure(settings).unwrap();
    let key = g.issue_key(grant(100)).unwrap();
    let server = g.start().await.unwrap();
    (g, server, key.secret)
}
fn payload(content: &str) -> Value {
    json!({"model":"shared-model","messages":[{"role":"user","content":content}]})
}

#[tokio::test]
async fn rejects_unauthorized_targets_before_any_provider_effect() {
    let (p, state) = provider().await;
    let dir = tempfile::tempdir().unwrap();
    let (_g, api, key) = gateway(dir.path(), &p.url).await;
    let client = reqwest::Client::new();
    let url = format!("{}/inference/v1/chat/completions", api.url);
    assert_eq!(
        client
            .post(&url)
            .json(&payload("hello"))
            .send()
            .await
            .unwrap()
            .status(),
        401
    );
    assert_eq!(
        client
            .post(&url)
            .bearer_auth("incorrect")
            .json(&payload("hello"))
            .send()
            .await
            .unwrap()
            .status(),
        401
    );
    let mut value = payload("hello");
    value["model"] = json!("private-model");
    assert_eq!(
        client
            .post(&url)
            .bearer_auth(&key)
            .json(&value)
            .send()
            .await
            .unwrap()
            .status(),
        403
    );
    let mut value = payload("hello");
    value["base_url"] = json!("http://127.0.0.1:1");
    assert_eq!(
        client
            .post(&url)
            .bearer_auth(&key)
            .json(&value)
            .send()
            .await
            .unwrap()
            .status(),
        400
    );
    for route in [
        "/inference/api/pull",
        "/agents/default/v1/runs",
        "/inference/v1/responses",
        "/inference/v1/chat/completions?target=private",
    ] {
        let response = client
            .post(format!("{}{route}", api.url))
            .bearer_auth(&key)
            .json(&payload("hello"))
            .send()
            .await
            .unwrap();
        assert!(
            !response.status().is_success(),
            "unexpectedly exposed {route}"
        );
    }
    assert!(state.calls.lock().unwrap().is_empty());
    api.stop().await;
}

#[tokio::test]
async fn preserves_protocol_payloads_tool_calls_and_provider_errors_without_host_execution() {
    let (p, state) = provider().await;
    let dir = tempfile::tempdir().unwrap();
    let (_g, api, key) = gateway(dir.path(), &p.url).await;
    let client = reqwest::Client::new();
    let mut sent = payload("hello");
    sent["tools"] = json!([{"type":"function","function":{"name":"client_function","parameters":{"type":"object"}}}]);
    let value: Value = client
        .post(format!("{}/inference/v1/chat/completions", api.url))
        .bearer_auth(&key)
        .json(&sent)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        value["choices"][0]["message"]["tool_calls"][0]["function"]["name"],
        "client_function"
    );
    assert_eq!(value["provider_field"]["preserved"], true);
    let anthropic = json!({"model":"shared-model","max_tokens":40,"system":"caller-owned instruction","messages":[{"role":"user","content":"hello"}]});
    assert!(client
        .post(format!("{}/inference/v1/messages", api.url))
        .header("x-api-key", &key)
        .header("anthropic-version", "2023-06-01")
        .json(&anthropic)
        .send()
        .await
        .unwrap()
        .status()
        .is_success());
    {
        let calls = state.calls.lock().unwrap();
        assert_eq!(calls.len(), 2);
        assert_eq!(calls[0].1, sent);
        assert_eq!(calls[1].1, anthropic);
        assert!(calls.iter().all(|c| !c.2));
    }
    let response = client
        .post(format!("{}/inference/v1/chat/completions", api.url))
        .bearer_auth(&key)
        .json(&payload("provider-error"))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 429);
    assert_eq!(
        response.json::<Value>().await.unwrap(),
        json!({"error":{"code":"provider_busy","details":[1,2]}})
    );
    let models: Value = client
        .get(format!("{}/inference/v1/models", api.url))
        .bearer_auth(&key)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        models["data"],
        json!([{"id":"shared-model","owned_by":"local"}])
    );
    api.stop().await;
}

#[tokio::test]
async fn streams_before_completion_bounds_concurrency_and_revokes_active_access() {
    let (p, state) = provider().await;
    let dir = tempfile::tempdir().unwrap();
    let (g, api, key) = gateway(dir.path(), &p.url).await;
    let client = reqwest::Client::new();
    let mut value = payload("stream");
    value["stream"] = json!(true);
    let response = client
        .post(format!("{}/inference/v1/chat/completions", api.url))
        .bearer_auth(&key)
        .json(&value)
        .send()
        .await
        .unwrap();
    let mut stream = response.bytes_stream();
    let first = tokio::time::timeout(Duration::from_secs(3), stream.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(
        first,
        b"data: {\"choices\":[{\"delta\":{\"content\":\"first\"}}]}\n\n"[..]
    );
    assert_eq!(g.snapshot().active_requests, 1);
    assert_eq!(
        client
            .get(format!("{}/inference/v1/models", api.url))
            .bearer_auth(&key)
            .send()
            .await
            .unwrap()
            .status(),
        429
    );
    g.revoke_key(&g.snapshot().keys[0].id).unwrap();
    let ended = tokio::time::timeout(Duration::from_secs(3), stream.next())
        .await
        .unwrap();
    assert!(ended.is_none() || ended.unwrap().is_err());
    assert_eq!(
        client
            .get(format!("{}/inference/v1/models", api.url))
            .bearer_auth(&key)
            .send()
            .await
            .unwrap()
            .status(),
        401
    );
    assert_eq!(state.calls.lock().unwrap().len(), 1);
    api.stop().await;
}

#[tokio::test]
async fn returns_untouched_stream_bytes_and_releases_the_request_on_client_disconnect() {
    let dropped = Arc::new(Notify::new());
    let flag = dropped.clone();
    struct DropFlag(Arc<Notify>);
    impl Drop for DropFlag {
        fn drop(&mut self) {
            self.0.notify_one();
        }
    }
    let p=serve(Router::new().route("/v1/chat/completions",post(move||{let flag=flag.clone();async move {
        let body=async_stream::stream! {let _guard=DropFlag(flag);yield Ok::<_,std::io::Error>(Bytes::from_static(b"data: one\n\n"));std::future::pending::<()>().await;};
        Response::builder().header("content-type","text/event-stream").body(Body::from_stream(body)).unwrap()
    }}))).await;
    let dir = tempfile::tempdir().unwrap();
    let (g, api, key) = gateway(dir.path(), &p.url).await;
    let response = reqwest::Client::new()
        .post(format!("{}/inference/v1/chat/completions", api.url))
        .bearer_auth(&key)
        .json(&payload("hello"))
        .send()
        .await
        .unwrap();
    let mut stream = response.bytes_stream();
    assert_eq!(stream.next().await.unwrap().unwrap(), b"data: one\n\n"[..]);
    drop(stream);
    tokio::time::timeout(Duration::from_secs(3), dropped.notified())
        .await
        .expect("upstream stream must be dropped after client disconnect");
    assert_eq!(g.snapshot().active_requests, 0);
    api.stop().await;
}

#[tokio::test]
async fn keeps_only_key_verifiers_on_disk_and_preserves_revocation_across_reopen() {
    let (p, _) = provider().await;
    let dir = tempfile::tempdir().unwrap();
    let (g, api, key) = gateway(dir.path(), &p.url).await;
    let persisted = std::fs::read_to_string(dir.path().join("developer-api.json")).unwrap();
    assert!(!persisted.contains(&key));
    let view = serde_json::to_string(&g.snapshot()).unwrap();
    assert!(!view.contains(&key));
    assert!(!view.contains("verifier"));
    g.revoke_key(&g.snapshot().keys[0].id).unwrap();
    api.stop().await;
    drop(g);
    let reopened = Gateway::open(
        dir.path(),
        RuntimeTargets {
            ollama: p.url.parse().unwrap(),
            llamacpp: None,
            ollama_models: vec!["shared-model".into()],
            llamacpp_models: vec![],
            inference_responses: false,
            agents: BTreeMap::new(),
        },
    )
    .unwrap();
    let api = reopened.start().await.unwrap();
    assert_eq!(
        reqwest::Client::new()
            .get(format!("{}/inference/v1/models", api.url))
            .bearer_auth(&key)
            .send()
            .await
            .unwrap()
            .status(),
        401
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            std::fs::metadata(dir.path().join("developer-api.json"))
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o600
        );
    }
    api.stop().await;
}

#[tokio::test]
async fn enforces_origin_size_rate_limits_and_disabled_state() {
    let (p, state) = provider().await;
    let dir = tempfile::tempdir().unwrap();
    let (g, api, key) = gateway(dir.path(), &p.url).await;
    let client = reqwest::Client::new();
    let url = format!("{}/inference/v1/chat/completions", api.url);
    assert_eq!(
        client
            .post(&url)
            .bearer_auth(&key)
            .header("origin", "https://untrusted.example")
            .json(&payload("hello"))
            .send()
            .await
            .unwrap()
            .status(),
        403
    );
    let mut settings = g.snapshot().settings;
    settings.allowed_origins = vec!["https://client.example".into()];
    settings.max_body_bytes = 1024;
    g.configure(settings).unwrap();
    let response = client
        .post(&url)
        .bearer_auth(&key)
        .header("origin", "https://client.example")
        .json(&payload("hello"))
        .send()
        .await
        .unwrap();
    assert_eq!(
        response
            .headers()
            .get("access-control-allow-origin")
            .unwrap(),
        "https://client.example"
    );
    let _ = response.bytes().await.unwrap();
    assert_eq!(
        client
            .post(&url)
            .bearer_auth(&key)
            .body("x".repeat(2048))
            .send()
            .await
            .unwrap()
            .status(),
        413
    );
    let limited = g.issue_key(grant(1)).unwrap();
    let response = client
        .get(format!("{}/inference/v1/models", api.url))
        .bearer_auth(&limited.secret)
        .send()
        .await
        .unwrap();
    let _ = response.bytes().await.unwrap();
    assert_eq!(
        client
            .get(format!("{}/inference/v1/models", api.url))
            .bearer_auth(&limited.secret)
            .send()
            .await
            .unwrap()
            .status(),
        429
    );
    let mut settings = g.snapshot().settings;
    settings.enabled = false;
    g.configure(settings).unwrap();
    assert_eq!(
        client
            .post(&url)
            .bearer_auth(&key)
            .json(&payload("hello"))
            .send()
            .await
            .unwrap()
            .status(),
        503
    );
    assert_eq!(state.calls.lock().unwrap().len(), 1);
    api.stop().await;
}

#[tokio::test]
async fn scopes_native_run_controls_continuations_and_admission_ids_to_each_external_key() {
    type AgentCall = (String, Value, String, String, String);
    #[derive(Clone, Default)]
    struct Agent {
        calls: Arc<Mutex<Vec<AgentCall>>>,
    }
    async fn native(State(state): State<Agent>, request: Request<Body>) -> Response {
        let path = request.uri().path().to_owned();
        let headers = request.headers().clone();
        let body = axum::body::to_bytes(request.into_body(), 65536)
            .await
            .unwrap();
        let body = if body.is_empty() {
            json!({})
        } else {
            serde_json::from_slice(&body).unwrap()
        };
        state.calls.lock().unwrap().push((
            path.clone(),
            body,
            headers
                .get("authorization")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
                .into(),
            headers
                .get("x-hermes-session-key")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
                .into(),
            headers
                .get("idempotency-key")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
                .into(),
        ));
        if path.ends_with("/v1/runs") {
            (StatusCode::ACCEPTED,Json(json!({"run_id":"run-fixture","session_id":"session-fixture","status":"queued"}))).into_response()
        } else {
            Json(json!({"run_id":"run-fixture","status":"waiting_for_approval","pending_controls":[{"prompt_id":"prompt-fixture","execution_generation":3}]})).into_response()
        }
    }
    let state = Agent::default();
    let server = serve(Router::new().fallback(native).with_state(state.clone())).await;
    let dir = tempfile::tempdir().unwrap();
    let mut agents = BTreeMap::new();
    agents.insert(
        "research".into(),
        assistant_developer_api::AgentTarget {
            base_url: format!("{}/p/research/", server.url).parse().unwrap(),
            bearer: "native-secret-kept-on-host".into(),
            responses: true,
        },
    );
    let g = Gateway::open(
        dir.path(),
        RuntimeTargets {
            ollama: server.url.parse().unwrap(),
            llamacpp: None,
            ollama_models: vec!["shared-model".into()],
            llamacpp_models: vec![],
            inference_responses: false,
            agents,
        },
    )
    .unwrap();
    let mut settings = g.snapshot().settings;
    settings.enabled = true;
    settings.agents = vec!["research".into()];
    g.configure(settings).unwrap();
    let mut args = grant(100);
    args.models.clear();
    args.agents = vec!["research".into()];
    let first = g.issue_key(args.clone()).unwrap();
    let second = g.issue_key(args).unwrap();
    let api = g.start().await.unwrap();
    let client = reqwest::Client::new();
    let base = format!("{}/agents/research/v1/runs", api.url);
    let response = client
        .post(&base)
        .bearer_auth(&first.secret)
        .header("idempotency-key", "same-client-value")
        .header("x-hermes-session-key", "conversation")
        .json(&json!({"input":"test","model":"research"}))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 202);
    assert_eq!(
        response.json::<Value>().await.unwrap()["run_id"],
        "run-fixture"
    );
    let saved: Value = client
        .get(format!("{base}/run-fixture"))
        .bearer_auth(&first.secret)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(saved["status"], "waiting_for_approval");
    let before = state.calls.lock().unwrap().len();
    assert_eq!(
        client
            .get(format!("{base}/run-fixture"))
            .bearer_auth(&second.secret)
            .send()
            .await
            .unwrap()
            .status(),
        404
    );
    assert_eq!(
        client
            .post(&base)
            .bearer_auth(&second.secret)
            .json(&json!({"input":"steal","session_id":"session-fixture"}))
            .send()
            .await
            .unwrap()
            .status(),
        404
    );
    assert_eq!(
        client
            .post(format!("{base}/run-fixture/approval"))
            .bearer_auth(&first.secret)
            .json(&json!({"choice":"once"}))
            .send()
            .await
            .unwrap()
            .status(),
        404
    );
    assert_eq!(
        client
            .post(&base)
            .bearer_auth(&first.secret)
            .json(&json!({"input":"override","provider":"external"}))
            .send()
            .await
            .unwrap()
            .status(),
        400
    );
    assert_eq!(state.calls.lock().unwrap().len(), before);
    let response = client
        .post(format!("{base}/run-fixture/stop"))
        .bearer_auth(&first.secret)
        .json(&json!({}))
        .send()
        .await
        .unwrap();
    assert!(response.status().is_success());
    let _ = response.bytes().await.unwrap();
    {
        let calls = state.calls.lock().unwrap();
        assert_eq!(calls[0].0, "/p/research/v1/runs");
        assert_eq!(calls[0].2, "Bearer native-secret-kept-on-host");
        assert!(calls[0].1.get("model").is_none());
        assert_ne!(calls[0].3, "conversation");
        assert_ne!(calls[0].4, "same-client-value");
    }
    api.stop().await;
    drop(g);
    let mut agents = BTreeMap::new();
    agents.insert(
        "research".into(),
        assistant_developer_api::AgentTarget {
            base_url: format!("{}/p/research/", server.url).parse().unwrap(),
            bearer: "native-secret-kept-on-host".into(),
            responses: true,
        },
    );
    let reopened = Gateway::open(
        dir.path(),
        RuntimeTargets {
            ollama: server.url.parse().unwrap(),
            llamacpp: None,
            ollama_models: vec!["shared-model".into()],
            llamacpp_models: vec![],
            inference_responses: false,
            agents,
        },
    )
    .unwrap();
    let api = reopened.start().await.unwrap();
    assert!(client
        .get(format!("{}/agents/research/v1/runs/run-fixture", api.url))
        .bearer_auth(&first.secret)
        .send()
        .await
        .unwrap()
        .status()
        .is_success());
    api.stop().await;
}

#[tokio::test]
async fn enrolled_inference_uses_only_the_granted_live_engine() {
    let (ollama, other) = provider().await;
    let (llama, live) = provider().await;
    let dir = tempfile::tempdir().unwrap();
    let (g, api, _) = gateway(dir.path(), &ollama.url).await;
    let port = llama.url.rsplit(':').next().unwrap().parse().unwrap();
    let target = Some(("shared-model".to_string(), port, 65536));
    let list = g.proxy_enrolled_inference("GET".into(), "/inference/v1/models".into(), None, target.clone()).await.unwrap();
    assert_eq!(serde_json::from_str::<Value>(&list.body).unwrap()["data"],
        json!([{"id":"shared-model","object":"model","context_length":65536}]));
    let path = "/inference/v1/chat/completions";
    for body in [json!({"model":"private-model"}), json!({"model":"shared-model","base_url":"https://invalid"})] {
        assert!(g.proxy_enrolled_inference("POST".into(), path.into(), Some(body.to_string()), target.clone()).await.is_err());
    }
    let response = g.proxy_enrolled_inference("POST".into(), path.into(), Some(payload("hi").to_string()), target).await.unwrap();
    assert_eq!(response.status, 200);
    assert_eq!(live.calls.lock().unwrap().len(), 1);
    assert!(other.calls.lock().unwrap().is_empty());
    api.stop().await;
}
