use crate::{
    store::{self, Store},
    ClientKey, IssueKey, IssuedKey, Result, Settings, Snapshot,
};
use axum::{
    body::{to_bytes, Body},
    extract::State,
    http::{HeaderMap, HeaderValue, Method, Request, StatusCode},
    response::{IntoResponse, Response},
    Router,
};
use futures_util::StreamExt;
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashMap, VecDeque},
    net::{IpAddr, Ipv4Addr, SocketAddr},
    path::Path,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::{
    net::TcpListener,
    sync::{oneshot, watch},
    task::JoinHandle,
};
use url::Url;
use uuid::Uuid;

/// Set only by the native host, never from an external request or WebView URL.
#[derive(Clone)]
pub struct AgentTarget {
    pub base_url: Url,
    pub bearer: String,
    pub responses: bool,
}
#[derive(Clone)]
pub struct RuntimeTargets {
    pub ollama: Url,
    pub llamacpp: Option<Url>,
    /// Models reported by each upstream when the gateway was opened.
    pub ollama_models: Vec<String>,
    pub llamacpp_models: Vec<String>,
    pub inference_responses: bool,
    pub agents: BTreeMap<String, AgentTarget>,
}
impl RuntimeTargets {
    fn validate(&self) -> Result<()> {
        fn loopback(u: &Url) -> bool {
            u.scheme() == "http"
                && matches!(u.host_str(), Some("127.0.0.1" | "[::1]"))
                && u.username().is_empty()
                && u.password().is_none()
                && u.query().is_none()
                && u.fragment().is_none()
        }
        if !loopback(&self.ollama) || !matches!(self.ollama.path(), "/" | "") {
            return Err("Inference upstream must be a native-selected loopback origin.".into());
        }
        if let Some(url) = &self.llamacpp {
            if !loopback(url) || !matches!(url.path(), "/" | "") {
                return Err("llama.cpp upstream must be a native-selected loopback origin.".into());
            }
        }
        for (alias, target) in &self.agents {
            if !store::identifier(alias)
                || !loopback(&target.base_url)
                || target.bearer.is_empty()
                || target.bearer.len() > 4096
                || target.bearer.contains(['\r', '\n'])
            {
                return Err("Invalid native Hermes API target.".into());
            }
        }
        Ok(())
    }
}
pub(crate) struct Inner {
    pub(crate) store: Store,
    url: Option<String>,
    active: HashMap<Uuid, String>,
    windows: HashMap<String, VecDeque<Instant>>,
    accepting: bool,
    accepted: u64,
    rejected: u64,
    last_used: BTreeMap<String, u64>,
}
pub struct Gateway {
    pub(crate) inner: Mutex<Inner>,
    pub(crate) targets: RuntimeTargets,
    pub(crate) http: reqwest::Client,
    changed: watch::Sender<u64>,
}
impl Gateway {
    pub fn open(directory: &Path, targets: RuntimeTargets) -> Result<Arc<Self>> {
        targets.validate()?;
        let store = Store::open(directory)?;
        let http = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy()
            .connect_timeout(Duration::from_secs(5))
            .build()
            .map_err(|_| "Cannot prepare Developer API HTTP client.")?;
        let (changed, _) = watch::channel(0);
        Ok(Arc::new(Self {
            inner: Mutex::new(Inner {
                store,
                url: None,
                active: HashMap::new(),
                windows: HashMap::new(),
                accepting: false,
                accepted: 0,
                rejected: 0,
                last_used: BTreeMap::new(),
            }),
            targets,
            http,
            changed,
        }))
    }
    pub fn snapshot(&self) -> Snapshot {
        let s = self.inner.lock().unwrap();
        Snapshot {
            settings: s.store.settings.clone(),
            keys: s.store.keys(),
            listening_url: s.url.clone(),
            active_requests: s.active.len(),
            accepted_requests: s.accepted,
            rejected_requests: s.rejected,
            last_used: s.last_used.clone(),
        }
    }
    pub fn configure(&self, settings: Settings) -> Result<()> {
        if settings
            .agents
            .iter()
            .any(|a| !self.targets.agents.contains_key(a))
        {
            return Err("Choose an available, qualified Hermes API profile.".into());
        }
        self.inner.lock().unwrap().store.configure(settings)?;
        self.changed.send_modify(|g| *g = g.wrapping_add(1));
        Ok(())
    }
    pub fn issue_key(&self, args: IssueKey) -> Result<IssuedKey> {
        self.inner.lock().unwrap().store.issue(args)
    }
    /// Stops raw API streams; Hermes runs already admitted remain owned by Hermes.
    pub fn revoke_key(&self, id: &str) -> Result<()> {
        self.inner.lock().unwrap().store.revoke(id)?;
        self.changed.send_modify(|g| *g = g.wrapping_add(1));
        Ok(())
    }
    pub async fn start(self: &Arc<Self>) -> Result<Running> {
        let port = {
            let s = self.inner.lock().unwrap();
            if !s.store.settings.enabled {
                return Err("Developer API is disabled.".into());
            }
            if s.url.is_some() {
                return Err("Developer API is already listening.".into());
            }
            s.store.settings.port
        };
        let listener = TcpListener::bind(SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), port))
            .await
            .map_err(|_| "Developer API port is unavailable; choose another port.")?;
        let address = listener
            .local_addr()
            .map_err(|_| "Cannot inspect Developer API listener.")?;
        let url = format!("http://{address}");
        {
            let mut s = self.inner.lock().unwrap();
            if s.url.is_some() {
                return Err("Developer API is already listening.".into());
            }
            s.url = Some(url.clone());
            s.accepting = true;
        }
        let app = Router::new().fallback(handle).with_state(self.clone());
        let (stop, stopped) = oneshot::channel();
        let owner = self.clone();
        let task = tokio::spawn(async move {
            let _ = axum::serve(listener, app)
                .with_graceful_shutdown(async {
                    let _ = stopped.await;
                })
                .await;
            owner.inner.lock().unwrap().url = None;
        });
        Ok(Running {
            url,
            stop: Some(stop),
            task: Some(task),
            owner: self.clone(),
        })
    }
    fn admit(
        self: &Arc<Self>,
        headers: &HeaderMap,
    ) -> std::result::Result<(ClientKey, Settings, Lease), Box<Response>> {
        let mut s = self.inner.lock().unwrap();
        let fail = |s: &mut Inner, status, code, message| {
            s.rejected += 1;
            Box::new(error(status, code, message))
        };
        if !s.store.settings.enabled || !s.accepting {
            return Err(fail(
                &mut s,
                StatusCode::SERVICE_UNAVAILABLE,
                "api_disabled",
                "Developer API is disabled.",
            ));
        }
        let bearer = headers
            .get("authorization")
            .and_then(|h| h.to_str().ok())
            .and_then(|s| s.strip_prefix("Bearer "));
        let api = headers.get("x-api-key").and_then(|h| h.to_str().ok());
        if bearer.is_some() && api.is_some() && bearer != api {
            return Err(fail(
                &mut s,
                StatusCode::UNAUTHORIZED,
                "invalid_api_key",
                "Use one valid API key.",
            ));
        }
        let secret = bearer.or(api).unwrap_or("");
        let Some(key) = (if secret.len() <= 256 {
            s.store.authenticate(secret)
        } else {
            None
        }) else {
            return Err(fail(
                &mut s,
                StatusCode::UNAUTHORIZED,
                "invalid_api_key",
                "A valid API key is required.",
            ));
        };
        let settings = s.store.settings.clone();
        if s.active.len() >= settings.max_concurrent
            || s.active.values().filter(|id| **id == key.id).count() >= key.max_concurrent
        {
            return Err(fail(
                &mut s,
                StatusCode::TOO_MANY_REQUESTS,
                "concurrency_limit",
                "API capacity is busy. Retry later.",
            ));
        }
        let window = s.windows.entry(key.id.clone()).or_default();
        let at = Instant::now();
        while window
            .front()
            .is_some_and(|t| at.duration_since(*t) >= Duration::from_secs(60))
        {
            window.pop_front();
        }
        if window.len() >= key.requests_per_minute as usize {
            return Err(fail(
                &mut s,
                StatusCode::TOO_MANY_REQUESTS,
                "rate_limit",
                "API key rate limit reached.",
            ));
        }
        window.push_back(at);
        let id = Uuid::new_v4();
        s.active.insert(id, key.id.clone());
        s.accepted += 1;
        s.last_used.insert(key.id.clone(), store::now());
        let lease = Lease {
            owner: self.clone(),
            id,
            scope: None,
        };
        Ok((key, settings, lease))
    }

    fn pick_inference_origin(&self, model: Option<&str>) -> Url {
        if let Some(model) = model {
            if self.targets.llamacpp_models.iter().any(|id| id == model)
                && !self.targets.ollama_models.iter().any(|id| id == model)
            {
                if let Some(url) = &self.targets.llamacpp {
                    return url.clone();
                }
            }
        }
        self.targets.ollama.clone()
    }

    /// Enrolled peers reuse shared-model grants from Developer API settings.
    pub async fn proxy_enrolled_inference(
        self: &Arc<Self>,
        method: String,
        path: String,
        body: Option<String>,
        managed: Option<(String, u16, u32)>,
    ) -> crate::Result<EnrolledProxyResponse> {
        let settings = self.inner.lock().unwrap().store.settings.clone();
        if !settings.enabled {
            return Err("Developer API is disabled.".into());
        }
        let method = match method.to_ascii_uppercase().as_str() {
            "GET" => Method::GET,
            "POST" => Method::POST,
            _ => return Err("Only GET and POST inference requests are supported.".into()),
        };
        if !path.starts_with("/inference") {
            return Err("Unknown inference path.".into());
        }
        let suffix = path.strip_prefix("/inference").unwrap_or("");
        let model_list = method == Method::GET && suffix == "/v1/models";
        if !(model_list
            || method == Method::POST
                && matches!(
                    suffix,
                    "/v1/chat/completions" | "/v1/messages" | "/v1/responses"
                ))
        {
            return Err("This inference endpoint is not enabled.".into());
        }
        if model_list {
            let data: Vec<_> = settings.models.iter().filter_map(|id| {
                if let Some((_, _, context)) = managed.as_ref().filter(|(model, _, _)| model == id) {
                    Some(json!({"id":id, "object":"model", "context_length":context}))
                } else if self.targets.ollama_models.contains(id) || self.targets.llamacpp_models.contains(id) {
                    Some(json!({"id":id, "object":"model"}))
                } else { None }
            }).collect();
            return Ok(EnrolledProxyResponse {
                status: 200,
                headers: BTreeMap::from([("content-type".into(), "application/json".into())]),
                body: json!({"object":"list", "data":data}).to_string(),
            });
        }
        let bytes = body.unwrap_or_default().into_bytes();
        if bytes.len() > settings.max_body_bytes { return Err("Inference request is too large.".into()); }
        let value: Value = serde_json::from_slice(&bytes).map_err(|_| "Send a JSON object.")?;
        let model = value.get("model").and_then(Value::as_str).ok_or("Choose a shared model.")?;
        if !settings.models.iter().any(|shared| shared == model) {
            return Err("That model is not shared on this host.".into());
        }
        if ["provider", "api_key", "base_url", "api_base", "host", "headers"].iter().any(|k| value.get(k).is_some()) {
            return Err("Runtime overrides are not permitted.".into());
        }
        let origin = match managed {
            Some((id, port, _)) if id == model => Url::parse(&format!("http://127.0.0.1:{port}/")).unwrap(),
            _ => self.pick_inference_origin(Some(model)),
        };
        let upstream = self.http.request(method, origin.join(suffix).unwrap())
            .timeout(Duration::from_secs(settings.max_request_seconds))
            .header("content-type", "application/json").body(bytes);
        let response = upstream
            .send()
            .await
            .map_err(|_| "The selected model runtime is unavailable.".to_string())?;
        let status = response.status().as_u16();
        let mut out_headers = BTreeMap::new();
        if let Some(value) = response.headers().get("content-type") {
            if let Ok(text) = value.to_str() {
                out_headers.insert("content-type".to_string(), text.to_string());
            }
        }
        let body = response
            .bytes()
            .await
            .map_err(|_| "Inference response body could not be read.".to_string())?;
        Ok(EnrolledProxyResponse {
            status,
            headers: out_headers,
            body: String::from_utf8_lossy(&body).into_owned(),
        })
    }
}

#[derive(Debug, Clone)]
pub struct EnrolledProxyResponse {
    pub status: u16,
    pub headers: BTreeMap<String, String>,
    pub body: String,
}

pub(crate) struct Lease {
    owner: Arc<Gateway>,
    id: Uuid,
    scope: Option<(bool, String)>,
}
impl Lease {
    pub fn scope(&mut self, agent: bool, name: &str) {
        self.scope = Some((agent, name.to_owned()));
    }
    pub fn valid(&self) -> bool {
        let state = self.owner.inner.lock().unwrap();
        let Some(key) = state.active.get(&self.id) else {
            return false;
        };
        state.accepting
            && state.store.live(key)
            && self.scope.as_ref().is_none_or(|(agent, name)| {
                if *agent {
                    state.store.settings.agents.contains(name)
                } else {
                    state.store.settings.models.contains(name)
                }
            })
    }
}
impl Drop for Lease {
    fn drop(&mut self) {
        self.owner.inner.lock().unwrap().active.remove(&self.id);
    }
}

pub struct Running {
    pub url: String,
    stop: Option<oneshot::Sender<()>>,
    task: Option<JoinHandle<()>>,
    owner: Arc<Gateway>,
}
impl Running {
    pub async fn stop(mut self) {
        self.owner.inner.lock().unwrap().accepting = false;
        self.owner.changed.send_modify(|g| *g = g.wrapping_add(1));
        if let Some(stop) = self.stop.take() {
            let _ = stop.send(());
        }
        if let Some(mut task) = self.task.take() {
            if tokio::time::timeout(Duration::from_secs(3), &mut task)
                .await
                .is_err()
            {
                task.abort();
                let _ = task.await;
            }
        }
        self.owner.inner.lock().unwrap().url = None;
    }
}
impl Drop for Running {
    fn drop(&mut self) {
        self.owner.inner.lock().unwrap().accepting = false;
        self.owner.changed.send_modify(|g| *g = g.wrapping_add(1));
        if let Some(stop) = self.stop.take() {
            let _ = stop.send(());
        }
        if let Some(task) = self.task.take() {
            task.abort();
            self.owner.inner.lock().unwrap().url = None;
        }
    }
}
pub(crate) fn error(status: StatusCode, code: &str, message: &str) -> Response {
    (
        status,
        axum::Json(json!({"error":{"type":"developer_api_error","code":code,"message":message}})),
    )
        .into_response()
}
fn permitted_origin(
    headers: &HeaderMap,
    settings: &Settings,
) -> std::result::Result<Option<HeaderValue>, Box<Response>> {
    match headers.get("origin") {
        None => Ok(None),
        Some(origin)
            if origin
                .to_str()
                .is_ok_and(|o| settings.allowed_origins.iter().any(|s| s == o)) =>
        {
            Ok(Some(origin.clone()))
        }
        _ => Err(Box::new(error(
            StatusCode::FORBIDDEN,
            "origin_denied",
            "This browser origin is not allowed.",
        ))),
    }
}
pub(crate) fn cors(mut response: Response, origin: Option<HeaderValue>) -> Response {
    if let Some(value) = origin {
        response
            .headers_mut()
            .insert("access-control-allow-origin", value);
        response
            .headers_mut()
            .insert("vary", HeaderValue::from_static("Origin"));
    }
    response
        .headers_mut()
        .insert("cache-control", HeaderValue::from_static("no-store"));
    response
}
async fn handle(State(owner): State<Arc<Gateway>>, request: Request<Body>) -> Response {
    let origin_settings = owner.snapshot().settings;
    let origin = match permitted_origin(request.headers(), &origin_settings) {
        Ok(v) => v,
        Err(e) => return *e,
    };
    if request.method() == Method::OPTIONS {
        let mut r = StatusCode::NO_CONTENT.into_response();
        r.headers_mut().insert(
            "access-control-allow-methods",
            HeaderValue::from_static("GET, POST, OPTIONS"),
        );
        r.headers_mut().insert("access-control-allow-headers",HeaderValue::from_static("Authorization, Content-Type, X-Api-Key, Anthropic-Version, Idempotency-Key, X-Hermes-Session-Key, X-Hermes-Session-Id, Last-Event-ID"));
        return cors(r, origin);
    }
    let mut changed = owner.changed.subscribe();
    let (key, settings, mut lease) = match owner.admit(request.headers()) {
        Ok(v) => v,
        Err(e) => return cors(*e, origin),
    };
    let deadline = Instant::now()
        + Duration::from_secs(
            settings
                .max_request_seconds
                .min(key.expires_at.saturating_sub(store::now())),
        );
    let request_path = request.uri().path().to_owned();
    if request_path.starts_with("/agents/") {
        return crate::agents::handle(
            owner, request, key, settings, lease, changed, deadline, origin,
        )
        .await;
    }
    if request.uri().query().is_some() {
        return cors(
            error(
                StatusCode::BAD_REQUEST,
                "invalid_path",
                "Query parameters are not supported.",
            ),
            origin,
        );
    }
    let path = request_path.strip_prefix("/inference");
    let model_list = request.method() == Method::GET && path == Some("/v1/models");
    if !(model_list
        || request.method() == Method::POST
            && matches!(
                path,
                Some("/v1/chat/completions" | "/v1/messages" | "/v1/responses")
            ))
    {
        return cors(
            error(
                StatusCode::NOT_FOUND,
                "unknown_endpoint",
                "This API endpoint is not enabled.",
            ),
            origin,
        );
    }
    if path == Some("/v1/responses") && !owner.targets.inference_responses {
        return cors(
            error(
                StatusCode::NOT_IMPLEMENTED,
                "unsupported_endpoint",
                "This model runtime has not qualified the Responses API.",
            ),
            origin,
        );
    }
    let (parts, body) = request.into_parts();
    let mut upstream = owner.http.request(
        parts.method.clone(),
        owner.pick_inference_origin(None).join(path.unwrap()).unwrap(),
    );
    if !model_list {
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
        let value: Value = match serde_json::from_slice(&bytes) {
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
        };
        let Some(model) = value.get("model").and_then(Value::as_str) else {
            return cors(
                error(
                    StatusCode::BAD_REQUEST,
                    "model_required",
                    "Choose a shared model.",
                ),
                origin,
            );
        };
        if !key.models.iter().any(|m| m == model) || !settings.models.iter().any(|m| m == model) {
            return cors(
                error(
                    StatusCode::FORBIDDEN,
                    "model_denied",
                    "This key does not grant that model.",
                ),
                origin,
            );
        }
        lease.scope(false, model);
        if [
            "provider", "api_key", "base_url", "api_base", "host", "headers",
        ]
        .iter()
        .any(|k| value.get(k).is_some())
        {
            return cors(
                error(
                    StatusCode::BAD_REQUEST,
                    "upstream_override_denied",
                    "Runtime connection overrides are not permitted.",
                ),
                origin,
            );
        }
        let origin = owner.pick_inference_origin(Some(model));
        upstream = owner
            .http
            .request(parts.method.clone(), origin.join(path.unwrap()).unwrap())
            .header("content-type", "application/json")
            .body(bytes);
    }
    if let Some(version) = parts.headers.get("anthropic-version") {
        upstream = upstream.header("anthropic-version", version);
    }
    // External credentials and browser headers never go to the runtime.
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
        value=upstream.send()=>match value {Ok(v)=>v,Err(_)=>return cors(error(StatusCode::BAD_GATEWAY,"upstream_unavailable","The selected model runtime is unavailable."),origin)},
        _=changed.changed()=>return cors(error(StatusCode::SERVICE_UNAVAILABLE,"access_changed","API access changed; submit a new request."),origin),
        _=tokio::time::sleep_until(deadline.into())=>return cors(error(StatusCode::GATEWAY_TIMEOUT,"upstream_timeout","The runtime did not respond in time."),origin),
    };
    if model_list && response.status().is_success() {
        let mut bytes = Vec::new();
        let mut stream = response.bytes_stream();
        while let Some(chunk) = tokio::select! {c=stream.next()=>c,_=tokio::time::sleep_until(deadline.into())=>return cors(error(StatusCode::GATEWAY_TIMEOUT,"upstream_timeout","Model listing timed out."),origin)}
        {
            let Ok(chunk) = chunk else {
                return cors(
                    error(
                        StatusCode::BAD_GATEWAY,
                        "upstream_unavailable",
                        "Model listing failed.",
                    ),
                    origin,
                );
            };
            if bytes.len() + chunk.len() > 1024 * 1024 {
                return cors(
                    error(
                        StatusCode::BAD_GATEWAY,
                        "upstream_limit",
                        "Model listing exceeded its limit.",
                    ),
                    origin,
                );
            }
            bytes.extend_from_slice(&chunk);
        }
        let Ok(mut value) = serde_json::from_slice::<Value>(&bytes) else {
            return cors(
                error(
                    StatusCode::BAD_GATEWAY,
                    "invalid_upstream",
                    "Invalid model listing.",
                ),
                origin,
            );
        };
        let Some(data) = value.get_mut("data").and_then(Value::as_array_mut) else {
            return cors(
                error(
                    StatusCode::BAD_GATEWAY,
                    "invalid_upstream",
                    "Invalid model listing.",
                ),
                origin,
            );
        };
        data.retain(|row| {
            row.get("id").and_then(Value::as_str).is_some_and(|id| {
                settings.models.iter().any(|s| s == id) && key.models.iter().any(|s| s == id)
            })
        });
        return cors(axum::Json(value).into_response(), origin);
    }
    stream_response(response, lease, changed, deadline, origin, None)
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn stream_response(
    response: reqwest::Response,
    lease: Lease,
    mut changed: watch::Receiver<u64>,
    deadline: Instant,
    origin: Option<HeaderValue>,
    mut observer: Option<crate::agents::Observer>,
) -> Response {
    let session = if let Some(observer) = observer.as_mut() {
        match response.headers().get("x-hermes-session-id") {
            Some(value) => {
                if value
                    .to_str()
                    .ok()
                    .is_none_or(|id| observer.remember_session(id).is_err())
                {
                    return cors(
                        error(
                            StatusCode::BAD_GATEWAY,
                            "ownership_unavailable",
                            "Could not record native session ownership.",
                        ),
                        origin,
                    );
                }
                Some(value.clone())
            }
            None => None,
        }
    } else {
        None
    };
    let status = response.status();
    let content_type = response.headers().get("content-type").cloned();
    let mut stream = response.bytes_stream();
    let body = async_stream::try_stream! {
        let _lease=lease;
        let mut total=0usize;
        loop {
            if !_lease.valid() {Err(std::io::Error::other("API access revoked"))?;}
            let next=tokio::select! {
                next=stream.next()=>Ok(Some(next)),
                _=changed.changed()=>Ok(None),
                _=tokio::time::sleep_until(deadline.into())=>Err(std::io::Error::other("API request expired or timed out")),
            }?;
            let Some(next)=next else {continue};
            let Some(chunk)=next else {break};
            let chunk=chunk.map_err(|_|std::io::Error::other("API upstream disconnected"))?;
            if let Some(observer)=observer.as_mut(){observer.observe(&chunk).map_err(std::io::Error::other)?;}
            total+=chunk.len();if total>32*1024*1024 {Err(std::io::Error::other("API response size exceeded"))?;}
            yield chunk;
        }
    };
    let body: std::pin::Pin<
        Box<
            dyn futures_util::Stream<Item = std::result::Result<bytes::Bytes, std::io::Error>>
                + Send,
        >,
    > = Box::pin(body);
    let mut result = Response::new(Body::from_stream(body));
    *result.status_mut() = status;
    if let Some(content_type) = content_type {
        result.headers_mut().insert("content-type", content_type);
    }
    if let Some(session) = session {
        result.headers_mut().insert("x-hermes-session-id", session);
    }
    cors(result, origin)
}
