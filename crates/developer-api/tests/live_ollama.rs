//! Explicit local-runtime qualification. Never downloads models or starts a daemon.
use assistant_developer_api::{Gateway, IssueKey, RuntimeTargets};
use futures_util::StreamExt;
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

#[tokio::test]
#[ignore = "requires an already-serving local Ollama and DEVELOPER_API_TEST_MODEL"]
async fn live_openai_anthropic_streaming_and_tool_call_contracts() {
    let model = std::env::var("DEVELOPER_API_TEST_MODEL")
        .expect("Select an installed test model explicitly");
    let upstream = std::env::var("DEVELOPER_API_TEST_OLLAMA")
        .unwrap_or_else(|_| "http://127.0.0.1:11434".into());
    let directory = tempfile::tempdir().unwrap();
    let gateway = Gateway::open(
        directory.path(),
        RuntimeTargets {
            ollama: upstream.parse().unwrap(),
            llamacpp: None,
            ollama_models: vec![model.clone()],
            llamacpp_models: vec![],
            inference_responses: false,
            agents: BTreeMap::new(),
        },
    )
    .unwrap();
    let mut settings = gateway.snapshot().settings;
    settings.enabled = true;
    settings.models = vec![model.clone()];
    gateway.configure(settings).unwrap();
    let issued = gateway
        .issue_key(IssueKey {
            name: "disposable live probe".into(),
            models: vec![model.clone()],
            agents: vec![],
            requests_per_minute: 20,
            max_concurrent: 1,
            expires_at: SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_secs()
                + 3600,
            allow_approvals: false,
        })
        .unwrap();
    let api = gateway.start().await.unwrap();
    let http = reqwest::Client::builder()
        .timeout(Duration::from_secs(120))
        .build()
        .unwrap();
    let url = format!("{}/inference/v1/chat/completions", api.url);
    let request = json!({"model":model,"messages":[{"role":"user","content":"Reply with READY only."}],"max_tokens":128,"temperature":0,"reasoning_effort":"none"});
    let response = http
        .post(&url)
        .bearer_auth(&issued.secret)
        .json(&request)
        .send()
        .await
        .unwrap();
    assert!(response.status().is_success());
    let value: Value = response.json().await.unwrap();
    assert!(
        value["choices"][0]["message"]["content"]
            .as_str()
            .is_some_and(|s| s.contains("READY")),
        "{value}"
    );
    let mut streamed = request.clone();
    streamed["stream"] = json!(true);
    let response = http
        .post(&url)
        .bearer_auth(&issued.secret)
        .json(&streamed)
        .send()
        .await
        .unwrap();
    assert!(response.status().is_success());
    assert!(response
        .headers()
        .get("content-type")
        .unwrap()
        .to_str()
        .unwrap()
        .starts_with("text/event-stream"));
    let mut chunks = response.bytes_stream();
    let first = chunks.next().await.unwrap().unwrap();
    assert!(!first.is_empty());
    let mut all = first.to_vec();
    while let Some(chunk) = chunks.next().await {
        all.extend_from_slice(&chunk.unwrap());
    }
    assert!(String::from_utf8_lossy(&all).contains("[DONE]"));
    let anthropic = json!({"model":model,"max_tokens":128,"temperature":0,"thinking":{"type":"disabled"},"messages":[{"role":"user","content":"Reply with READY only."}]});
    let response = http
        .post(format!("{}/inference/v1/messages", api.url))
        .header("x-api-key", &issued.secret)
        .header("anthropic-version", "2023-06-01")
        .json(&anthropic)
        .send()
        .await
        .unwrap();
    assert!(
        response.status().is_success(),
        "Anthropic status {}",
        response.status()
    );
    let value: Value = response.json().await.unwrap();
    assert_eq!(value["type"], "message");
    assert!(
        value["content"]
            .as_array()
            .unwrap()
            .iter()
            .any(|b| b["text"].as_str().is_some_and(|s| s.contains("READY"))),
        "{value}"
    );
    let tool = json!({"model":model,"messages":[{"role":"user","content":"Call readiness_ping with nonce avatar-ready. Do not answer in text."}],"max_tokens":256,"temperature":0,"reasoning_effort":"none","tools":[{"type":"function","function":{"name":"readiness_ping","description":"Signal readiness","parameters":{"type":"object","properties":{"nonce":{"type":"string"}},"required":["nonce"]}}}]});
    let value: Value = http
        .post(&url)
        .bearer_auth(&issued.secret)
        .json(&tool)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let call = &value["choices"][0]["message"]["tool_calls"][0]["function"];
    assert_eq!(call["name"], "readiness_ping");
    let args: Value = serde_json::from_str(call["arguments"].as_str().unwrap()).unwrap();
    assert_eq!(args["nonce"], "avatar-ready");
    api.stop().await;
}
