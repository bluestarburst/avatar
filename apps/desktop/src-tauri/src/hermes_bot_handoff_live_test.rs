// Included in hermes_backend::tests, alongside the existing opt-in live tests.
// Contract: the user-facing conversation profile (`assistant-companion`) can invoke
// Hermes' `message_agent` tool during a stock ACP -> Gateway Bot Chat turn to
// hand work to another local worker profile (`research`), and that worker
// profile executes the task and settles the delivery receipt with its answer.
// Regressions caught:
// - `install_native_handoff_transport.<locals>.delivery()` rejecting Hermes
//   0.23.5's `wake` keyword argument (PR #196);
// - `delivery()` requiring a `tui_gateway.server._sessions` entry before
//   delegating stock `gateway.run` Bot Chat human turns to `original_start_delivery`;
// - missing `message_agent` tool injection or broken Bot Mode profile routing.
// No production test seams are added; only the loopback LLM endpoint is a
// deterministic stub so the full real pinned Hermes runtime, plugin, gateway,
// ACP bridge, and SQLite/mailbox state run without external credentials or models.
#[test]
#[ignore = "requires an installed Hermes binary at the pinned release (ASSISTANT_TEST_HERMES_BIN or local Avatar install); uses disposable temp profiles and a local stub LLM"]
fn real_conversation_bot_messages_worker_profile_for_task() {
    use std::io::{BufRead, BufReader, Read, Write};
    use std::net::TcpListener;

    let _test = test_env_lock().lock().unwrap();

    struct OwnedAcp(AcpProcess);
    impl std::ops::Deref for OwnedAcp {
        type Target = AcpProcess;
        fn deref(&self) -> &AcpProcess { &self.0 }
    }
    impl std::ops::DerefMut for OwnedAcp {
        fn deref_mut(&mut self) -> &mut AcpProcess { &mut self.0 }
    }
    impl Drop for OwnedAcp {
        fn drop(&mut self) { terminate_child(&mut self.0.child); }
    }
    struct OwnedChild(std::process::Child);
    impl Drop for OwnedChild {
        fn drop(&mut self) { terminate_child(&mut self.0); }
    }

    fn discover_hermes_bin() -> PathBuf {
        if let Ok(explicit) = env::var("ASSISTANT_TEST_HERMES_BIN") {
            let p = PathBuf::from(explicit);
            if p.join(executable_name("hermes")).is_file() {
                return p;
            }
        }
        let app_root = if cfg!(windows) {
            env::var_os("APPDATA").map(|v| PathBuf::from(v).join("app.openrtc.avatar.desktop/hermes/releases"))
        } else if cfg!(target_os = "macos") {
            env::var_os("HOME").map(|v| PathBuf::from(v).join("Library/Application Support/app.openrtc.avatar.desktop/hermes/releases"))
        } else {
            env::var_os("HOME").map(|v| PathBuf::from(v).join(".local/share/app.openrtc.avatar.desktop/hermes/releases"))
        };
        if let Some(releases) = app_root {
            if let Ok(entries) = fs::read_dir(&releases) {
                let mut candidates: Vec<(std::time::SystemTime, PathBuf)> = Vec::new();
                for entry in entries.flatten() {
                    let release_dir = entry.path();
                    if let Ok(sub) = fs::read_dir(&release_dir) {
                        for child in sub.flatten() {
                            let bin_dir = child.path().join("venv").join(if cfg!(windows) { "Scripts" } else { "bin" });
                            if bin_dir.join(executable_name("hermes")).is_file()
                                && bin_dir.join(executable_name("hermes-acp")).is_file()
                            {
                                let modified = entry.metadata().and_then(|m| m.modified()).unwrap_or(std::time::SystemTime::UNIX_EPOCH);
                                candidates.push((modified, bin_dir));
                            }
                        }
                    }
                }
                candidates.sort_by(|a, b| b.0.cmp(&a.0));
                if let Some((_, bin)) = candidates.into_iter().next() {
                    return bin;
                }
            }
        }
        panic!("Set ASSISTANT_TEST_HERMES_BIN to the pinned Hermes release's venv bin/Scripts directory containing hermes and hermes-acp");
    }

    fn write_http_json(stream: &mut std::net::TcpStream, status: &str, body: &str) {
        let _ = write!(
            stream,
            "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        let _ = stream.flush();
    }

    fn write_http_sse(stream: &mut std::net::TcpStream, chunks: &[Value]) {
        let mut payload = String::new();
        for chunk in chunks {
            payload.push_str("data: ");
            payload.push_str(&chunk.to_string());
            payload.push_str("\n\n");
        }
        payload.push_str("data: [DONE]\n\n");
        let _ = write!(
            stream,
            "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{payload}",
            payload.len()
        );
        let _ = stream.flush();
    }

    fn read_http_request(stream: &mut std::net::TcpStream) -> Option<(String, String)> {
        let _ = stream.set_read_timeout(Some(StdDuration::from_secs(5)));
        let mut reader = BufReader::new(stream.try_clone().ok()?);
        let mut request_line = String::new();
        if reader.read_line(&mut request_line).ok()? == 0 {
            return None;
        }
        let mut content_length = 0usize;
        loop {
            let mut header = String::new();
            let n = reader.read_line(&mut header).ok()?;
            if n == 0 || header == "\r\n" || header == "\n" {
                break;
            }
            if let Some((name, val)) = header.split_once(':') {
                if name.eq_ignore_ascii_case("content-length") {
                    content_length = val.trim().parse().unwrap_or(0);
                }
            }
        }
        let mut body = vec![0u8; content_length];
        if content_length > 0 {
            reader.read_exact(&mut body).ok()?;
        }
        Some((request_line, String::from_utf8_lossy(&body).into_owned()))
    }

    const CODEWORD: &str = "HANDOFF-PROOF-9421";
    const TOOL_PROOF: &str = "sandboxed worker file proof";
    const FOLLOW_ON: &str = "The research specialist completed the request.";
    let directory = tempfile::Builder::new().prefix("avatar-bot-handoff-").tempdir().unwrap();
    let root = directory.path();
    let fixture = root.join("research-evidence.txt");
    fs::write(&fixture, TOOL_PROOF).unwrap();
    const USER_PROMPT: &str = "Please research Gaussian splatting via the research specialist.";

    // 1. Deterministic local OpenAI-compatible stub server.
    let llm_listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let llm_port = llm_listener.local_addr().unwrap().port();
    llm_listener.set_nonblocking(true).unwrap();
    let stop_llm = Arc::new(AtomicBool::new(false));
    let companion_saw_message_agent_tool = Arc::new(AtomicBool::new(false));
    let handoff_tool_result: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
    let worker_received_delegation = Arc::new(AtomicBool::new(false));
    let worker_replied = Arc::new(AtomicBool::new(false));

    let stop_llm_bg = Arc::clone(&stop_llm);
    let saw_tool_bg = Arc::clone(&companion_saw_message_agent_tool);
    let tool_res_bg = Arc::clone(&handoff_tool_result);
    let worker_rx_bg = Arc::clone(&worker_received_delegation);
    let worker_tx_bg = Arc::clone(&worker_replied);

    let llm_server = thread::spawn(move || {
        let mut seq = 0u64;
        while !stop_llm_bg.load(Ordering::Acquire) {
            match llm_listener.accept() {
                Ok((mut stream, _)) => {
                    stream.set_nonblocking(false).ok();
                    let Some((req_line, body)) = read_http_request(&mut stream) else { continue };
                    if req_line.starts_with("GET /v1/models") {
                        write_http_json(&mut stream, "200 OK", &json!({
                            "object": "list",
                            "data": [{"id": "stub-handoff-model", "object": "model"}]
                        }).to_string());
                        continue;
                    }
                    if !req_line.starts_with("POST /v1/chat/completions") {
                        write_http_json(&mut stream, "404 Not Found", "{}");
                        continue;
                    }
                    seq += 1;
                    let req: Value = serde_json::from_str(&body).unwrap_or_default();
                    let want_stream = req["stream"].as_bool().unwrap_or(false);
                    let messages = req["messages"].as_array().cloned().unwrap_or_default();
                    let has_message_agent = req["tools"].as_array().is_some_and(|tools| {
                        tools.iter().any(|t| t["function"]["name"] == "message_agent")
                    });
                    let tool_message = messages.iter().rev().find(|m| m["role"] == "tool");
                    let all_text: String = messages.iter().filter_map(|m| {
                        m["content"].as_str().map(str::to_string).or_else(|| {
                            m["content"].as_array().map(|parts| {
                                parts.iter().filter_map(|p| p["text"].as_str()).collect::<Vec<_>>().join("\n")
                            })
                        })
                    }).collect::<Vec<_>>().join("\n");

                    let is_worker_turn = all_text.contains(CODEWORD) && !all_text.contains(USER_PROMPT);
                    let finished_worker = messages.iter().rev().find(|m| m["role"] == "user")
                        .and_then(|m| m["content"].as_str())
                        .is_some_and(|text| text.contains(&format!("Research complete: {CODEWORD}.")));
                    let is_companion_first_turn = all_text.contains(USER_PROMPT) && tool_message.is_none();
                    let is_companion_after_tool = all_text.contains(USER_PROMPT) && tool_message.is_some();

                    let (content, tool_calls, finish_reason) = if is_worker_turn {
                        worker_rx_bg.store(true, Ordering::Release);
                        if all_text.contains(TOOL_PROOF) {
                            worker_tx_bg.store(true, Ordering::Release);
                            (Some(format!("Research complete: {CODEWORD}.")), None, "stop")
                        } else {
                            let args = json!({"path": fixture}).to_string();
                            (None, Some(json!([{"id": format!("call_file_{seq}"), "index": 0, "type": "function",
                                "function": {"name": "read_file", "arguments": args}}])), "tool_calls")
                        }
                    } else if finished_worker {
                        (Some(FOLLOW_ON.into()), None, "stop")
                    } else if is_companion_first_turn {
                        if has_message_agent {
                            saw_tool_bg.store(true, Ordering::Release);
                        }
                        let args = json!({
                            "target": "research",
                            "message": format!("Investigate Gaussian splatting and return codeword {CODEWORD}.")
                        }).to_string();
                        (
                            Some("Handing that off to research now.".to_string()),
                            Some(json!([{
                                "id": format!("call_handoff_{seq}"),
                                "index": 0,
                                "type": "function",
                                "function": {
                                    "name": "message_agent",
                                    "arguments": args
                                }
                            }])),
                            "tool_calls",
                        )
                    } else if is_companion_after_tool {
                        let raw_result = tool_message
                            .and_then(|m| m["content"].as_str())
                            .unwrap_or("")
                            .to_string();
                        *tool_res_bg.lock().unwrap() = Some(raw_result);
                        (
                            Some("I handed your research request off to the research specialist.".to_string()),
                            None,
                            "stop",
                        )
                    } else {
                        (Some("Acknowledged.".to_string()), None, "stop")
                    };

                    let id = format!("chatcmpl-stub-{seq}");
                    if want_stream {
                        let mut chunks = Vec::new();
                        if let Some(text) = &content {
                            chunks.push(json!({
                                "id": id,
                                "object": "chat.completion.chunk",
                                "created": 1796000000,
                                "model": "stub-handoff-model",
                                "choices": [{"index": 0, "delta": {"role": "assistant", "content": text}, "finish_reason": Value::Null}]
                            }));
                        }
                        if let Some(calls) = &tool_calls {
                            chunks.push(json!({
                                "id": id,
                                "object": "chat.completion.chunk",
                                "created": 1796000000,
                                "model": "stub-handoff-model",
                                "choices": [{"index": 0, "delta": {"tool_calls": calls}, "finish_reason": Value::Null}]
                            }));
                        }
                        chunks.push(json!({
                            "id": id,
                            "object": "chat.completion.chunk",
                            "created": 1796000000,
                            "model": "stub-handoff-model",
                            "choices": [{"index": 0, "delta": {}, "finish_reason": finish_reason}]
                        }));
                        write_http_sse(&mut stream, &chunks);
                    } else {
                        let mut message = serde_json::Map::new();
                        message.insert("role".into(), json!("assistant"));
                        message.insert("content".into(), content.map(Value::String).unwrap_or(Value::Null));
                        if let Some(calls) = tool_calls {
                            message.insert("tool_calls".into(), calls);
                        }
                        let resp = json!({
                            "id": id,
                            "object": "chat.completion",
                            "created": 1796000000,
                            "model": "stub-handoff-model",
                            "choices": [{"index": 0, "message": Value::Object(message), "finish_reason": finish_reason}],
                            "usage": {"prompt_tokens": 32, "completion_tokens": 16, "total_tokens": 48}
                        });
                        write_http_json(&mut stream, "200 OK", &resp.to_string());
                    }
                }
                Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {
                    thread::sleep(StdDuration::from_millis(10));
                }
                Err(_) => break,
            }
        }
    });

    struct StopServer(Arc<AtomicBool>, Option<thread::JoinHandle<()>>);
    impl Drop for StopServer {
        fn drop(&mut self) {
            self.0.store(true, Ordering::Release);
            if let Some(handle) = self.1.take() {
                let _ = handle.join();
            }
        }
    }
    let _stop_llm_guard = StopServer(Arc::clone(&stop_llm), Some(llm_server));

    // 2. Provision disposable HERMES_HOME with default, assistant-companion, and research profiles.
    let bin = discover_hermes_bin();
    let paths = HermesPaths {
        uv_path: root.join("uv"),
        rg_path: root.join("rg"),
        fabric_path: root.join("unused-fabric"),
        fabric_secret_dir: root.join("secrets"),
        fabric_database: root.join("fabric.sqlite"),
        app_bin_dir: root.join("bin"),
        python_install_dir: root.join("python"),
        tool_dir: root.join("tools"),
        tool_bin_dir: bin.clone(),
        cache_dir: root.join("cache"),
        hermes_home: root.join("hermes"),
        hermes_path: bin.join(executable_name("hermes")),
        hermes_acp_path: bin.join(executable_name("hermes-acp")),
        bundled_rg_candidates: vec![],
    };

    let base_url = format!("http://127.0.0.1:{llm_port}/v1");
    let companion_home = paths.hermes_home.join("profiles/assistant-companion");
    let research_home = paths.hermes_home.join("profiles/research");
    for dir in [&paths.hermes_home, &companion_home, &research_home] {
        fs::create_dir_all(dir).unwrap();
    }

    let worker_cfg = format!(
        "model:\n  provider: custom\n  base_url: {base_url}\n  default: stub-handoff-model\n  api_mode: chat_completions\n  context_length: 65536\nagent:\n  reasoning_effort: none\n  max_turns: 4\n  bot_mode_protocol: true\nplatform_toolsets:\n  acp: [memory, clarify, file, no_mcp]\n  cli: [memory, clarify, file, no_mcp]\nauxiliary:\n  title_generation:\n    enabled: false\n"
    );
    let companion_cfg = format!(
        "model:\n  provider: custom\n  base_url: {base_url}\n  default: stub-handoff-model\n  api_mode: chat_completions\n  context_length: 65536\nagent:\n  reasoning_effort: none\n  max_turns: 4\n  bot_mode_protocol: true\n  coding_context: \"off\"\n  execution_guidance: false\nplatform_toolsets:\n  acp: [memory, clarify, no_mcp]\n  api_server: [memory, clarify, no_mcp]\n  cli: [memory, clarify, no_mcp]\nauxiliary:\n  title_generation:\n    enabled: false\n"
    );
    fs::write(paths.hermes_home.join("config.yaml"), &worker_cfg).unwrap();
    fs::write(research_home.join("config.yaml"), &worker_cfg).unwrap();
    fs::write(companion_home.join("config.yaml"), &companion_cfg).unwrap();
    fs::write(paths.hermes_home.join(".env"), "OPENAI_API_KEY=stub-key\n").unwrap();
    fs::write(research_home.join(".env"), "OPENAI_API_KEY=stub-key\n").unwrap();
    fs::write(companion_home.join(".env"), "OPENAI_API_KEY=stub-key\n").unwrap();
    fs::write(companion_home.join("profile.yaml"), "name: assistant-companion\ndisplay_name: Conversation\n").unwrap();
    fs::write(research_home.join("profile.yaml"), "name: research\ndisplay_name: Research\n").unwrap();
    fs::write(companion_home.join("SOUL.md"), "You are Conversation, a friendly user-facing assistant.\n").unwrap();
    fs::write(research_home.join("SOUL.md"), "You are Research, a specialist worker profile.\n").unwrap();

    // 3. Install the real assistant-native-conversation plugin (including our
    //    real HERMES_NATIVE_CONVERSATION_SOURCE / install_native_handoff_transport).
    let source = serde_json::to_string(HERMES_NATIVE_CONVERSATION_SOURCE).unwrap();
    let reports = serde_json::to_string(HERMES_REPORT_RECEIPTS_SOURCE).unwrap();
    let models = serde_json::to_string(HERMES_MODELS_SOURCE).unwrap();
    let local_runtime = serde_json::to_string(HERMES_LOCAL_RUNTIME_SOURCE).unwrap();
    let companion = serde_json::to_string(HERMES_COMPANION_SOURCE).unwrap();
    let delegation = serde_json::to_string(include_str!("hermes_delegation.py")).unwrap();
    let persona = serde_json::to_string(HERMES_PERSONA_CONTROL_SOURCE).unwrap();
    let voice = serde_json::to_string(HERMES_VOICE_SOURCE).unwrap();
    let install_script = format!(
        "import os\nfrom pathlib import Path\nexec({source})\ninstall_plugin(Path(os.environ['HERMES_HOME']), {source}, {reports}, {{'hermes_models':{models},'hermes_local_runtime':{local_runtime},'hermes_companion':{companion},'hermes_delegation':{delegation},'hermes_persona_control':{persona},'hermes_voice':{voice}}})\nprint('PLUGIN_INSTALLED')\n"
    );
    let mut install_env = scoped_env(&paths);
    install_env.push(("OPENAI_API_KEY".into(), "stub-key".into()));
    let (ok, out) = probe_hermes_script(&paths, &install_script, &[], StdDuration::from_secs(60), &install_env, None)
        .expect("install_plugin script failed to execute");
    assert!(ok && out.contains("PLUGIN_INSTALLED"), "install_plugin failed: {out}");

    // 4. Launch an isolated Hermes multi-profile Bot Mode gateway (`gateway run`)
    //    so Hermes registers live canonical Bot Chat owners for `assistant-companion`
    //    and `research` and loads the `assistant-native-conversation` plugin
    //    (including `install_native_handoff_transport`).
    let gw_log = fs::File::create(root.join("hermes-gateway.log")).unwrap();
    let gw_child = OwnedChild(
        crate::hidden_process::command(&paths.hermes_path)
            .args(["--profile", "default", "gateway", "run", "--quiet", "--idle-exit"])
            .envs(scoped_env(&paths))
            .env("OPENAI_API_KEY", "stub-key")
            .env("HERMES_DESKTOP", "1")
            .env("ASSISTANT_HERMES_NATIVE_CONVERSATION_VERSION", "1")
            .env("ASSISTANT_HERMES_NATIVE_HANDOFF_VERSION", "1")
            .env("ASSISTANT_HERMES_NATIVE_GOALS_VERSION", "1")
            .stdin(Stdio::null())
            .stdout(Stdio::from(gw_log.try_clone().unwrap()))
            .stderr(Stdio::from(gw_log))
            .spawn()
            .expect("failed to start isolated hermes gateway"),
    );

    // Wait for the multi-profile Bot Mode gateway lease to register `research` as a live canonical owner.
    let lease_deadline = Instant::now() + StdDuration::from_secs(45);
    let mut research_owner_live = false;
    let owner_check = "import os\nfrom pathlib import Path\nfrom bots.live_delivery import find_canonical_live_owner\nowner = find_canonical_live_owner(Path(os.environ['HERMES_HOME']) / 'profiles' / 'research')\nprint('OWNER_LIVE' if owner else 'OWNER_NONE')\n";
    while Instant::now() < lease_deadline {
        if let Some((true, text)) = probe_hermes_script(&paths, owner_check, &[], StdDuration::from_secs(10), &install_env, None) {
            if text.contains("OWNER_LIVE") {
                research_owner_live = true;
                break;
            }
        }
        thread::sleep(StdDuration::from_millis(500));
    }
    assert!(
        research_owner_live,
        "research profile did not register a live Bot Mode owner:\n{}",
        fs::read_to_string(root.join("hermes-gateway.log")).unwrap_or_default()
    );

    // 5. Spawn a real AcpProcess on `assistant-companion` and send a human turn that
    //    triggers `message_agent(target="research", ...)`.
    let (evt_tx, evt_rx) = mpsc::channel();
    let emit: Arc<dyn Fn(HermesHarnessEvent) + Send + Sync> = Arc::new(move |event| {
        let _ = evt_tx.send(event);
    });
    let companion_context = HarnessRuntimeContext {
        session_cwd: root.to_path_buf(),
        selected_model: Some("stub-handoff-model".into()),
        profile_home: Some(companion_home.clone()),
        profile: Some("assistant-companion".into()),
        task: None,
        media_root: None,
        presentation: None,
        emit: namespaced_emit(emit, "profile/assistant-companion/".into()),
    };
    let permissions = Arc::new(Mutex::new(PermissionMailbox::default()));
    let cancellations = Arc::new(Mutex::new(HashMap::new()));
    let calls = Arc::new(AtomicUsize::new(0));
    let mut companion_acp = OwnedAcp(
        AcpProcess::spawn_owned(
            &companion_context,
            &paths,
            &FabricCliContract::disabled(),
            permissions,
            cancellations,
            calls,
        )
        .expect("failed to spawn assistant-companion ACP"),
    );

    let session_id = companion_acp
        .create_session(Some(root))
        .expect("assistant-companion ACP create_session failed");
    let cancel_flag = Arc::new(AtomicBool::new(false));
    let fg_permissions = Mutex::new(PermissionMailbox::default());
    let reply = companion_acp
        .prompt(
            &companion_context,
            &session_id,
            Some(root),
            "test-handoff-req-1",
            USER_PROMPT,
            None,
            None,
            None,
            &cancel_flag,
            &fg_permissions,
        )
        .map_err(AcpPromptError::message)
        .expect("assistant-companion prompt failed");
    assert!(!reply.trim().is_empty(), "companion reply should not be empty");
    assert!(
        companion_saw_message_agent_tool.load(Ordering::Acquire),
        "assistant-companion Bot Chat turn must expose the message_agent tool"
    );

    // 6. Verify `message_agent` succeeded (not 'Native task admission was not confirmed' or 'wake' TypeError).
    let raw_tool_result = handoff_tool_result
        .lock()
        .unwrap()
        .clone()
        .expect("assistant-companion did not receive a message_agent tool result");
    let parsed_result: Value = serde_json::from_str(&raw_tool_result)
        .unwrap_or_else(|e| panic!("message_agent returned non-JSON ({e}): {raw_tool_result}"));
    assert!(
        parsed_result.get("error").is_none(),
        "message_agent handoff returned an error instead of queueing work: {raw_tool_result}"
    );
    assert_eq!(
        parsed_result["status"].as_str(),
        Some("queued"),
        "expected message_agent to queue delivery to research: {raw_tool_result}"
    );
    let delivery_id = parsed_result["delivery_id"]
        .as_str()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| panic!("missing delivery_id in message_agent response: {raw_tool_result}"))
        .to_string();

    // 7. Wait for the `research` worker profile to execute the delegated message
    //    and settle its durable delivery receipt.
    let receipt_path = research_home.join("runtime/bot_live_delivery").join(format!("{delivery_id}.json"));
    let settle_deadline = Instant::now() + StdDuration::from_secs(45);
    let mut settled_receipt: Option<Value> = None;
    while Instant::now() < settle_deadline {
        if let Ok(bytes) = fs::read(&receipt_path) {
            if let Ok(receipt) = serde_json::from_slice::<Value>(&bytes) {
                if receipt["status"] == "settled" {
                    settled_receipt = Some(receipt);
                    break;
                }
            }
        }
        thread::sleep(StdDuration::from_millis(250));
    }
    let receipt = settled_receipt.unwrap_or_else(|| {
        let current = fs::read_to_string(&receipt_path).unwrap_or_else(|_| "<missing>".into());
        panic!(
            "research worker did not settle delivery {delivery_id}; receipt={current}; worker_rx={}; gateway_log:\n{}",
            worker_received_delegation.load(Ordering::Acquire),
            fs::read_to_string(root.join("hermes-gateway.log")).unwrap_or_default()
        );
    });
    assert!(
        worker_received_delegation.load(Ordering::Acquire) && worker_replied.load(Ordering::Acquire),
        "research worker profile must actually execute the delegated turn"
    );
    assert!(
        receipt["reply"].as_str().is_some_and(|r| r.contains(CODEWORD)),
        "expected settled research reply to contain {CODEWORD}, got: {receipt}"
    );

    let mut offered = false;
    let mut finished = false;
    let mut tool_updates = Vec::new();
    let event_deadline = Instant::now() + StdDuration::from_secs(5);
    while let Ok(event) = evt_rx.recv_timeout(event_deadline.saturating_duration_since(Instant::now())) {
        if event.kind.contains("tool") { tool_updates.push(event.payload.clone()); }
        if event.kind != "background_turn" || event.payload["turn"]["deliveryId"] != delivery_id { continue; }
        // The WebView checks that the envelope names the same worker as the turn.
        assert_eq!(event.session_id, format!("bot-dm:research:{delivery_id}"));
        assert_eq!(event.payload["turn"]["sessionId"].as_str(), Some(event.session_id.as_str()));
        assert_eq!(event.payload["turn"]["sourceSessionId"], format!("profile/assistant-companion/{session_id}"));
        assert_eq!(event.payload["turn"]["profileId"], "research");
        offered |= event.payload["turn"]["phase"] == "offered";
        if event.payload["turn"]["phase"] == "finished" {
            assert_eq!(event.payload["turn"]["status"], "settled");
            assert_eq!(event.text.as_deref(), receipt["reply"].as_str());
            finished = true;
            break;
        }
    }
    assert!(offered && finished, "Avatar did not project admission and the confirmed worker result (offered={offered}, finished={finished}); tool result: {parsed_result}; ACP tool updates: {tool_updates:?}");

    // Confirm the research profile's SQLite state.db persisted both the delegated prompt and answer.
    let db = rusqlite::Connection::open(research_home.join("state.db")).unwrap();
    let persisted: i64 = db
        .query_row(
            "SELECT COUNT(*) FROM messages WHERE content LIKE ?1",
            [format!("%{CODEWORD}%")],
            |row| row.get(0),
        )
        .unwrap();
    assert!(
        persisted >= 2,
        "expected research state.db to contain both delegated prompt and reply with {CODEWORD}, found {persisted}"
    );

    // Read the same durable owner snapshot that feeds Avatar's replicated history.
    let mut read_env = install_env;
    read_env.push(("ASSISTANT_HERMES_ROOT".into(), paths.hermes_home.display().to_string()));
    let reader = "import json, sys\nfrom pathlib import Path\nfrom hermes_constants import get_hermes_home\nsys.path.insert(0, str(Path(get_hermes_home()) / 'plugins/assistant-native-conversation/dashboard'))\nfrom hermes_delegation import read_bot_chat_history\nprint(json.dumps(read_bot_chat_history(sys.argv[1])))";
    let read_log = root.join("stock-chat-read.log");
    let deadline = Instant::now() + StdDuration::from_secs(45);
    let snapshot = loop {
        let (ok, output) = probe_hermes_script(&paths, reader, &[&session_id],
            StdDuration::from_secs(10), &read_env, Some(&read_log)).expect("read Bot Chat admissions");
        assert!(ok, "{output}{}", fs::read_to_string(&read_log).unwrap_or_default());
        let snapshot: Value = serde_json::from_str(output.lines().last().unwrap()).unwrap();
        let history = &snapshot["botHistory"];
        if history["continuations"].as_array().is_some_and(|replies| replies.iter().any(|item| item["text"] == FOLLOW_ON)) {
            break history.clone();
        }
        assert!(Instant::now() < deadline, "the settled Conversation admission was not projected: {history}");
        thread::sleep(StdDuration::from_millis(500));
    };
    let projected = snapshot["workers"].as_array().unwrap().iter()
        .find(|worker| worker["deliveryId"] == delivery_id).expect("the source Bot Chat must recover the exact worker");
    assert_eq!(projected["text"], receipt["reply"]);
    let tools = projected["tools"].as_array().unwrap();
    assert_eq!(tools.len(), 1);
    assert_eq!(tools[0]["name"], "read_file");
    assert!(tools[0]["result"].as_str().is_some_and(|text| text.contains(TOOL_PROOF)));

    drop(companion_acp);
    drop(gw_child);
}
