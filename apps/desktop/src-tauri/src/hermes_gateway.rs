//! One owner-bound connection to Hermes' documented TUI Gateway. Hermes owns
//! voice, wake detection, and their microphone lifecycle; this transport only
//! carries versioned JSON-RPC and projects their events.

use std::{collections::HashMap, sync::Arc, time::Duration};

use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio::sync::{mpsc, oneshot, watch};
use tokio::time::Instant;
use tokio_tungstenite::{
    connect_async_with_config,
    tungstenite::{protocol::WebSocketConfig, Message},
    MaybeTlsStream, WebSocketStream,
};

pub type EventHandler = Arc<dyn Fn(Value) + Send + Sync>;

enum Command {
    ObserveConversation {
        subscription: Value,
        reply: oneshot::Sender<Result<Value, String>>,
        deadline: Instant,
    },
    ForgetWork { delivery_id: String },
    CompleteWork {
        subscription: Value,
        reply: oneshot::Sender<bool>,
        deadline: Instant,
    },
    ObserveWork {
        subscription: Value,
        reply: oneshot::Sender<Result<Value, String>>,
        deadline: Instant,
    },
    Call {
        method: String,
        params: Value,
        reply: oneshot::Sender<Result<Value, String>>,
        deadline: Instant,
    },
}

struct Pending {
    reply: oneshot::Sender<Result<Value, String>>,
    deadline: Instant,
    conversation: Option<ConversationStage>,
}

enum ConversationStage { Resume(String), Replay(String) }

type Socket = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_PENDING: usize = 128;

fn timeout_error() -> String {
    "Hermes Gateway request timed out; an already sent action may have completed.".into()
}

#[derive(Clone)]
pub struct GatewayClient {
    commands: mpsc::Sender<Command>,
    stopped: watch::Sender<bool>,
    request_timeout: Duration,
}

impl GatewayClient {
    /// Subscribe only to the author-bound replay range returned by the native
    /// admission API. Hermes retains the turn; this never submits an input.
    pub async fn observe_native_conversation(&self, subscription: Value) -> Result<(), String> {
        conversation_cursor(&subscription)?;
        // An attached observer is a request-capable client: answers still go
        // through the author-bound native admission API. Advertising false
        // makes Hermes skip later clarification requests on this same socket.
        let supported = self.call("client.capabilities".into(), json!({"server_requests":true})).await?;
        if !supported["server_requests"].as_array().is_some_and(|methods| methods.iter().any(|m| m == "clarify")) {
            return Err("Hermes Gateway does not support native clarification.".into());
        }
        let (reply, received) = oneshot::channel();
        let deadline = Instant::now() + self.request_timeout;
        tokio::time::timeout_at(deadline, async {
            self.commands.send(Command::ObserveConversation { subscription, reply, deadline }).await
                .map_err(|_| "Hermes Gateway is disconnected.".to_string())?;
            received.await.map_err(|_| "Hermes conversation observation disconnected.".to_string())?
        }).await.map_err(|_| timeout_error())??;
        Ok(())
    }
    pub async fn stop_observing_work(&self, delivery_id: String) -> Result<(), String> {
        tokio::time::timeout(self.request_timeout, self.commands.send(Command::ForgetWork { delivery_id }))
            .await.map_err(|_| timeout_error())?
            .map_err(|_| "Hermes Gateway is disconnected.".to_string())
    }
    /// Retire this exact live binding before publishing its committed outcome.
    /// Concurrent native status reads may all see completion; only one can
    /// consume the subscription. Durable result delivery remains in the host.
    pub async fn finish_observing_work(&self, subscription: Value) -> Result<bool, String> {
        native_work_session(&subscription)?;
        let (reply, received) = oneshot::channel();
        let deadline = Instant::now() + self.request_timeout;
        tokio::time::timeout_at(deadline, async {
            self.commands.send(Command::CompleteWork { subscription, reply, deadline }).await
                .map_err(|_| "Hermes Gateway is disconnected.".to_string())?;
            received.await.map_err(|_| "Hermes Gateway disconnected before retiring observation.".to_string())
        }).await.map_err(|_| timeout_error())?
    }
    /// Observe an admission-bound native session. This never submits a prompt.
    pub async fn observe_native_work(&self, subscription: Value) -> Result<(), String> {
        let sid = native_work_session(&subscription)?.to_owned();
        let stored = subscription["sessionId"].clone();
        let profile = subscription["turn"]["profileId"].clone();
        let (reply, received) = oneshot::channel();
        let deadline = Instant::now() + self.request_timeout;
        tokio::time::timeout_at(deadline, async {
            self.commands.send(Command::ObserveWork { subscription, reply, deadline }).await
                .map_err(|_| "Hermes Gateway is disconnected.".to_string())?;
            received.await.map_err(|_| "Hermes Gateway disconnected before subscribing.".to_string())?
        }).await.map_err(|_| timeout_error())??;
        let supported = self.call("client.capabilities".into(), json!({"server_requests":true})).await?;
        if !supported["server_requests"].as_array().is_some_and(|methods| methods.iter().any(|m| m == "approval")) {
            return Err("Hermes Gateway does not support native approvals.".into());
        }
        let resumed = self.call("session.resume".into(), json!({"session_id":stored,"profile":profile,
            "source":"tui","defer_history":true,"omit_messages":true})).await?;
        if resumed["session_id"] != sid {
            return Err("Hermes Gateway changed the admitted native session.".into());
        }
        // The actor forwards Hermes' retained open_requests before this returns.
        Ok(())
    }
    pub fn spawn(url: String, on_event: EventHandler) -> Self {
        Self::spawn_with_timeout(url, on_event, REQUEST_TIMEOUT)
    }

    fn spawn_with_timeout(url: String, on_event: EventHandler, request_timeout: Duration) -> Self {
        let (commands, receiver) = mpsc::channel(32);
        let (stopped, stop) = watch::channel(false);
        tokio::spawn(run(url, receiver, stop, on_event));
        Self {
            commands,
            stopped,
            request_timeout,
        }
    }

    pub fn is_closed(&self) -> bool {
        self.commands.is_closed() || *self.stopped.borrow()
    }

    pub fn stop(&self) {
        self.stopped.send_replace(true);
    }

    pub async fn call(&self, method: String, params: Value) -> Result<Value, String> {
        let (reply, response) = oneshot::channel();
        let deadline = Instant::now() + self.request_timeout;
        if self.is_closed() {
            return Err("Hermes Gateway is disconnected.".into());
        }
        // One deadline includes startup, queue admission, socket send and response.
        tokio::time::timeout_at(deadline, async {
            self.commands
                .send(Command::Call {
                    method,
                    params,
                    reply,
                    deadline,
                })
                .await
                .map_err(|_| "Hermes Gateway is disconnected.".to_string())?;
            response
                .await
                .map_err(|_| "Hermes Gateway disconnected before answering.".to_string())?
        })
        .await
        .map_err(|_| timeout_error())?
    }
}

async fn send_frame(
    socket: &mut Socket,
    stop: &mut watch::Receiver<bool>,
    frame: Message,
    deadline: Instant,
) -> bool {
    if *stop.borrow() {
        return false;
    }
    tokio::select! {
        biased;
        _ = stop.changed() => false,
        sent = tokio::time::timeout_at(deadline, socket.send(frame)) => matches!(sent, Ok(Ok(()))),
    }
}

async fn run(
    url: String,
    mut commands: mpsc::Receiver<Command>,
    mut stop: watch::Receiver<bool>,
    on_event: EventHandler,
) {
    let mut socket = None;
    for _ in 0..25 {
        if *stop.borrow() {
            break;
        }
        let connected = tokio::select! {
            biased;
            _ = stop.changed() => break,
            result = tokio::time::timeout(Duration::from_millis(300), connect_async_with_config(url.as_str(),
                Some(WebSocketConfig::default().max_message_size(Some(1_000_000)).max_frame_size(Some(1_000_000))), false)) => result,
        };
        match connected {
            Ok(Ok((connected, _))) => {
                socket = Some(connected);
                break;
            }
            _ => tokio::select! {
                biased;
                _ = stop.changed() => break,
                _ = tokio::time::sleep(Duration::from_millis(100)) => {},
            },
        }
    }
    let Some(mut socket) = socket else {
        (on_event)(json!({"type":"gateway.disconnected"}));
        return;
    };
    let mut pending: HashMap<String, Pending> = HashMap::new();
    let mut native_work: HashMap<String, Value> = HashMap::new();
    let mut conversations: HashMap<String, ConversationObservation> = HashMap::new();
    let mut replay_epoch = String::new();
    let mut ready = false;
    let mut negotiating = false;
    let ready_deadline = Instant::now() + Duration::from_secs(10);
    let mut next_id: u64 = 1;
    let mut heartbeat = tokio::time::interval(Duration::from_secs(15));
    heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    heartbeat.tick().await;
    let mut last_pong = tokio::time::Instant::now();

    'connection: loop {
        if *stop.borrow() {
            break;
        }
        let now = Instant::now();
        let expired: Vec<_> = pending
            .iter()
            .filter(|(_, request)| request.reply.is_closed() || request.deadline <= now)
            .map(|(id, _)| id.clone())
            .collect();
        for id in expired {
            if let Some(request) = pending.remove(&id) {
                if let Some(stage) = request.conversation {
                    let sid = match stage { ConversationStage::Resume(sid) | ConversationStage::Replay(sid) => sid };
                    if conversations.get(&sid).is_some_and(|o| !o.armed) { conversations.remove(&sid); }
                }
                let _ = request.reply.send(Err(timeout_error()));
            }
        }
        let deadline = if ready {
            pending
                .values()
                .map(|p| p.deadline)
                .min()
                .unwrap_or(now + Duration::from_secs(3600))
        } else {
            ready_deadline
        };
        tokio::select! {
            biased;
            _ = stop.changed() => break,
            _ = tokio::time::sleep_until(deadline) => { if !ready { break; } },
            frame = socket.next() => {
                let Some(Ok(frame)) = frame else { break; };
                match frame {
                    Message::Close(_) => break,
                    Message::Ping(payload) => {
                        if !send_frame(&mut socket, &mut stop, Message::Pong(payload), Instant::now() + REQUEST_TIMEOUT).await { break; }
                        continue;
                    }
                    _ => {},
                }
                let Message::Text(text) = frame else { continue; };
                if text.len() > 1_000_000 { break; }
                for line in text.lines() {
                    let Ok(value) = serde_json::from_str::<Value>(line) else { continue; };
                    if value.get("method").and_then(Value::as_str) == Some("event")
                        && value.pointer("/params/type").and_then(Value::as_str) == Some("gateway.ready") && !negotiating {
                        replay_epoch = value.pointer("/params/payload/replay_epoch").and_then(Value::as_str).unwrap_or("").to_owned();
                        let capabilities = json!({"jsonrpc":"2.0","id":"assistant-gateway-capabilities","method":"client.capabilities","params":{"server_requests":false}});
                        if !send_frame(&mut socket, &mut stop, Message::Text(capabilities.to_string().into()), ready_deadline).await { break 'connection; }
                        negotiating = true;
                        continue;
                    }
                    if let Some(id) = value.get("id").and_then(Value::as_str) {
                        if id == "assistant-gateway-heartbeat" {
                            if value.pointer("/result/pong").and_then(Value::as_bool) == Some(true) {
                                last_pong = Instant::now();
                            }
                            continue;
                        }
                        if id == "assistant-gateway-capabilities" {
                            if !negotiating || !value.pointer("/result/server_requests").is_some_and(Value::is_array) { break 'connection; }
                            if !ready {
                                ready = true;
                                last_pong = Instant::now();
                                (on_event)(json!({"type":"gateway.connected"}));
                            }
                            continue;
                        }
                        if let Some(request) = pending.remove(id) {
                            if let Some(stage) = request.conversation {
                                let sid = match &stage { ConversationStage::Resume(sid) | ConversationStage::Replay(sid) => sid.clone() };
                                let result = if request.deadline <= Instant::now() { Err(timeout_error()) } else { gateway_result(&value) };
                                match stage {
                                    ConversationStage::Resume(_) if result.as_ref().is_ok_and(|r| r["session_id"] == sid) => {
                                        let Some(observation) = conversations.get(&sid) else { let _ = request.reply.send(Err("Native observation retired.".into())); continue; };
                                        let cursor = observation.subscription["streamCursor"]["afterSequence"].clone();
                                        let id = format!("assistant-gateway-{next_id}"); next_id = next_id.wrapping_add(1);
                                        let frame = json!({"jsonrpc":"2.0","id":id,"method":"session.events.since","params":{"session_id":sid,"last_seen":cursor}});
                                        pending.insert(id, Pending {reply:request.reply, deadline:request.deadline, conversation:Some(ConversationStage::Replay(sid))});
                                        if !send_frame(&mut socket, &mut stop, Message::Text(frame.to_string().into()), request.deadline).await { break 'connection; }
                                    }
                                    ConversationStage::Replay(_) => {
                                        let hydrated = result.and_then(|replay| conversations.get_mut(&sid)
                                            .ok_or_else(|| "Native observation retired.".to_string())?.hydrate(&replay, &on_event));
                                        if hydrated.is_err() { conversations.remove(&sid); }
                                        let _ = request.reply.send(hydrated);
                                    }
                                    _ => {
                                        conversations.remove(&sid);
                                        let _ = request.reply.send(Err("Hermes changed the admitted conversation owner.".into()));
                                    }
                                }
                                continue;
                            }
                            if let Some(result) = value.get("result") {
                                if result.get("session_id").and_then(Value::as_str).is_some_and(|sid| native_work.contains_key(sid)) {
                                  if let Some(requests) = result.get("open_requests").and_then(Value::as_array) {
                                    for request in requests {
                                        if let Some(event) = native_work_approval(request, &native_work) { (on_event)(event); }
                                    }
                                  }
                                }
                            }
                            let result = if request.deadline <= Instant::now() { Err(timeout_error()) } else { gateway_result(&value) };
                            let _ = request.reply.send(result);
                        } else if value.get("method").is_some() {
                            if let Some(event) = native_work_approval(&value, &native_work) {
                                (on_event)(event);
                                continue;
                            }
                            if let Some(observation) = value.pointer("/params/session_id").and_then(Value::as_str).and_then(|sid| conversations.get(sid)) {
                                // Keep the native request pending. The admission
                                // API, not this socket, validates any answer.
                                // A completed read observer can outlive its turn;
                                // a following question awaits its own admission
                                // cursor and must not be refused or relabelled.
                                if !observation.closed {
                                    (on_event)(json!({"type":"native.conversation.changed","change":"question","subscription":observation.subscription}));
                                }
                                continue;
                            }
                            // Unsupported or unowned questions fail visibly in Hermes.
                            let refusal = json!({"jsonrpc":"2.0","id":id,"error":{"code":-32601,"message":"Method not found"}});
                            if !send_frame(&mut socket, &mut stop, Message::Text(refusal.to_string().into()), Instant::now() + REQUEST_TIMEOUT).await { break 'connection; }
                        }
                    } else if let Some(event) = native_companion_completion(&value) {
                        (on_event)(event);
                    } else if value["method"] == "event" && value.pointer("/params/session_id").and_then(Value::as_str).is_some_and(|sid| conversations.contains_key(sid)) {
                        let sid = value["params"]["session_id"].as_str().unwrap();
                        if let Some(observation) = conversations.get_mut(sid) {
                            // A memory review reports after the turn closed; it still belongs to it.
                            let notice = conversation_notice(&value["params"], &observation.subscription);
                            if observation.receive(&value["params"], &on_event).is_err() {
                                observation.closed = true;
                                observation.failed = true;
                                (on_event)(json!({"type":"native.conversation.unavailable","subscription":observation.subscription}));
                            } else if let Some(event) = notice {
                                (on_event)(event);
                            }
                        }
                    } else if let Some(event) = native_work_activity(&value, &native_work) {
                        (on_event)(event);
                    } else if let Some(subscription) = native_work_change(&value, &native_work) {
                        (on_event)(json!({"type":"native.work.changed","subscription":subscription}));
                    } else if let Some(event) = safe_gateway_event(&value) {
                        (on_event)(event);
                    }
                }
            }
            command = commands.recv(), if ready => match command {
                Some(Command::ObserveConversation { subscription, reply, deadline }) => {
                    if reply.is_closed() || deadline <= Instant::now() { continue; }
                    let cursor = conversation_cursor(&subscription);
                    let Ok((sid, after)) = cursor else { let _ = reply.send(Err("Invalid native conversation cursor.".into())); continue; };
                    let sid = sid.to_owned();
                    if subscription["streamCursor"]["epoch"] != replay_epoch || pending.len() >= MAX_PENDING
                        || native_work.contains_key(&sid) || conversations.get(&sid).is_some_and(|o| o.subscription["deliveryId"] != subscription["deliveryId"] && !o.closed) {
                        let _ = reply.send(Err("Native conversation observation is unavailable or belongs to another owner.".into())); continue;
                    }
                    if conversations.get(&sid).is_some_and(|o| o.subscription["deliveryId"] == subscription["deliveryId"] && o.armed) {
                        let failed=conversations[&sid].failed;
                        let _ = reply.send(if failed {Err("Native conversation observation lost continuity.".into())} else {Ok(Value::Null)}); continue;
                    }
                    if conversations.get(&sid).is_some_and(|o| o.subscription["deliveryId"] == subscription["deliveryId"] && !o.armed) {
                        let _ = reply.send(Err("The original native observation is still being attached.".into())); continue;
                    }
                    if conversations.len() >= MAX_PENDING && !conversations.contains_key(&sid) { let _ = reply.send(Err("Native observation capacity reached.".into())); continue; }
                    conversations.insert(sid.clone(), ConversationObservation {subscription:subscription.clone(), last_seen:after, armed:false, closed:false, failed:false, started:false, buffered:Vec::new(), bytes:0});
                    let id = format!("assistant-gateway-{next_id}"); next_id = next_id.wrapping_add(1);
                    let frame = json!({"jsonrpc":"2.0","id":id,"method":"session.resume","params":{"session_id":subscription["sessionId"],"profile":"assistant-companion","source":"tui","defer_history":true,"omit_messages":true}});
                    pending.insert(id, Pending { reply, deadline, conversation:Some(ConversationStage::Resume(sid)) });
                    if !send_frame(&mut socket, &mut stop, Message::Text(frame.to_string().into()), deadline).await { break; }
                }
                Some(Command::ForgetWork { delivery_id }) => {
                    native_work.retain(|_, value| value["deliveryId"].as_str() != Some(&delivery_id));
                }
                Some(Command::CompleteWork { subscription, reply, deadline }) => {
                    if reply.is_closed() || deadline <= Instant::now() { continue; }
                    let consumed = native_work_session(&subscription).ok().is_some_and(|sid| {
                        if native_work.get(sid) != Some(&subscription) { return false; }
                        native_work.remove(sid);
                        true
                    });
                    let _ = reply.send(consumed);
                }
                Some(Command::ObserveWork { subscription, reply, deadline }) => {
                    if reply.is_closed() || deadline <= Instant::now() { continue; }
                    let result = native_work_session(&subscription).and_then(|sid| {
                        if conversations.contains_key(sid) { return Err("The native session belongs to a conversation observation.".into()); }
                        let mut observation = subscription.clone();
                        if let Some(old) = native_work.get(sid) {
                            // Recovery describes presentation, not a new task owner.
                            // Every admission/correlation field must still match.
                            let mut previous = old.clone();
                            let mut incoming = subscription.clone();
                            for value in [&mut previous, &mut incoming] {
                                if value["turn"]["recovery"] == "native_delivery_v1" {
                                    value["turn"].as_object_mut().unwrap().remove("recovery");
                                }
                            }
                            if previous != incoming {
                                return Err("The native session already belongs to another task.".into());
                            }
                            if old["turn"]["recovery"] == "native_delivery_v1" {
                                observation["turn"]["recovery"] = json!("native_delivery_v1");
                            }
                        }
                        if native_work.len() >= MAX_PENDING && !native_work.contains_key(sid) {
                            return Err("Native observation capacity reached.".into());
                        }
                        native_work.insert(sid.to_owned(), observation);
                        Ok(Value::Null)
                    });
                    let _ = reply.send(result);
                }
                Some(Command::Call { method, params, reply, deadline }) => {
                    if reply.is_closed() || deadline <= Instant::now() { continue; }
                    if pending.len() >= MAX_PENDING {
                        let _ = reply.send(Err("Hermes Gateway request capacity reached.".into()));
                        continue;
                    }
                    let id = format!("assistant-gateway-{next_id}");
                    next_id = next_id.wrapping_add(1);
                    let frame = json!({"jsonrpc":"2.0","id":id,"method":method,"params":params});
                    pending.insert(id, Pending { reply, deadline, conversation:None });
                    if !send_frame(&mut socket, &mut stop, Message::Text(frame.to_string().into()), deadline).await {
                        break;
                    }
                }
                None => break,
            },
            _ = heartbeat.tick() => {
                if last_pong.elapsed() > Duration::from_secs(45) { break; }
                let frame = json!({"jsonrpc":"2.0","id":"assistant-gateway-heartbeat","method":"ping","params":{}});
                if !send_frame(&mut socket, &mut stop, Message::Text(frame.to_string().into()), Instant::now() + REQUEST_TIMEOUT).await { break; }
            }
        }
    }

    for (_, request) in pending {
        let _ = request
            .reply
            .send(Err("Hermes Gateway disconnected before answering.".into()));
    }
    (on_event)(json!({"type":"gateway.disconnected"}));
}

fn gateway_result(frame: &Value) -> Result<Value, String> {
    if let Some(result) = frame.get("result") {
        return Ok(result.clone());
    }
    let message = frame
        .pointer("/error/message")
        .and_then(Value::as_str)
        .unwrap_or("Hermes Gateway rejected the request.");
    Err(message.chars().take(512).collect())
}

fn hex_id(value: &Value, length: usize) -> bool {
    value.as_str().is_some_and(|s| s.len() == length && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)))
}

fn conversation_cursor(subscription: &Value) -> Result<(&str, u64), String> {
    let cursor = &subscription["streamCursor"];
    let bounded = |value: &Value, limit: usize| value.as_str().is_some_and(|s| !s.is_empty() && s.len() <= limit && s.bytes().all(|c| (33..=126).contains(&c)));
    let hex = |value: &Value, length: usize| value.as_str().is_some_and(|s| s.len() == length && s.bytes().all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c)));
    let Some(after) = cursor["afterSequence"].as_u64().filter(|n| *n <= 9_007_199_254_740_991) else { return Err("Invalid native conversation watermark.".into()); };
    if subscription["version"] != 1 || subscription["status"] != "claimed" || subscription["profileId"] != "assistant-companion"
        || cursor["version"] != 1 || !bounded(&subscription["requestId"],128) || !bounded(&subscription["conversationId"],128)
        || !bounded(&subscription["sessionId"],128) || !bounded(&subscription["liveSessionId"],128)
        || !hex(&subscription["deliveryId"],64) || !hex(&cursor["epoch"],32)
        || cursor["liveSessionId"] != subscription["liveSessionId"]
        || cursor["observedThroughSequence"].as_u64().is_none_or(|n| n <= after || n > 9_007_199_254_740_991) {
        return Err("The native conversation admission is invalid.".into());
    }
    Ok((subscription["liveSessionId"].as_str().unwrap(),after))
}

struct ConversationObservation {
    subscription: Value,
    last_seen: u64,
    armed: bool,
    started: bool,
    closed: bool,
    failed: bool,
    buffered: Vec<Value>,
    bytes: usize,
}

impl ConversationObservation {
    // Carry sequence bookends, not raw tool outputs or reasoning. This short
    // transport buffer closes only the replay/live race; Hermes owns history.
    fn frame(&self, event: &Value) -> Result<Value, String> {
        if event["session_id"] != self.subscription["liveSessionId"] || event["seq"].as_u64().is_none()
            || !event["type"].is_string() { return Err("Invalid native conversation frame.".into()); }
        let text = if event["type"] == "message.delta" { event.pointer("/payload/text").and_then(Value::as_str).unwrap_or("") } else { "" };
        if text.len() > 64 * 1024 { return Err("Native conversation delta exceeds its bound.".into()); }
        let mut frame = json!({"seq":event["seq"],"type":event["type"],"text":text});
        if event["type"] == "tool.complete" && event["payload"]["name"] == "message_agent"
            && event["payload"]["result"]["status"] == "prepared" {
            let turn = &event["payload"]["result"]["turn"];
            // Retain only the typed offer, never arbitrary tool output or
            // reasoning. The original human replay range owns attribution.
            native_work_turn(turn, "offered")?;
            if turn["phase"] != "offered" || turn["sourceRunId"] != self.subscription["requestId"]
                || turn["sourceConversationId"] != self.subscription["conversationId"]
                || turn["sourceSessionId"] != format!("companion:{}",self.subscription["sessionId"].as_str().unwrap())
                || turn["goalDeliveryId"] != self.subscription["deliveryId"] {
                return Err("Native work offer differs from its originating human input.".into());
            }
            frame["handoff"] = turn.clone();
        }
        Ok(frame)
    }

    fn receive(&mut self, event: &Value, on_event: &EventHandler) -> Result<(), String> {
        if self.closed { return Ok(()); }
        let frame = self.frame(event)?;
        if self.armed { self.project(&frame,on_event) } else {
            self.bytes += frame.to_string().len();
            if self.buffered.len() >= 512 || self.bytes > 4 * 1024 * 1024 { return Err("Native replay hydration exceeded its bound.".into()); }
            self.buffered.push(frame);
            Ok(())
        }
    }

    fn hydrate(&mut self, replay: &Value, on_event: &EventHandler) -> Result<Value, String> {
        if self.closed || replay["epoch"] != self.subscription["streamCursor"]["epoch"] || replay["truncated"] != false {
            return Err("Native replay is truncated or belongs to another runtime.".into());
        }
        let events = replay["events"].as_array().filter(|events| events.len() <= 512).ok_or("Invalid native replay events.")?;
        let mut frames = events.iter().map(|event| self.frame(event)).collect::<Result<Vec<_>,_>>()?;
        frames.append(&mut self.buffered);
        frames.sort_by_key(|event| event["seq"].as_u64().unwrap_or(0));
        if frames.windows(2).any(|pair| pair[0]["seq"] == pair[1]["seq"] && pair[0] != pair[1]) {
            return Err("Native replay and live delivery disagree on the same event.".into());
        }
        frames.dedup_by_key(|event| event["seq"].as_u64().unwrap_or(0));
        // Validate the entire retained prefix before publishing any text.
        let mut expected = self.last_seen + 1;
        for frame in frames.iter().filter(|frame| frame["seq"].as_u64().unwrap() > self.last_seen) {
            if frame["seq"].as_u64() != Some(expected) || (expected == self.last_seen + 1 && frame["type"] != "message.start") {
                return Err("Native replay cannot prove the original turn boundary.".into());
            }
            if expected > self.last_seen + 1 && frame["type"] == "message.start" {
                return Err("A later native turn has no original completion boundary.".into());
            }
            expected += 1;
            if frame["type"] == "message.complete" { break; }
        }
        if expected == self.last_seen + 1 { return Err("The original native turn start is unavailable.".into()); }
        self.armed = true;
        self.bytes = 0;
        for frame in frames { self.project(&frame,on_event)?; }
        Ok(Value::Null)
    }

    fn project(&mut self, frame: &Value, on_event: &EventHandler) -> Result<(), String> {
        if self.closed { return Ok(()); }
        let seq = frame["seq"].as_u64().ok_or("Invalid native event sequence.")?;
        if seq <= self.last_seen { return Ok(()); }
        if seq != self.last_seen + 1 { return Err("Native conversation observation missed events.".into()); }
        self.last_seen = seq;
        if frame["type"] == "message.start" {
            if self.started { return Err("A later native turn cannot replace the original input.".into()); }
            self.started = true;
        } else if !self.started { return Err("Native conversation has no original turn start.".into()); }
        if frame["type"] == "message.delta" && frame["text"].as_str().is_some_and(|text| !text.is_empty()) {
            (on_event)(json!({"type":"native.conversation.delta","harnessEvent":{
                "kind":"agent_message_chunk","requestId":self.subscription["requestId"],
                "sessionId":format!("companion:{}",self.subscription["sessionId"].as_str().unwrap()),"text":frame["text"]}}));
        }
        if let Some(turn) = frame.get("handoff") {
            (on_event)(json!({"type":"native.conversation.handoff","harnessEvent":{
                "kind":"background_turn","requestId":turn["requestId"],"sessionId":turn["sessionId"],
                "payload":{"turn":turn}}}));
        }
        if frame["type"] == "message.complete" {
            self.closed = true;
            // Completion text is read from the exact native durable receipt,
            // never from this frame's optional reasoning/partial fallback.
            (on_event)(json!({"type":"native.conversation.changed","change":"terminal","subscription":self.subscription}));
        }
        Ok(())
    }
}

fn native_work_session(subscription: &Value) -> Result<&str, String> {
    let sid = subscription["liveSessionId"].as_str().filter(|s| !s.is_empty() && s.len() <= 128);
    if sid.is_none() || subscription["version"] != 1 || !hex_id(&subscription["deliveryId"], 64)
        || subscription["sessionId"].as_str().is_none_or(|s| s.is_empty() || s.len() > 128)
        || subscription["turn"]["deliveryId"] != subscription["deliveryId"]
        || (subscription["turn"].get("nativeGoal").is_some()
            && subscription["turn"]["nativeGoal"]["sessionId"] != subscription["sessionId"]) {
        return Err("The admitted native work subscription is invalid.".into());
    }
    native_work_turn(&subscription["turn"], "started")?;
    Ok(sid.unwrap())
}

fn native_worker_profile(value: &Value) -> bool {
    value.as_str().is_some_and(|name| {
        !name.is_empty() && name.len() <= 64 && name != "assistant-companion"
            && name.as_bytes()[0].is_ascii_alphanumeric()
            && name.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_' || b == b'-')
    })
}

fn native_work_turn(turn: &Value, phase: &str) -> Result<(), String> {
    let bounded = |field: &str, max| turn[field].as_str().is_some_and(|s| !s.is_empty() && s.len() <= max);
    if !turn.is_object() || turn["version"] != 1 || turn["role"] != "worker" || turn["phase"] != phase
        || !hex_id(&turn["deliveryId"],64)
        || turn["requestId"] != format!("bot:{}", turn["deliveryId"].as_str().unwrap_or(""))
        || !bounded("sourceSessionId",512) || !turn["sourceSessionId"].as_str().unwrap_or("").starts_with("companion:")
        || !bounded("sourceConversationId",128) || !bounded("sourceRunId",128) || !bounded("brief",16_000)
        || !native_worker_profile(&turn["profileId"]) || !(hex_id(&turn["goalDeliveryId"],64) || hex_id(&turn["goalDeliveryId"],32)) {
        return Err("The native work turn correlation is invalid.".into());
    }
    if let Some(goal) = turn.get("nativeGoal") {
        if goal.as_object().is_none_or(|fields| fields.len() != 3) || goal["version"] != 1
            || goal["sessionId"].as_str().is_none_or(|sid| sid.is_empty() || sid.len() > 128)
            || goal["createdAt"].as_f64().is_none_or(|created| !created.is_finite() || created <= 0.0)
            || turn["sessionId"] != format!("goal:{}", goal["sessionId"].as_str().unwrap_or(""))
            || turn.get("nativeTaskId").is_some() || turn.get("nativeRunId").is_some() {
            return Err("The native goal correlation is invalid.".into());
        }
    } else if turn["profileId"] != "default" || turn["sessionId"] != format!("task:{}:{}", turn["nativeTaskId"].as_str().unwrap_or(""),
            turn["nativeRunId"].as_u64().unwrap_or(0))
        || turn["nativeRunId"].as_u64().is_none_or(|n| n == 0 || n > 9_007_199_254_740_991)
        || !bounded("nativeTaskId",66) || !turn["nativeTaskId"].as_str().unwrap_or("").starts_with("t_") {
        return Err("The native task correlation is invalid.".into());
    }
    Ok(())
}

fn native_work_approval(frame: &Value, owned: &HashMap<String, Value>) -> Option<Value> {
    if frame["method"] != "approval" { return None; }
    let sid = frame.pointer("/params/session_id")?.as_str()?;
    let subscription = owned.get(sid)?;
    let id = frame["id"].as_str()?;
    if !id.starts_with("srq-") || !hex_id(&json!(&id[4..]), 12) { return None; }
    let params = &frame["params"];
    let choices = params["choices"].as_array()?;
    if !choices.iter().any(|choice| choice == "once") || !choices.iter().any(|choice| choice == "deny") { return None; }
    let turn = &subscription["turn"];
    // Hermes redacts approval commands before emitting this native request.
    // The permission UI offers Hermes' own choices; computer control stays one-use.
    let options = [("once", "allow_once", "allow_once", "Allow once"),
        ("session", "allow_session", "allow_always", "Allow for session"),
        ("always", "allow_always", "allow_always", "Always allow"),
        ("deny", "deny_once", "deny_once", "Deny")]
        .into_iter()
        .filter(|(native, ..)| choices.iter().any(|choice| choice == native)
            && (matches!(*native, "once" | "deny") || params["tool_name"] != "computer_use"))
        .map(|(_, id, kind, name)| json!({"optionId":id, "kind":kind, "name":name}))
        .collect::<Vec<_>>();
    let permission = json!({"jsonrpc":"2.0","method":"session/request_permission",
        "id":format!("hermes-native-work-v1:{}:{id}", subscription["deliveryId"].as_str()?),
        "params":{"sessionId":params["session_id"],"nativeWorkDeliveryId":subscription["deliveryId"],
            "description":params.get("description").unwrap_or(&Value::Null),
            "toolCall":{"toolCallId":params.get("request_id").unwrap_or(&frame["id"]),"kind":"execute",
                "title":params.get("tool_name").unwrap_or(&json!("Tool approval")),
                "rawInput":{"command":params.get("command").unwrap_or(&Value::Null),
                    "description":params.get("description").unwrap_or(&Value::Null)}},
            "options":options}});
    let event = json!({"type":"native.work.approval","harnessEvent":{
        "kind":"background_turn","requestId":turn["requestId"],"sessionId":turn["sessionId"],
        "payload":{"turn":turn,"kind":"permission_request","event":permission}}});
    (serde_json::to_vec(&event).ok()?.len() <= 64_000).then_some(event)
}

/// Display-only projection of Hermes' native tool lifecycle. The owned live
/// session supplies correlation; frames cannot choose another task or finish it.
/// Hermes supplies redacted argument/result text for expandable details. Raw
/// arguments, binary results and screenshots never enter this text projection.
fn native_work_activity(frame: &Value, owned: &HashMap<String, Value>) -> Option<Value> {
    if frame["method"] != "event" { return None; }
    let kind = frame.pointer("/params/type")?.as_str()?;
    if !matches!(kind, "tool.start" | "tool.complete") { return None; }
    let subscription = owned.get(frame.pointer("/params/session_id")?.as_str()?)?;
    let payload = frame.pointer("/params/payload")?;
    let id = payload["tool_id"].as_str().filter(|s| !s.is_empty() && s.len() <= 256)?;
    let name = payload["name"].as_str().filter(|s| !s.is_empty() && s.len() <= 128)?;
    let failed = payload["result"]["success"] == false || payload["result"]["is_error"] == true
        || payload["result"].get("error").is_some_and(|v| !v.is_null() && v != false);
    let mut update = json!({"sessionUpdate":if kind == "tool.start" {"tool_call"} else {"tool_call_update"},
        "toolCallId":id,"name":name,"title":name,
        "status":if kind == "tool.start" {"in_progress"} else if failed {"failed"} else {"completed"}});
    if let Some(summary) = payload.get(if kind == "tool.start" {"context"} else {"summary"})
        .and_then(Value::as_str).filter(|s| !s.is_empty() && s.len() <= 4096) {
        update["summary"] = json!(summary);
    }
    if let Some(text) = payload["args_text"].as_str().filter(|s| !s.is_empty() && s.len() <= 64 * 1024) {
        update["inputText"] = json!(text);
    }
    if let Some(text) = payload["result_text"].as_str().filter(|s| !s.is_empty() && s.len() <= 64 * 1024) {
        update["content"] = json!([{"type":"content","content":{"type":"text","text":text}}]);
    }
    let turn = &subscription["turn"];
    Some(json!({"type":"native.work.activity","harnessEvent":{
        "kind":"background_turn","requestId":turn["requestId"],"sessionId":turn["sessionId"],
        "payload":{"turn":turn,"kind":update["sessionUpdate"],"event":update}}}))
}

/// Hermes' compaction and memory-review notices for an observed conversation.
/// Compaction carries counts only (Avatar's `post_compaction` hook relays
/// Hermes' own fields); a review carries Hermes' short summary line.
fn conversation_notice(params: &Value, subscription: &Value) -> Option<Value> {
    let payload = &params["payload"];
    let notice = match params["type"].as_str()? {
        "plugin.assistant-native-conversation.compaction" => {
            let count = |key: &str| payload[key].as_u64().filter(|n| *n <= 100_000_000);
            let label = |key: &str| payload[key].as_str()
                .filter(|s| !s.is_empty() && s.len() <= 32 && s.bytes().all(|b| b.is_ascii_lowercase() || b == b'_'));
            json!({"notice":"compaction","kind":label("kind"),"reason":label("reason"),
                "beforeTokens":count("beforeTokens"),"afterTokens":count("afterTokens")})
        }
        "review.summary" => {
            let text = payload["text"].as_str()?.trim();
            if text.is_empty() || text.len() > 512 { return None; }
            json!({"notice":"memory","text":text})
        }
        _ => return None,
    };
    Some(json!({"type":"native.conversation.notice","harnessEvent":{"kind":"turn_notice",
        "requestId":subscription["requestId"],
        "sessionId":format!("companion:{}",subscription["sessionId"].as_str()?),"payload":notice}}))
}

fn native_work_change<'a>(frame: &Value, owned: &'a HashMap<String, Value>) -> Option<&'a Value> {
    if frame["method"] != "event" || frame.pointer("/params/type")? != "session.info" { return None; }
    owned.get(frame.pointer("/params/session_id")?.as_str()?)
}

/// Translate a committed native outcome for the existing completion owner.
/// A status notification alone or an intermediate reply cannot finalize a run.
/// An authoritative unknown goal outcome retires presentation as interrupted,
/// without acknowledging a result or authorizing another execution.
pub(crate) fn native_work_result(subscription: &Value, result: &Value) -> Option<Value> {
    native_work_session(subscription).ok()?;
    let original = &subscription["turn"];
    if result["version"] != 1 || result["deliveryId"] != subscription["deliveryId"]
        || result["sessionId"] != subscription["sessionId"]
        || result.get("nativeGoal") != original.get("nativeGoal")
        || (original.get("nativeGoal").is_some()
            && (result.get("nativeTaskId").is_some() || result.get("nativeRunId").is_some()))
        || result["nativeTaskId"] != original["nativeTaskId"]
        || result["nativeRunId"] != original["nativeRunId"] || result["profileId"] != original["profileId"] {
        return None;
    }
    let (status, text, error) = match result["status"].as_str()? {
        "completed" => {
            let text = result["reply"].as_str()?;
            if text.trim().is_empty() || text.len() > 64 * 1024 || result["nativeGoalStatus"] != "done"
                || result["resultMessageId"].as_u64().is_none_or(|id| id == 0)
                || result["nativeGoalTurns"].as_u64().is_none_or(|turns| turns == 0
                    || turns > result["goalMaxTurns"].as_u64().unwrap_or(0)) { return None; }
            ("settled", text, "")
        }
        "cancelled" => ("cancelled", "", ""),
        "unknown" if original.get("nativeGoal").is_some() && result["inferenceStarted"] == true => (
            "ambiguous", "", "Hermes did not confirm this goal's outcome. Its effects must be inspected before further work.",
        ),
        "paused" => {
            let reason = result["nativeGoalPauseReason"].as_str()?;
            if original.get("nativeGoal").is_none() || result["nativeGoalStatus"] != "paused"
                || reason.trim().is_empty() || reason.len() > 64 * 1024
                || result["goalMaxTurns"].as_u64().is_none_or(|budget| budget == 0 || budget > 100)
                || result["nativeGoalTurns"].as_u64().is_none_or(|turns|
                    turns > result["goalMaxTurns"].as_u64().unwrap_or(0)) { return None; }
            ("paused", "", reason)
        }
        "blocked" => {
            let error = result["error"].as_str()?;
            if result["nativeRunOutcome"] != "blocked" || error.trim().is_empty()
                || error.len() > 64 * 1024 || result["blockKind"].as_str().is_none() {
                return None;
            }
            ("failed", "", error)
        }
        _ => return None,
    };
    let mut turn = original.clone();
    turn["phase"] = json!("finished"); turn["status"] = json!(status); turn["text"] = json!(text);
    if !error.is_empty() { turn["error"] = json!(error); }
    Some(json!({"kind":"background_turn","requestId":turn["requestId"],"sessionId":turn["sessionId"],
        "payload":{"turn":turn}}))
}

pub(crate) fn native_companion_completion(frame: &Value) -> Option<Value> {
    if frame["method"] != "event" || frame["params"]["type"] != "assistant.completion"
        || frame["params"]["session_id"] != "" { return None; }
    let completion = frame.pointer("/params/payload")?;
    let session = completion["sessionId"].as_str()?;
    let target = completion["targetSessionId"].as_str()?;
    let text = completion["text"].as_str()?;
    let delivery = completion["deliveryId"].as_str()?;
    if completion["version"] != 1 || completion["rowId"].as_u64()? == 0
        || !session.starts_with("companion:") || session.len() <= 10 || session.len() > 128
        || !target.starts_with("companion:") || target.len() <= 10 || target.len() > 128
        || text.trim().is_empty() || text.len() > 64 * 1024 { return None; }
    let mut payload = json!({"version":1,"deliveryId":delivery,"rowId":completion["rowId"],"sessionId":session,
        "targetSessionId":target,"noticeId":completion["noticeId"],"text":text});
    if completion["noticeId"] == "bot_chat_result" {
        let key = delivery.strip_prefix("hermes-chat:")?;
        let conversation = completion.pointer("/chatResult/conversationId")?.as_str()?;
        if key.len() != 64 || !key.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
            || conversation.is_empty() || conversation.len() > 128
            || !conversation.bytes().all(|b| (33..=126).contains(&b))
            || completion.get("workerResult").is_some() { return None; }
        payload["chatResult"] = json!({"conversationId":conversation});
    } else {
        let worker = completion.get("workerResult")?;
        let keys = ["deliveryId", "taskConversationId", "taskRunId", "sourceConversationId", "sourceRunId", "sourceSessionId"];
        if !delivery.starts_with("hermes-profile:") || delivery.len() != 79 || completion["noticeId"] != "profile_result"
            || completion.get("chatResult").is_some()
            || keys.iter().any(|key| worker[*key].as_str().is_none_or(|s| s.is_empty() || s.len() > 128))
            || worker["sourceSessionId"] != session
            || worker["taskRunId"] != format!("bot:{}", worker["deliveryId"].as_str()?) { return None; }
        let mut provenance = serde_json::Map::new();
        for key in keys { provenance.insert(key.into(), worker[key].clone()); }
        payload["workerResult"] = Value::Object(provenance);
    }
    Some(json!({"type":"native.companion.completion", "harnessEvent":{
        "requestId":"", "sessionId":session, "kind":"background_completion", "text":text,
        "payload":payload
    }}))
}

fn safe_gateway_event(frame: &Value) -> Option<Value> {
    if frame.get("method").and_then(Value::as_str) != Some("event") {
        return None;
    }
    let params = frame.get("params")?.as_object()?;
    let event_type = params.get("type")?.as_str()?;
    if event_type == "assistant.voice" {
        let payload = params.get("payload")?;
        let kind = payload.get("type")?.as_str()?;
        if !matches!(kind, "voice.status" | "voice.transcript" | "voice.partial") { return None; }
        let sid = payload.get("sessionId")?.as_str()?;
        if uuid::Uuid::parse_str(sid).is_err() { return None; }
        let event = json!({"type":kind, "sessionId":sid, "payload":payload.get("payload")?});
        return (serde_json::to_vec(&event).ok()?.len() <= 64_000).then_some(event);
    }

    if event_type == "plugin.assistant-voice-meter.level" {
        let level = params.get("payload")?.get("level")?.as_f64()?;
        return (0.0..=1.0).contains(&level).then(|| json!({"type":"voice.level", "payload":{"level":level}}));
    }

    if !matches!(
        event_type,
        "wake.detected" | "voice.transcript" | "voice.status" | "voice.partial"
    ) {
        return None;
    }
    let event = json!({
        "type": event_type,
        "sessionId": params.get("session_id").and_then(Value::as_str).unwrap_or(""),
        "payload": params.get("payload").cloned().unwrap_or(Value::Null),
    });
    (serde_json::to_vec(&event).ok()?.len() <= 64_000).then_some(event)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::TcpListener;
    use tokio_tungstenite::accept_async;

    #[tokio::test]
    async fn native_bot_chat_completion_flows_through_gateway_with_strict_provenance() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let (tx, mut received) = tokio::sync::mpsc::unbounded_channel();
        let peer = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut socket = accept_async(stream).await.unwrap();
            ready(&mut socket).await;
            while let Some(Ok(Message::Text(text))) = socket.next().await {
                let request: Value = serde_json::from_str(&text).unwrap();
                if request["method"] != "client.capabilities" { continue; }
                acknowledge_capabilities(&mut socket, &request).await;
                let payload = json!({"version":1,"deliveryId":format!("hermes-chat:{}", "a".repeat(64)),
                    "rowId":7,"sessionId":"companion:original","targetSessionId":"companion:compressed",
                    "noticeId":"bot_chat_result","text":"Hello!","chatResult":{"conversationId":"main-chat"}});
                for invalid in [json!({"chatResult":null}), json!({"rowId":0}), json!({"deliveryId":"hermes-chat:bad"})] {
                    let mut bad = payload.clone();
                    for (key, value) in invalid.as_object().unwrap() { bad[key] = value.clone(); }
                    socket.send(Message::Text(json!({"method":"event","params":{"type":"assistant.completion",
                        "session_id":"","payload":bad}}).to_string().into())).await.unwrap();
                }
                socket.send(Message::Text(json!({"method":"event","params":{"type":"assistant.completion",
                    "session_id":"","payload":payload}}).to_string().into())).await.unwrap();
                while socket.next().await.is_some() {}
                break;
            }
        });
        let client = GatewayClient::spawn(format!("ws://{address}"), Arc::new(move |event| {
            if event["type"] == "native.companion.completion" { let _ = tx.send(event); }
        }));
        let event = tokio::time::timeout(Duration::from_secs(5), received.recv()).await.unwrap().unwrap();
        assert_eq!(event["harnessEvent"]["payload"]["chatResult"]["conversationId"], "main-chat");
        assert_eq!(event["harnessEvent"]["text"], "Hello!");
        assert_eq!(event["harnessEvent"]["payload"]["rowId"], 7);
        client.stop();
        peer.await.unwrap();
        assert!(received.try_recv().is_err());
    }

    #[tokio::test]
    #[ignore = "requires ASSISTANT_NATIVE_HUMAN_FIXTURE from the real product-admission scenario"]
    async fn real_native_human_cursor_projects_only_its_original_reply() {
        let path = std::env::var("ASSISTANT_NATIVE_HUMAN_FIXTURE").expect("Explicit native human fixture required");
        let fixture: Value = serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
        let (sent, mut received) = mpsc::unbounded_channel();
        let client = GatewayClient::spawn(fixture["url"].as_str().unwrap().to_owned(),Arc::new(move |event| {let _=sent.send(event);}));
        client.observe_native_conversation(fixture["subscription"].clone()).await.unwrap();
        std::fs::write(fixture["readyFile"].as_str().unwrap(),b"Native observation attached").unwrap();
        let mut chunks = Vec::new();
        let mut offers = Vec::new();
        tokio::time::timeout(Duration::from_secs(90),async {
            while let Some(event) = received.recv().await {
                if event["type"] == "native.conversation.delta" {
                    assert_eq!(event["harnessEvent"]["requestId"],fixture["subscription"]["requestId"]);
                    assert_eq!(event["harnessEvent"]["sessionId"],format!("companion:{}",fixture["subscription"]["sessionId"].as_str().unwrap()));
                    chunks.push(event["harnessEvent"]["text"].as_str().unwrap().to_owned());
                }
                if event["type"] == "native.conversation.handoff" {
                    let projected = &event["harnessEvent"];
                    let turn = &projected["payload"]["turn"];
                    assert_eq!(projected["kind"], "background_turn");
                    assert_eq!(projected["requestId"], turn["requestId"]);
                    assert_eq!(projected["sessionId"], turn["sessionId"]);
                    assert_eq!(turn["sourceRunId"], fixture["subscription"]["requestId"]);
                    assert_eq!(turn["sourceConversationId"], fixture["subscription"]["conversationId"]);
                    assert_eq!(turn["goalDeliveryId"], fixture["subscription"]["deliveryId"]);
                    offers.push(turn.clone());
                }
                if event["type"] == "native.conversation.unavailable" { panic!("Real native observation became unavailable"); }
                if event["type"] == "native.conversation.changed" && event["change"] == "terminal" {
                    assert_eq!(event["subscription"]["deliveryId"],fixture["subscription"]["deliveryId"]);
                    return;
                }
            }
            panic!("Native gateway closed without an original-turn terminal signal");
        }).await.expect("Native human observation timed out; no task was repeated");
        assert!(!chunks.is_empty(),"No real native human deltas reached the Rust adapter");
        if fixture["expectedHandoff"] == true {
            assert!(!offers.is_empty(), "The native handoff did not reach the product");
            assert!(offers.iter().all(|offer| offer == &offers[0]), "Repeated native messaging changed the admitted task");
        } else {
            assert!(offers.is_empty(), "An ordinary reply unexpectedly offered work");
        }
        // Let the already queued next human turn run on the same native SID.
        // It must not become another reply for the completed original input.
        let until = Instant::now() + Duration::from_secs(5);
        while let Ok(Some(event)) = tokio::time::timeout_at(until,received.recv()).await {
            assert_ne!(event["type"],"native.conversation.delta","A later native turn was relabelled");
            assert_ne!(event["type"],"native.conversation.changed","Original completion was emitted twice");
        }
        std::fs::write(fixture["resultFile"].as_str().unwrap(),json!({"requestId":fixture["subscription"]["requestId"],
            "deliveryId":fixture["subscription"]["deliveryId"],"text":chunks.concat(),"oneTerminal":true,"offers":offers}).to_string()).unwrap();
        client.stop();
    }

    #[tokio::test]
    async fn native_human_replay_and_live_frames_keep_one_original_turn() {
        for failure in ["", "capability", "epoch", "truncated", "gap", "start", "owner", "timeout", "conflict"] {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let address = listener.local_addr().unwrap();
            let server = tokio::spawn(async move {
                let (stream, _) = listener.accept().await.unwrap();
                let mut socket = accept_async(stream).await.unwrap();
                socket.send(Message::Text(json!({"method":"event","params":{"type":"gateway.ready","payload":{"replay_epoch":"b".repeat(32)}}}).to_string().into())).await.unwrap();
                let mut first_resume = true;
                let mut answers_requests = false;
                while let Some(Ok(Message::Text(text))) = socket.next().await {
                    let request: Value = serde_json::from_str(&text).unwrap();
                    assert_ne!(request["id"], "srq-next-turn", "A completed read observer answered a following turn's question");
                    let result = match request["method"].as_str().unwrap_or("") {
                        "client.capabilities" => {
                            answers_requests = request["params"]["server_requests"] == true;
                            json!({"server_requests":if failure == "capability" {vec![]} else {vec!["clarify"]}})
                        }
                        "session.resume" => {
                            assert!(answers_requests, "An attached human observer must support Hermes' retained questions");
                            if failure == "timeout" && first_resume {
                                first_resume=false;
                                tokio::time::sleep(Duration::from_millis(150)).await;
                            }
                            assert_eq!(request["params"]["profile"], "assistant-companion");
                            assert_eq!(request["params"]["session_id"], "stored-human");
                            json!({"session_id":if failure == "owner" {"different-owner"} else {"live-human"}})
                        }
                        "session.events.since" => {
                            assert_eq!(request["params"]["last_seen"],9);
                            let frame = |seq, kind, payload| json!({"session_id":"live-human","seq":seq,"type":kind,"payload":payload});
                            // Live delivery overtakes its replay response. The
                            // native ring also contains seq 13: emit it once.
                            for event in [frame(13,"message.delta",json!({"text":if failure == "conflict" {"different overlapping event"} else {" after"}})),
                                frame(14,"message.complete",json!({"text":"uncommitted frame text","reasoning":"private terminal reasoning"})),
                                frame(15,"message.start",json!({})),frame(16,"message.delta",json!({"text":"foreign next turn"}))] {
                                socket.send(Message::Text(json!({"method":"event","params":event}).to_string().into())).await.unwrap();
                            }
                            let mut events = vec![frame(10,if failure == "start" {"message.delta"} else {"message.start"},json!({})),
                                frame(11,"thinking.delta",json!({"text":"private reasoning"})),
                                frame(12,"message.delta",json!({"text":"First"})),frame(13,"message.delta",json!({"text":" after"}))];
                            if failure == "gap" { events.remove(1); }
                            json!({"events":events,"epoch":if failure == "epoch" {"c".repeat(32)} else {"b".repeat(32)},"truncated":failure == "truncated"})
                        }
                        _ => panic!("Observation must not submit a native prompt: {}",request["method"]),
                    };
                    socket.send(Message::Text(json!({"jsonrpc":"2.0","id":request["id"],"result":result}).to_string().into())).await.unwrap();
                    if failure.is_empty() && request["method"] == "session.events.since" {
                        // A next input can ask before its new admission cursor
                        // reaches this observer. Only its native owner may answer.
                        socket.send(Message::Text(json!({"jsonrpc":"2.0","id":"srq-next-turn","method":"clarify",
                            "params":{"session_id":"live-human","question":"Next turn question"}}).to_string().into())).await.unwrap();
                    }
                }
            });
            let (sent, mut received) = mpsc::unbounded_channel();
            let mut client = GatewayClient::spawn_with_timeout(format!("ws://{address}"),Arc::new(move |event| {let _=sent.send(event);}),
                if failure == "timeout" {Duration::from_millis(60)} else {REQUEST_TIMEOUT});
            let binding = json!({"version":1,"status":"claimed","profileId":"assistant-companion","deliveryId":"a".repeat(64),
                "requestId":"original-human","conversationId":"original-conversation","sessionId":"stored-human","liveSessionId":"live-human",
                "streamCursor":{"version":1,"liveSessionId":"live-human","epoch":"b".repeat(32),"afterSequence":9,"observedThroughSequence":12}});
            if failure == "timeout" {
                assert!(client.observe_native_conversation(binding.clone()).await.is_err());
                tokio::time::sleep(Duration::from_millis(200)).await;
                client.request_timeout=Duration::from_secs(1);
            }
            let observed = client.observe_native_conversation(binding).await;
            let succeeds=failure.is_empty() || failure == "timeout";
            assert_eq!(observed.is_ok(),succeeds,"{failure}: {observed:?}");
            let mut chunks = Vec::new(); let mut terminals=0;
            while let Ok(event) = received.try_recv() {
                if event["type"] == "native.conversation.delta" {
                    assert_eq!(event["harnessEvent"]["requestId"],"original-human");
                    assert_eq!(event["harnessEvent"]["sessionId"],"companion:stored-human");
                    chunks.push(event["harnessEvent"]["text"].as_str().unwrap().to_owned());
                }
                if event["type"] == "native.conversation.changed" { terminals+=1; }
            }
            assert_eq!(chunks,if succeeds {vec!["First".to_string()," after".to_string()]} else {vec![]},"{failure}");
            assert_eq!(terminals,usize::from(succeeds),"{failure}");
            client.stop();
            tokio::time::timeout(Duration::from_secs(2),server).await.unwrap().unwrap();
        }
    }

    #[test]
    fn native_work_approval_offers_exactly_the_choices_hermes_offered() {
        let owned = HashMap::from([("live-work".to_string(), work_subscription())]);
        let offered = |choices: &[&str]| {
            let frame = json!({"id":"srq-0123456789ab","method":"approval","params":{"session_id":"live-work",
                "tool_name":"execute_code","command":"print(1)","choices":choices}});
            native_work_approval(&frame, &owned).unwrap()["harnessEvent"]["payload"]["event"]["params"]["options"]
                .as_array().unwrap().iter().map(|option| option["optionId"].as_str().unwrap().to_string()).collect::<Vec<_>>()
        };
        assert_eq!(offered(&["once", "session", "always", "deny"]),
            ["allow_once", "allow_session", "allow_always", "deny_once"]);
        assert_eq!(offered(&["once", "deny"]), ["allow_once", "deny_once"]);
    }

    #[test]
    fn projects_only_bounded_voice_and_wake_events() {
        let detected = json!({"jsonrpc":"2.0","method":"event","params":{"type":"wake.detected","session_id":"s1","payload":{"phrase":"hey hermes","start_new_session":true}}});
        assert_eq!(
            safe_gateway_event(&detected).unwrap()["type"],
            "wake.detected"
        );
        assert!(safe_gateway_event(
            &json!({"method":"event","params":{"type":"tool.complete","payload":{}}})
        )
        .is_none());
        assert!(safe_gateway_event(&json!({"method":"event","params":{"type":"voice.transcript","payload":{"text":"x".repeat(64_001)}}})).is_none());
        let partial = safe_gateway_event(&json!({"method":"event","params":{"type":"assistant.voice","payload":{"sessionId":"00000000-0000-4000-8000-000000000001","type":"voice.partial","payload":{"text":"book a table"}}}})).unwrap();
        assert_eq!(partial, json!({"type":"voice.partial","sessionId":"00000000-0000-4000-8000-000000000001","payload":{"text":"book a table"}}));
        let top_partial = safe_gateway_event(&json!({"method":"event","params":{"type":"voice.partial","session_id":"s1","payload":{"text":"hello"}}})).unwrap();
        assert_eq!(top_partial["type"], "voice.partial");
        assert_eq!(top_partial["payload"]["text"], "hello");
        let level = |value: Value| safe_gateway_event(&json!({"method":"event","params":{
            "type":"plugin.assistant-voice-meter.level","session_id":"","payload":{"level":value,"extra":"excluded"}}}));
        assert_eq!(level(json!(0.42)).unwrap(), json!({"type":"voice.level","payload":{"level":0.42}}));
        for invalid in [json!(-0.1), json!(1.5), json!("loud"), Value::Null] {
            assert!(level(invalid).is_none());
        }
    }

    #[test]
    fn conversation_notices_carry_only_hermes_counts_and_its_review_line() {
        let subscription = json!({"requestId":"run-1","sessionId":"companion-session"});
        let notice = |kind: &str, payload: Value| conversation_notice(&json!({"type":kind,"payload":payload}), &subscription);
        let compaction = notice("plugin.assistant-native-conversation.compaction",
            json!({"kind":"summarize","reason":"pre_api","beforeTokens":182_000,"afterTokens":41_000,"summary":"secret"})).unwrap();
        assert_eq!(compaction, json!({"type":"native.conversation.notice","harnessEvent":{"kind":"turn_notice",
            "requestId":"run-1","sessionId":"companion:companion-session","payload":{"notice":"compaction","kind":"summarize",
            "reason":"pre_api","beforeTokens":182_000,"afterTokens":41_000}}}));
        let odd = notice("plugin.assistant-native-conversation.compaction",
            json!({"kind":"Summarize <b>","reason":7,"beforeTokens":-1,"afterTokens":"41"})).unwrap();
        assert_eq!(odd["harnessEvent"]["payload"], json!({"notice":"compaction","kind":null,"reason":null,
            "beforeTokens":null,"afterTokens":null}));
        let memory = notice("review.summary", json!({"text":"  💾 Memory updated  "})).unwrap();
        assert_eq!(memory["harnessEvent"]["payload"], json!({"notice":"memory","text":"💾 Memory updated"}));
        assert!(notice("review.summary", json!({"text":"x".repeat(513)})).is_none());
        assert!(notice("review.summary", json!({"text":"  "})).is_none());
        assert!(notice("plugin.other.compaction", json!({})).is_none());
        assert!(notice("session.usage", json!({"compression_count":3})).is_none());
    }

    #[test]
    fn gateway_errors_are_bounded() {
        assert_eq!(
            gateway_result(&json!({"result":{"enabled":true}})).unwrap()["enabled"],
            true
        );
        assert_eq!(
            gateway_result(&json!({"error":{"message":"x".repeat(600)}}))
                .unwrap_err()
                .len(),
            512
        );
    }

    #[tokio::test]
    async fn one_gateway_connection_carries_rpc_and_voice_events() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut socket = accept_async(stream).await.unwrap();
            socket.send(Message::Text(json!({"jsonrpc":"2.0","method":"event","params":{"type":"gateway.ready","payload":{}}}).to_string().into())).await.unwrap();
            while let Some(Ok(Message::Text(text))) = socket.next().await {
                let request: Value = serde_json::from_str(&text).unwrap();
                match request.get("method").and_then(Value::as_str).unwrap() {
                    "client.capabilities" => {
                        assert_eq!(request["params"]["server_requests"], false);
                        socket.send(Message::Text(json!({"jsonrpc":"2.0","id":request["id"],"result":{"server_requests":[]}}).to_string().into())).await.unwrap();
                    }
                    "voice.toggle" => {
                        assert_eq!(request["params"]["action"], "status");
                        socket.send(Message::Text(json!({"jsonrpc":"2.0","id":request["id"],"result":{"enabled":true}}).to_string().into())).await.unwrap();
                        socket.send(Message::Text(json!({"jsonrpc":"2.0","method":"event","params":{"type":"voice.transcript","session_id":"s1","payload":{"text":"hello"}}}).to_string().into())).await.unwrap();
                        break;
                    }
                    method => panic!("unexpected gateway method: {method}"),
                }
            }
        });
        let (events, mut received) = mpsc::unbounded_channel();
        let client = GatewayClient::spawn(
            format!("ws://{address}/api/ws?token=test"),
            Arc::new(move |event| {
                let _ = events.send(event);
            }),
        );
        let status = client
            .call("voice.toggle".into(), json!({"action":"status"}))
            .await
            .unwrap();
        assert_eq!(status["enabled"], true);
        let connected = tokio::time::timeout(Duration::from_secs(2), received.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(connected["type"], "gateway.connected");
        let transcript = tokio::time::timeout(Duration::from_secs(2), received.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(transcript["type"], "voice.transcript");
        assert_eq!(transcript["payload"]["text"], "hello");
        server.await.unwrap();
    }

    fn work_subscription() -> Value {
        json!({"version":1,"liveSessionId":"live-work","sessionId":"stored-work","deliveryId":"a".repeat(64),
            "turn":{"version":1,"role":"worker","phase":"started","sessionId":"task:t_01234567:1",
                "deliveryId":"a".repeat(64),"requestId":format!("bot:{}", "a".repeat(64)),
                "sourceSessionId":"companion:relationship","sourceConversationId":"chat","sourceRunId":"original-run",
                "brief":"Authorized verification","nativeTaskId":"t_01234567","nativeRunId":1,
                "profileId":"default","goalDeliveryId":"b".repeat(32)}})
    }

    #[test]
    fn stock_goal_result_requires_its_own_native_session_binding() {
        let mut subscription = work_subscription();
        let turn = subscription["turn"].as_object_mut().unwrap();
        turn.remove("nativeTaskId");
        turn.remove("nativeRunId");
        turn.insert("sessionId".into(), json!("goal:stored-work"));
        turn.insert("nativeGoal".into(), json!({"version":1,"sessionId":"stored-work","createdAt":1791550000.125}));
        let result = json!({"version":1,"deliveryId":"a".repeat(64),"sessionId":"stored-work",
            "nativeGoal":subscription["turn"]["nativeGoal"],"profileId":"default",
            "status":"completed","reply":"Verified goal result","resultMessageId":5,
            "nativeGoalStatus":"done","nativeGoalTurns":1,"goalMaxTurns":20});
        let completed = native_work_result(&subscription, &result).expect("A stock native goal needs no Kanban claim");
        assert_eq!(completed["sessionId"], "goal:stored-work");
        assert_eq!(completed["payload"]["turn"]["nativeGoal"], result["nativeGoal"]);
        let mut specialist = subscription.clone();
        specialist["turn"]["profileId"] = json!("research-paper-review");
        let mut specialist_result = result.clone();
        specialist_result["profileId"] = json!("research-paper-review");
        assert!(native_work_result(&specialist, &specialist_result).is_some());
        assert!(native_work_result(&specialist, &result).is_none(), "A different profile cannot finish this goal");
        for invalid in ["assistant-companion", "../research", "Research", "", "research/papers"] {
            specialist["turn"]["profileId"] = json!(invalid);
            assert!(native_work_session(&specialist).is_err());
        }

        let mut unknown = result.clone();
        unknown["status"] = json!("unknown");
        unknown["inferenceStarted"] = json!(true);
        for field in ["reply", "resultMessageId", "nativeGoalStatus", "nativeGoalTurns"] {
            unknown.as_object_mut().unwrap().remove(field);
        }
        let interrupted = native_work_result(&subscription, &unknown)
            .expect("An admitted goal with an unknown outcome must retire running presentation without success");
        assert_eq!(interrupted["payload"]["turn"]["status"], "ambiguous");
        assert_eq!(interrupted["payload"]["turn"]["text"], "");
        unknown["inferenceStarted"] = json!(false);
        assert!(native_work_result(&subscription, &unknown).is_none());
        let mut paused = result.clone();
        paused["status"] = json!("paused");
        paused["nativeGoalStatus"] = json!("paused");
        paused["nativeGoalPauseReason"] = json!("turn budget exhausted (20/20)");
        paused["nativeGoalTurns"] = json!(20);
        let interrupted = native_work_result(&subscription, &paused)
            .expect("A native paused goal must finish observation without claiming success");
        assert_eq!(interrupted["payload"]["turn"]["status"], "paused");
        assert_eq!(interrupted["payload"]["turn"]["text"], "");
        assert!(interrupted["payload"]["turn"]["error"].as_str().unwrap().contains("20/20"));
        for (field, value) in [("nativeGoalStatus", json!("active")),
            ("nativeGoalPauseReason", json!("")), ("nativeGoalTurns", json!(21))] {
            let mut invalid = paused.clone();
            invalid[field] = value;
            assert!(native_work_result(&subscription, &invalid).is_none());
        }
        let mut task_pause = paused.clone();
        task_pause.as_object_mut().unwrap().remove("nativeGoal");
        task_pause["nativeTaskId"] = json!("t_01234567");
        task_pause["nativeRunId"] = json!(1);
        assert!(native_work_result(&work_subscription(), &task_pause).is_none());
        for (field, value) in [("sessionId", json!("another-session")), ("createdAt", json!(1791550001.125)),
            ("version", json!(2))] {
            let mut foreign = result.clone();
            foreign["nativeGoal"][field] = value;
            assert!(native_work_result(&subscription, &foreign).is_none());
        }
        let mut mixed = result.clone();
        mixed["nativeTaskId"] = json!("t_01234567");
        mixed["nativeRunId"] = json!(1);
        assert!(native_work_result(&subscription, &mixed).is_none());
        for (field, value) in [("sessionId", json!("foreign-session")), ("createdAt", json!(0)),
            ("createdAt", json!("1791550000.125"))] {
            let mut foreign = subscription.clone();
            foreign["turn"]["nativeGoal"][field] = value;
            assert!(native_work_result(&foreign, &result).is_none());
        }
        let mut foreign = subscription.clone();
        foreign["sessionId"] = json!("another-stored-session");
        let mut matching_result = result.clone();
        matching_result["sessionId"] = foreign["sessionId"].clone();
        assert!(native_work_result(&foreign, &matching_result).is_none());
    }

    #[tokio::test]
    async fn native_work_subscription_replays_owned_approvals_and_refuses_other_questions() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let (retired, retirement) = oneshot::channel();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut socket = accept_async(stream).await.unwrap();
            ready(&mut socket).await;
            let approval = json!({"jsonrpc":"2.0","id":"srq-0123456789ab","method":"approval",
                "params":{"session_id":"live-work","request_id":"actual-approval","tool_name":"computer_use",
                    "command":"click Verification button","description":"Requested click",
                    "choices":["once","session","always","deny"],"private":"excluded"}});
            let mut refused = Vec::new();
            while let Some(Ok(Message::Text(text))) = socket.next().await {
                let request: Value = serde_json::from_str(&text).unwrap();
                if request.get("error").is_some() {
                    refused.push(request["id"].as_str().unwrap().to_owned());
                    if refused.len() == 3 { break; }
                    continue;
                }
                match request["method"].as_str().unwrap() {
                    "client.capabilities" => {
                        socket.send(Message::Text(json!({"jsonrpc":"2.0","id":request["id"],
                            "result":{"server_requests":["approval","sudo"]}}).to_string().into())).await.unwrap();
                    }
                    "session.resume" => {
                        assert_eq!(request["params"]["session_id"], "stored-work");
                        assert_eq!(request["params"]["defer_history"], true);
                        let mut foreign = approval.clone(); foreign["params"]["session_id"] = json!("foreign-session");
                        socket.send(Message::Text(json!({"jsonrpc":"2.0","id":request["id"],
                            "result":{"session_id":"live-work","open_requests":[approval,foreign]}}).to_string().into())).await.unwrap();
                        socket.send(Message::Text(foreign.to_string().into())).await.unwrap();
                        for (kind, sid, payload) in [
                            ("tool.start", "foreign-session", json!({"tool_id":"foreign-tool","name":"web_search"})),
                            ("tool.start", "live-work", json!({"tool_id":"search-1","name":"web_search","context":"Gaussian splatting papers","args":{"secret":"excluded"}})),
                            ("tool.complete", "live-work", json!({"tool_id":"search-1","name":"web_search","summary":"Did 3 searches","result":{"secret":"excluded"}})),
                        ] {
                            socket.send(Message::Text(json!({"jsonrpc":"2.0","method":"event",
                                "params":{"type":kind,"session_id":sid,"payload":payload}}).to_string().into())).await.unwrap();
                        }
                        for (kind, sid) in [("message.complete", "live-work"), ("session.info", "foreign-session"), ("session.info", "live-work")] {
                            socket.send(Message::Text(json!({"jsonrpc":"2.0","method":"event",
                                "params":{"type":kind,"session_id":sid,"payload":{"text":"An intermediate reply"}}}).to_string().into())).await.unwrap();
                        }
                        socket.send(Message::Text(json!({"jsonrpc":"2.0","id":"srq-0123456789bc","method":"sudo",
                            "params":{"session_id":"live-work","secret":"excluded"}}).to_string().into())).await.unwrap();
                    }
                    "ping" => {
                        socket.send(Message::Text(json!({"jsonrpc":"2.0","id":request["id"],"result":{"pong":true}}).to_string().into())).await.unwrap();
                        socket.send(Message::Text(approval.to_string().into())).await.unwrap();
                    }
                    other => panic!("Observation submitted an unexpected action: {other}"),
                }
            }
            retired.send(refused).unwrap();
        });
        let (events, mut received) = mpsc::unbounded_channel();
        let client = GatewayClient::spawn(format!("ws://{address}"), Arc::new(move |event| { let _ = events.send(event); }));
        client.observe_native_work(work_subscription()).await.unwrap();
        assert_eq!(received.recv().await.unwrap()["type"], "gateway.connected");
        let approval = received.recv().await.unwrap();
        let permission = &approval["harnessEvent"]["payload"]["event"];
        assert_eq!(permission["id"], format!("hermes-native-work-v1:{}:srq-0123456789ab", "a".repeat(64)));
        assert_eq!(permission["params"]["toolCall"]["title"], "computer_use");
        assert_eq!(permission["params"]["toolCall"]["rawInput"]["command"], "click Verification button");
        assert_eq!(permission["params"]["options"].as_array().unwrap().iter().map(|v| v["optionId"].as_str().unwrap()).collect::<Vec<_>>(), vec!["allow_once","deny_once"]);
        assert!(!approval.to_string().contains("excluded"));
        for (status, summary) in [("in_progress", "Gaussian splatting papers"), ("completed", "Did 3 searches")] {
            let activity = tokio::time::timeout(Duration::from_secs(2), received.recv()).await.unwrap().unwrap();
            assert_eq!(activity["type"], "native.work.activity");
            assert_eq!(activity["harnessEvent"]["sessionId"], "task:t_01234567:1");
            assert_eq!(activity["harnessEvent"]["payload"]["turn"], work_subscription()["turn"]);
            let tool = &activity["harnessEvent"]["payload"]["event"];
            assert_eq!(tool["toolCallId"], "search-1");
            assert_eq!(tool["name"], "web_search");
            assert_eq!(tool["status"], status);
            assert_eq!(tool["summary"], summary);
            assert!(!activity.to_string().contains("excluded"));
        }
        let changed = tokio::time::timeout(Duration::from_secs(2), received.recv()).await.unwrap().unwrap();
        assert_eq!(changed["type"], "native.work.changed");
        assert_eq!(changed["subscription"], work_subscription());
        assert!(changed.get("payload").is_none());
        let result = json!({"version":1,"deliveryId":"a".repeat(64),"sessionId":"stored-work",
            "nativeTaskId":"t_01234567","nativeRunId":1,"profileId":"default",
            "status":"completed","reply":"Verified result","resultMessageId":5,
            "nativeGoalStatus":"done","nativeGoalTurns":1,"goalMaxTurns":20});
        let completed = native_work_result(&changed["subscription"], &result).unwrap();
        assert_eq!(completed["sessionId"], "task:t_01234567:1");
        assert_eq!(completed["payload"]["turn"]["sessionId"], "task:t_01234567:1");
        for session in ["stored-work", "task:t_01234567:2", "task:t_abcdef01:1"] {
            let mut foreign = changed["subscription"].clone();
            foreign["turn"]["sessionId"] = json!(session);
            assert!(native_work_result(&foreign, &result).is_none());
        }
        assert_eq!(completed["payload"]["turn"]["phase"], "finished");
        assert_eq!(completed["payload"]["turn"]["text"], "Verified result");
        for status in ["running", "ready_to_finish", "unknown", "paused"] {
            let mut unfinished = result.clone(); unfinished["status"] = json!(status);
            assert!(native_work_result(&changed["subscription"], &unfinished).is_none());
        }
        for (field, value) in [("nativeRunId", json!(2)), ("deliveryId", json!("c".repeat(64))),
            ("sessionId", json!("foreign-session")), ("resultMessageId", json!(0)), ("nativeGoalStatus", json!("active"))] {
            let mut foreign = result.clone(); foreign[field] = value;
            assert!(native_work_result(&changed["subscription"], &foreign).is_none());
        }
        client.stop_observing_work("a".repeat(64)).await.unwrap();
        client.call("ping".into(), json!({})).await.unwrap();
        assert_eq!(tokio::time::timeout(Duration::from_secs(2), retirement).await.unwrap().unwrap(),
            vec!["srq-0123456789ab","srq-0123456789bc","srq-0123456789ab"]);
        client.stop(); server.await.unwrap();
        while let Ok(event) = received.try_recv() { assert_ne!(event["type"], "native.work.approval"); }
    }

    #[tokio::test]
    async fn concurrent_terminal_reads_retire_only_the_exact_observation_once() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut socket = accept_async(stream).await.unwrap();
            socket.send(Message::Text(json!({"jsonrpc":"2.0","method":"event",
                "params":{"type":"gateway.ready","payload":{}}}).to_string().into())).await.unwrap();
            while let Some(Ok(Message::Text(text))) = socket.next().await {
                let request: Value = serde_json::from_str(&text).unwrap();
                let result = match request["method"].as_str().unwrap() {
                    "client.capabilities" => json!({"server_requests":["approval"]}),
                    "session.resume" => json!({"session_id":"live-work","open_requests":[]}),
                    other => panic!("Observation retirement sent an unexpected action: {other}"),
                };
                socket.send(Message::Text(json!({"jsonrpc":"2.0","id":request["id"],"result":result})
                    .to_string().into())).await.unwrap();
            }
        });
        let client = GatewayClient::spawn(format!("ws://{address}"), Arc::new(|_| {}));
        client.observe_native_work(work_subscription()).await.unwrap();
        let mut recovered = work_subscription();
        recovered["turn"]["recovery"] = json!("native_delivery_v1");
        client.observe_native_work(recovered.clone()).await.unwrap();
        let mut changed_owner = recovered.clone();
        changed_owner["turn"]["sourceRunId"] = json!("another-human-run");
        assert!(client.observe_native_work(changed_owner).await.is_err());
        let mut foreign = work_subscription();
        foreign["sessionId"] = json!("another-stored-session");
        assert!(!client.finish_observing_work(foreign).await.unwrap());
        let (first, second) = tokio::join!(
            client.finish_observing_work(recovered.clone()),
            client.finish_observing_work(recovered.clone()),
        );
        assert_eq!(usize::from(first.unwrap()) + usize::from(second.unwrap()), 1);
        assert!(!client.finish_observing_work(recovered).await.unwrap());
        client.stop();
        server.await.unwrap();
    }

    #[tokio::test]
    #[ignore = "requires ASSISTANT_NATIVE_GATEWAY_FIXTURE from the live native work fixture"]
    async fn real_native_work_approval_reaches_product_transport() {
        use std::fs;
        let path = std::path::PathBuf::from(std::env::var("ASSISTANT_NATIVE_GATEWAY_FIXTURE").unwrap());
        let fixture: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        let subscription = fixture["subscription"].clone();
        let url = fixture["url"].as_str().unwrap();
        let parsed = reqwest::Url::parse(url).unwrap();
        assert_eq!(parsed.scheme(), "ws"); assert_eq!(parsed.host_str(), Some("127.0.0.1"));
        let root = path.parent().unwrap();
        let (events, mut received) = mpsc::unbounded_channel();
        let client = GatewayClient::spawn(url.to_owned(), Arc::new(move |event| { let _ = events.send(event); }));
        client.observe_native_work(subscription.clone()).await.unwrap();
        fs::write(root.join("native-gateway-ready.json"), "{\"subscribedWithoutInference\":true}").unwrap();
        let approval = tokio::time::timeout(Duration::from_secs(120), async {
            loop {
                let event = received.recv().await.expect("Native observation ended before its question");
                if event["type"] == "native.work.approval" { break event; }
                assert!(matches!(event["type"].as_str(), Some("gateway.connected" | "native.work.changed")));
            }
        }).await.unwrap();
        let event = &approval["harnessEvent"];
        assert_eq!(event["sessionId"], subscription["turn"]["sessionId"]);
        assert_ne!(event["sessionId"], subscription["sessionId"]);
        assert_eq!(event["requestId"], subscription["turn"]["requestId"]);
        let permission = &event["payload"]["event"];
        assert_eq!(permission["params"]["nativeWorkDeliveryId"], subscription["deliveryId"]);
        fs::write(root.join("native-gateway-result.json"), serde_json::to_vec_pretty(&json!({
            "passed":true,"readOnlyObservation":true,"productEvent":event,"permission":permission
        })).unwrap()).unwrap();
        let mut completed = tokio::time::timeout(Duration::from_secs(300), async {
            let mut endpoint = parsed.clone(); endpoint.set_scheme("http").unwrap();
            let token = endpoint.query_pairs().find(|(key, _)| key == "token").unwrap().1.into_owned();
            endpoint.set_path("/api/plugins/assistant-native-conversation/work"); endpoint.set_query(None);
            let http = reqwest::Client::builder().timeout(Duration::from_secs(10)).build().unwrap();
            loop {
                let event = received.recv().await.expect("Native observation ended before its result");
                if event["type"] != "native.work.changed" { continue; }
                let result: Value = http.post(endpoint.clone()).bearer_auth(&token)
                    .json(&json!({"version":1,"operation":"read","deliveryId":subscription["deliveryId"]}))
                    .send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
                if let Some(projected) = native_work_result(&subscription, &result) { break (projected, result); }
            }
        }).await.unwrap();
        assert_eq!(completed.0["payload"]["turn"]["status"], fixture.get("expectedStatus").and_then(Value::as_str).unwrap_or("settled"));
        if fixture["expectedReports"] == true {
            let mut endpoint = parsed.clone(); endpoint.set_scheme("http").unwrap();
            let token = endpoint.query_pairs().find(|(key, _)| key == "token").unwrap().1.into_owned();
            endpoint.set_path("/api/plugins/assistant-native-conversation/work"); endpoint.set_query(None);
            let http = reqwest::Client::new();
            crate::hermes_reports::attach_native_reports(&mut completed.0, &completed.1,
                http.post(endpoint).bearer_auth(token), &root.join("native-report-assets")).await.unwrap();
            assert_eq!(completed.0["payload"]["event"]["resultReports"].as_array().unwrap().len(), 1);
        }
        fs::write(root.join("native-gateway-completion.json"), serde_json::to_vec_pretty(&json!({
            "passed":true,"productEvent":completed.0,"nativeResult":completed.1
        })).unwrap()).unwrap();
        if fixture["expectedCompanionResult"] == true {
            let continuation = tokio::time::timeout(Duration::from_secs(120), async {
                loop {
                    let event = received.recv().await.expect("Native observation ended before companion result");
                    if event["type"] == "native.companion.completion" { break event; }
                }
            }).await.unwrap();
            let result = &continuation["harnessEvent"]["payload"];
            assert_eq!(result["workerResult"]["deliveryId"], subscription["deliveryId"]);
            for field in ["sourceSessionId", "sourceConversationId", "sourceRunId"] {
                assert_eq!(result["workerResult"][field], subscription["turn"][field]);
            }
            assert_eq!(result["workerResult"]["taskConversationId"], subscription["turn"]["conversationId"]);
            assert_eq!(result["workerResult"]["taskRunId"], subscription["turn"]["runId"]);
            fs::write(root.join("native-gateway-companion-completion.json"), serde_json::to_vec_pretty(&json!({
                "passed":true,"event":continuation
            })).unwrap()).unwrap();
        }
        client.stop();
    }

    fn quiet_events() -> EventHandler {
        Arc::new(|_| {})
    }

    async fn ready(socket: &mut WebSocketStream<tokio::net::TcpStream>) {
        socket.send(Message::Text(json!({"jsonrpc":"2.0","method":"event","params":{"type":"gateway.ready","payload":{}}}).to_string().into())).await.unwrap();
    }

    async fn acknowledge_capabilities(
        socket: &mut WebSocketStream<tokio::net::TcpStream>,
        request: &Value,
    ) {
        assert_eq!(request["params"]["server_requests"], false);
        socket
            .send(Message::Text(
                json!({"jsonrpc":"2.0","id":request["id"],"result":{"server_requests":[]}})
                    .to_string()
                    .into(),
            ))
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn timed_out_and_abandoned_calls_never_dispatch_after_ready() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let (accepted, connection) = oneshot::channel();
        let (release, start) = oneshot::channel();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut socket = accept_async(stream).await.unwrap();
            let _ = accepted.send(());
            // Even an authenticated socket must not receive commands before
            // Hermes says its handlers are ready.
            assert!(
                tokio::time::timeout(Duration::from_millis(60), socket.next())
                    .await
                    .is_err()
            );
            start.await.unwrap();
            ready(&mut socket).await;
            while let Some(Ok(Message::Text(text))) = socket.next().await {
                let request: Value = serde_json::from_str(&text).unwrap();
                if request["method"] == "client.capabilities" {
                    acknowledge_capabilities(&mut socket, &request).await;
                    continue;
                }
                assert_eq!(request["method"], "fresh");
                socket
                    .send(Message::Text(
                        json!({"jsonrpc":"2.0","id":request["id"],"result":{"fresh":true}})
                            .to_string()
                            .into(),
                    ))
                    .await
                    .unwrap();
                break;
            }
        });
        let client = GatewayClient::spawn_with_timeout(
            format!("ws://{address}"),
            quiet_events(),
            Duration::from_millis(150),
        );
        connection.await.unwrap();
        let abandoned_client = client.clone();
        let abandoned =
            tokio::spawn(async move { abandoned_client.call("abandoned".into(), json!({})).await });
        tokio::task::yield_now().await;
        abandoned.abort();
        let _ = abandoned.await;
        assert!(client
            .call("expired".into(), json!({}))
            .await
            .unwrap_err()
            .contains("timed out"));
        release.send(()).unwrap();
        assert_eq!(
            client.call("fresh".into(), json!({})).await.unwrap()["fresh"],
            true
        );
        server.await.unwrap();
    }

    #[tokio::test]
    async fn stop_bypasses_full_queue_while_waiting_for_ready() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let (accepted, connection) = oneshot::channel();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut socket = accept_async(stream).await.unwrap();
            let _ = accepted.send(());
            // Client shutdown must drop the socket without waiting for ready.
            let next = tokio::time::timeout(Duration::from_secs(1), socket.next())
                .await
                .expect("socket did not close");
            assert!(!matches!(next, Some(Ok(Message::Text(_)))));
        });
        let client = GatewayClient::spawn(format!("ws://{address}"), quiet_events());
        connection.await.unwrap();
        let mut calls = Vec::new();
        for _ in 0..40 {
            let caller = client.clone();
            calls.push(tokio::spawn(async move {
                caller.call("not-ready".into(), json!({})).await
            }));
        }
        tokio::task::yield_now().await;
        assert_eq!(
            client.commands.capacity(),
            0,
            "test must saturate admission queue"
        );
        client.stop();
        assert!(client.is_closed());
        for call in calls {
            assert!(tokio::time::timeout(Duration::from_secs(1), call)
                .await
                .unwrap()
                .unwrap()
                .is_err());
        }
        server.await.unwrap();
    }

    #[tokio::test]
    async fn unanswered_calls_are_bounded_and_stop_settles_them() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut socket = accept_async(stream).await.unwrap();
            ready(&mut socket).await;
            let mut dispatched = 0;
            while let Some(Ok(Message::Text(text))) = socket.next().await {
                let request: Value = serde_json::from_str(&text).unwrap();
                if request["method"] == "client.capabilities" {
                    acknowledge_capabilities(&mut socket, &request).await;
                    continue;
                }
                dispatched += 1;
                assert!(dispatched <= MAX_PENDING);
            }
            dispatched
        });
        let client = GatewayClient::spawn(format!("ws://{address}"), quiet_events());
        let (results, mut received) = mpsc::unbounded_channel();
        let mut calls = Vec::new();
        for _ in 0..MAX_PENDING + 2 {
            let caller = client.clone();
            let results = results.clone();
            calls.push(tokio::spawn(async move {
                let _ = results.send(caller.call("blocked".into(), json!({})).await);
            }));
        }
        for _ in 0..2 {
            let result = tokio::time::timeout(Duration::from_secs(2), received.recv())
                .await
                .unwrap()
                .unwrap();
            assert!(result.unwrap_err().contains("capacity"));
        }
        client.stop();
        for call in calls {
            tokio::time::timeout(Duration::from_secs(1), call)
                .await
                .unwrap()
                .unwrap();
        }
        assert_eq!(server.await.unwrap(), MAX_PENDING);
    }

    #[tokio::test]
    async fn failed_capability_handshake_never_dispatches_an_action() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut socket = accept_async(stream).await.unwrap();
            ready(&mut socket).await;
            let request = socket.next().await.unwrap().unwrap().into_text().unwrap();
            let request: Value = serde_json::from_str(&request).unwrap();
            assert_eq!(request["method"], "client.capabilities");
            socket.send(Message::Text(json!({"jsonrpc":"2.0","id":request["id"],"error":{"code":-32601,"message":"not supported"}}).to_string().into())).await.unwrap();
            let next = tokio::time::timeout(Duration::from_secs(1), socket.next())
                .await
                .unwrap();
            assert!(!matches!(next, Some(Ok(Message::Text(_)))));
        });
        let client = GatewayClient::spawn(format!("ws://{address}"), quiet_events());
        assert!(client
            .call("voice.toggle".into(), json!({"action":"on"}))
            .await
            .is_err());
        assert!(client.is_closed());
        server.await.unwrap();
    }

    #[tokio::test]
    #[ignore = "requires ASSISTANT_TEST_HERMES_EXECUTABLE; launches an isolated official Hermes server"]
    async fn real_release_gateway_status_and_profile_scope() {
        use std::{
            fs,
            process::{Child, Command, Stdio},
        };
        struct OwnedServer(Child);
        impl Drop for OwnedServer {
            fn drop(&mut self) {
                let _ = self.0.kill();
                let _ = self.0.wait();
            }
        }
        let executable =
            std::path::PathBuf::from(std::env::var("ASSISTANT_TEST_HERMES_EXECUTABLE").unwrap())
                .canonicalize()
                .unwrap();
        let root = tempfile::Builder::new()
            .prefix("assistant-native-gateway-")
            .tempdir()
            .unwrap()
            .keep();
        let home = root.join("hermes-home");
        fs::create_dir_all(&home).unwrap();
        // No model, secrets, MCP processes, lazy dependency installation, mic
        // recording or detector arming. Raw toggle calls test process scoping.
        fs::write(home.join("config.yaml"), "wake_word:\n  enabled: false\n  provider: sherpa\n  capture: local\nstt:\n  enabled: false\n").unwrap();
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        drop(listener);
        let token = format!("test-{}", uuid::Uuid::new_v4());
        let log = fs::File::create(root.join("server.log")).unwrap();
        let mut server = OwnedServer(
            crate::hidden_process::command(executable)
                .args([
                    "serve",
                    "--host",
                    "127.0.0.1",
                    "--port",
                    &address.port().to_string(),
                    "--skip-build",
                ])
                .env_clear()
                .env("PATH", std::env::var("PATH").unwrap_or_default())
                .env("HOME", &root)
                .env("TMPDIR", &root)
                .env("LANG", "en_US.UTF-8")
                .env("HERMES_HOME", &home)
                .env("HERMES_DASHBOARD_SESSION_TOKEN", &token)
                .env("HERMES_VOICE", "0")
                .env("HERMES_VOICE_TTS", "0")
                .env("HERMES_DISABLE_LAZY_INSTALLS", "1")
                .current_dir(&root)
                .stdin(Stdio::null())
                .stdout(log.try_clone().unwrap())
                .stderr(log)
                .spawn()
                .unwrap(),
        );
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(2))
            .build()
            .unwrap();
        let base = format!("http://{address}");
        let started = Instant::now();
        loop {
            assert!(
                server.0.try_wait().unwrap().is_none(),
                "Hermes exited; inspect {}",
                root.display()
            );
            if http
                .get(format!("{base}/api/profiles"))
                .bearer_auth(&token)
                .send()
                .await
                .is_ok_and(|response| response.status().is_success())
            {
                break;
            }
            assert!(
                started.elapsed() < Duration::from_secs(60),
                "Hermes startup deadline; inspect {}",
                root.display()
            );
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
        http.post(format!("{base}/api/profiles"))
            .bearer_auth(&token)
            .json(&json!({"name":"voice-proof", "description":"Disposable voice scope proof"}))
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap();
        let client = GatewayClient::spawn(
            format!("ws://{address}/api/ws?token={token}"),
            quiet_events(),
        );
        let before = client
            .call(
                "voice.toggle".into(),
                json!({"action":"status","profile":"default"}),
            )
            .await
            .unwrap();
        assert_eq!(before["enabled"], false);
        assert!(before["available"].is_boolean());
        let wake = client
            .call(
                "wake.status".into(),
                json!({"surface":"gui","profile":"default"}),
            )
            .await
            .unwrap();
        assert_eq!(wake["enabled"], false);
        assert_eq!(wake["listening"], false);
        assert!(wake["available"].is_boolean());
        client
            .call(
                "voice.toggle".into(),
                json!({"action":"on","profile":"voice-proof"}),
            )
            .await
            .unwrap();
        let default_after_named = client
            .call(
                "voice.toggle".into(),
                json!({"action":"status","profile":"default"}),
            )
            .await
            .unwrap();
        assert_eq!(
            default_after_named["enabled"], true,
            "revisit launch-profile fence when Hermes supports scoped voice"
        );
        client
            .call(
                "voice.toggle".into(),
                json!({"action":"off","profile":"default"}),
            )
            .await
            .unwrap();
        let named_after_default = client
            .call(
                "voice.toggle".into(),
                json!({"action":"status","profile":"voice-proof"}),
            )
            .await
            .unwrap();
        assert_eq!(named_after_default["enabled"], false);
        client.stop();
        drop(server);
        let evidence = json!({"passed":true,"voiceBefore":before,"wake":wake,
            "defaultAfterNamedToggle":default_after_named,"namedAfterDefaultOff":named_after_default,
            "profileIsolated":false,"microphoneRecorded":false,"wakeArmed":false,"modelInvoked":false});
        fs::write(
            root.join("result.json"),
            serde_json::to_vec_pretty(&evidence).unwrap(),
        )
        .unwrap();
        eprintln!("real Hermes Gateway evidence: {}", root.display());
    }
}
