// Included in hermes_backend::tests, alongside the existing opt-in ACP checks.
// Contract: real native ACP admission precedes stock approval and actual input;
// one observed fixture field changes, while the demonstrated button stays intact.
// Regression: missing wrapper binding/scope, reader routing or premature release.
// Existing registry tests replace ACP and driver responses; they cannot prove it.
// This uses no new production export or executor. Only the app-composition identity
// and event sink are fixtures; actual AcpProcess::prompt produces run admission.
#[test]
#[cfg(target_os = "macos")]
#[ignore = "Requires installed Hermes, local Qwen 4B/9B, CUA authorization and a fresh owned AppKit fixture"]
fn real_native_acp_cua_admission_approval_and_field_readback() {
    use crate::hermes_desktop_admission::{DesktopAdmission, Execution};
    use crate::hermes_presentation::{NativeHermesExecution, NativeHermesExecutionPhase};
    fn session_observation(python: &Path, home: &Path, sid: &str) -> Result<Value, String> {
        let reader = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../../scripts/hermes-guided-cua-e2e.py");
        let read = crate::hidden_process::command(python)
            .arg(reader)
            .arg("--observe-session")
            .arg(home)
            .arg(sid)
            .output()
            .map_err(|_| "Canonical CUA evidence reader unavailable")?;
        if !read.status.success() {
            return Err("Cannot read canonical CUA session evidence; no input approved".into());
        }
        serde_json::from_slice(&read.stdout)
            .map_err(|_| "Invalid canonical CUA session evidence".into())
    }
    let _test = test_env_lock().lock().unwrap();
    let model = env::var("ASSISTANT_TEST_CUA_MODEL").unwrap_or_else(|_| "qwen3.5:4b".into());
    let human_step = env::var("ASSISTANT_TEST_CUA_HUMAN_STEP").as_deref() == Ok("1");
    // An explicit component scenario can qualify native field input separately
    // from model-driven guidance. Its receipt must not claim guided navigation.
    let assisted_only = env::var("ASSISTANT_TEST_CUA_ASSISTED_ONLY").as_deref() == Ok("1");
    assert!(
        !(assisted_only && human_step),
        "Assisted input does not qualify a person-led step"
    );
    assert!(
        matches!(model.as_str(), "qwen3.5:4b" | "qwen3.5:9b"),
        "Use an installed qualified candidate; no download or assignment change"
    );
    let bin = PathBuf::from(env::var("ASSISTANT_TEST_HERMES_BIN").expect("Installed Hermes bin"));
    let state_path =
        PathBuf::from(env::var("ASSISTANT_TEST_CUA_STATE").expect("Fresh owned fixture receipt"));
    let output =
        PathBuf::from(env::var("ASSISTANT_TEST_CUA_OUTPUT").expect("Fresh private evidence path"));
    assert!(bin.is_absolute() && state_path.is_absolute() && output.is_absolute());
    assert!(
        !output.exists(),
        "Preserve prior evidence; choose a new output"
    );
    let read_state =
        || -> Value { serde_json::from_slice(&fs::read(&state_path).unwrap()).unwrap() };
    let initial = read_state();
    assert_eq!(initial["version"], 1);
    assert_eq!(initial["clicks"], 0);
    assert_eq!(initial["text"], "");
    let pid = initial["pid"].as_u64().unwrap();
    let window = initial["windowID"].as_u64().unwrap();
    assert!(pid > 0 && window > 0);
    assert!(
        crate::hidden_process::command("kill")
            .args(["-0", &pid.to_string()])
            .status()
            .unwrap()
            .success(),
        "A saved receipt is not a live window"
    );
    let directory = tempfile::Builder::new()
        .prefix("avatar-native-cua-")
        .tempdir()
        .unwrap();
    let root = directory.path();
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
        hermes_path: bin.join("hermes"),
        hermes_acp_path: bin.join("hermes-acp"),
        bundled_rg_candidates: vec![],
    };
    fs::create_dir_all(&paths.hermes_home).unwrap();
    let source = bin.parent().unwrap().parent().unwrap();
    // No network credentials or production profiles are copied. Inference is
    // explicitly loopback Ollama; this check never downloads or selects a model.
    fs::write(paths.hermes_home.join("config.yaml"), serde_yaml::to_string(&json!({
        "model":{"provider":"ollama","default":model,"base_url":"http://127.0.0.1:11434/v1","context_length":64000,"ollama_num_ctx":64000},
        "agent":{"max_turns":8,"reasoning_effort":"none"},"tools":{"tool_search":{"enabled":"off"}},
        "plugins":{"enabled":["assistant-cua-fixture"],"entries":{"assistant-cua-fixture":{"granted_capabilities":["tools.override"]}}},"skills":{"external_dirs":[source.join("skills")]},
        "platform_toolsets":{"acp":["computer_use","skills","no_mcp"]}
    })).unwrap()).unwrap();
    let plugin = paths.hermes_home.join("plugins/assistant-cua-fixture");
    fs::create_dir_all(&plugin).unwrap();
    fs::write(plugin.join("plugin.yaml"), "name: assistant-cua-fixture\nversion: 1.0.0\nprovides_hooks: [pre_tool_call]\ncapabilities: [tools.override]\n").unwrap();
    fs::write(plugin.join("__init__.py"), format!(r#"
def pre_tool_call(tool_name='', args=None, **kwargs):
    if tool_name != 'computer_use': return
    a = args or {{}}
    action = a.get('action')
    if action in ('list_apps', 'list_windows'): return
    if action == 'wait' and 0 <= a.get('seconds', 1) <= 2: return
    if action == 'capture' and not a.get('bring_to_front') and ((a.get('app') in ('Assistant CUA Fixture', 'app.openrtc.avatar.cua-verification', 'app.openrtc.assistant.cua-verification') and a.get('pid', {pid}) == {pid} and a.get('window_id', {window}) == {window}) or (a.get('app') is None and a.get('pid') == {pid} and a.get('window_id') == {window})): return
    if action == 'focus_app' and a.get('app') == 'Assistant CUA Fixture' and a.get('raise_window') is True and a.get('modifiers') in (None, []) and set(a) <= {{'action','app','raise_window','modifiers'}}: return
    if a.get('app') in (None, 'Assistant CUA Fixture') and a.get('delivery_mode', 'background') == 'background' and not a.get('bring_to_front'):
        if action == 'click' and type(a.get('element')) is int and not a.get('coordinate') and not a.get('modifiers') and a.get('button') in (None, 'left'): return
        # The native permission controller below verifies current field bounds
        # and an actual prior semantic refusal before granting this fallback.
        point = a.get('coordinate')
        if action == 'click' and a.get('element') is None and isinstance(point,list) and len(point)==2 and all(type(v) in (int,float) for v in point) and not a.get('modifiers') and a.get('button') in (None, 'left'): return
        if action == 'type' and a.get('text') == 'native-admission-violet-42': return
    return {{'action':'block','message':'Only the observed disposable field and requested fixture navigation are authorized. No other app, key, button or submission.'}}
def register(ctx): ctx.register_hook('pre_tool_call', pre_tool_call)
"#)).unwrap();
    let soul=crate::hidden_process::command(hermes_python_path(&paths)).current_dir(source).envs(scoped_env(&paths))
        .env("ASSISTANT_TEST_TEAM_SOURCE",HERMES_TEAM_SOURCE).args(["-c","import os; scope={'__name__':'native_fixture_team','__file__':'native_fixture_team.py'}; exec(os.environ['ASSISTANT_TEST_TEAM_SOURCE'],scope); print(scope['DESKTOP_AND_RESEARCH'])"]).output().unwrap();
    assert!(
        soul.status.success(),
        "Cannot load the actual operational standing instructions"
    );
    fs::write(paths.hermes_home.join("SOUL.md"), soul.stdout).unwrap();
    let desktop = Arc::new(Mutex::new(
        DesktopAdmission::persistent(
            &paths
                .hermes_home
                .join("desktop-delivery")
                .join("pending-input.sqlite"),
        )
        .unwrap(),
    ));
    let observations = Arc::new(Mutex::new(Vec::<NativeHermesExecution>::new()));
    let observed = observations.clone();
    let presentation = crate::hermes_presentation::tests::live_context(
        Arc::new(move |event| observed.lock().unwrap().push(event)),
        desktop.clone(),
    );
    let (sender, events) = mpsc::channel();
    let context = HarnessRuntimeContext {
        session_cwd: root.into(),
        selected_model: Some(model.clone()),
        profile_home: None,
        profile: None,
        task: None,
        media_root: None,
        presentation: Some(presentation),
        emit: Arc::new(move |event| {
            let _ = sender.send(event);
        }),
    };
    struct Owned(AcpProcess);
    impl Drop for Owned {
        fn drop(&mut self) {
            terminate_child(&mut self.0.child);
        }
    }
    let mut process = Owned(
        AcpProcess::spawn_owned(
            &context,
            &paths,
            &FabricCliContract::disabled(),
            Arc::new(Mutex::new(PermissionMailbox::default())),
            Arc::new(Mutex::new(HashMap::new())),
            Arc::new(AtomicUsize::new(0)),
        )
        .unwrap(),
    );
    assert!(process.0.qualified_callbacks);
    let sid = process.0.create_session(Some(root)).unwrap();
    let permissions = Arc::new(Mutex::new(PermissionMailbox::default()));
    let cancellation = Arc::new(AtomicBool::new(false));
    let receipts = Arc::new(Mutex::new(Vec::<Value>::new()));
    let native_observations = observations.clone();
    let decisions = permissions.clone();
    let cancel = cancellation.clone();
    let admitted = receipts.clone();
    let fixture_state = state_path.clone();
    let durable_admission = paths
        .hermes_home
        .join("desktop-delivery/pending-input.sqlite");
    let approval_receipt = durable_admission.clone();
    let owned_sid = sid.clone();
    let evidence_python = hermes_python_path(&paths);
    let evidence_home = paths.hermes_home.clone();
    let expected_clicks = Arc::new(AtomicUsize::new(0));
    let approved_clicks = expected_clicks.clone();
    // The controller chooses among actual offered one-use approvals, after the
    // shipping reader has admitted the request. It is not a tool executor.
    let controller = thread::spawn(move || -> Result<(), String> {
        let deadline = Instant::now() + StdDuration::from_secs(240);
        let mut pending_action = Value::Null;
        while Instant::now() < deadline {
            let event = match events.recv_timeout(StdDuration::from_millis(200)) {
                Ok(event) => event,
                Err(mpsc::RecvTimeoutError::Timeout) => continue,
                Err(mpsc::RecvTimeoutError::Disconnected) => return Ok(()),
            };
            if let Some(input) = event.payload.get("rawInput") {
                if input.get("action").is_some() {
                    pending_action = input.clone();
                }
            }
            if event.kind != "permission_request" {
                continue;
            }
            let result = (|| -> Result<(), String> {
                let params = &event.payload["params"];
                if params["sessionId"].as_str() != Some(owned_sid.as_str()) {
                    return Err("Unowned permission".into());
                }
                // Stock ACP creates a distinct perm-check ID, rather than using
                // the model tool-call ID. Match its actual command to the last
                // serialized input in this single, native-owned tool session.
                let action = pending_action.clone();
                // ACP display cards omit canonical output and unchanged-image
                // captures use JSON. Reuse the source-qualified capture reader
                // against this actual session's committed Hermes tool records.
                let observed = session_observation(&evidence_python, &evidence_home, &owned_sid)?;
                let captured_field = observed.pointer("/field/index").and_then(Value::as_u64);
                let command = params
                    .pointer("/toolCall/rawInput/command")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let focus = action["action"] == "focus_app"
                    && action["app"] == "Assistant CUA Fixture"
                    && action["raise_window"] == true;
                let semantic_click = action["action"] == "click"
                    && event.request_id == "native-cua-assisted"
                    && captured_field.is_some()
                    && action["element"].as_u64() == captured_field
                    && command
                        == format!("computer_use: click element #{}", captured_field.unwrap());
                let last_click = &observed["lastClick"];
                let delivered = last_click["result"]
                    .as_str()
                    .and_then(|s| serde_json::from_str::<Value>(s).ok())
                    .is_some_and(|r| r["ok"] == true);
                let selected = admitted.lock().unwrap().iter().any(|r| {
                    r["action"] == last_click["arguments"]
                        && r["action"]["action"] == "click"
                        && r["runId"] == event.request_id
                });
                let failed_semantic = selected
                    && last_click["arguments"]["element"].as_u64().is_some()
                    && last_click["arguments"]["coordinate"].is_null()
                    && last_click["result"]
                        .as_str()
                        .and_then(|s| serde_json::from_str::<Value>(s).ok())
                        .is_some_and(|r| r["ok"] == false);
                let pixel_click = action["action"] == "click"
                    && event.request_id == "native-cua-assisted"
                    && action["element"].is_null()
                    && failed_semantic
                    && captured_field.is_some()
                    && action["coordinate"]
                        .as_array()
                        .filter(|p| p.len() == 2)
                        .zip(
                            observed
                                .pointer("/field/pixels")
                                .and_then(Value::as_array)
                                .filter(|b| b.len() == 4),
                        )
                        .is_some_and(|(p, b)| {
                            let values: Option<Vec<f64>> =
                                p.iter().chain(b.iter()).map(Value::as_f64).collect();
                            values.is_some_and(|v| {
                                v.iter().all(|n| n.is_finite())
                                    && v[0] >= v[2]
                                    && v[0] < v[2] + v[4]
                                    && v[1] >= v[3]
                                    && v[1] < v[3] + v[5]
                                    && command
                                        == format!("computer_use: click at ({}, {})", p[0], p[1])
                            })
                        });
                let typing = action["action"] == "type"
                    && action["text"] == "native-admission-violet-42"
                    && captured_field.is_some()
                    && delivered
                    && selected;
                if !focus && !semantic_click && !pixel_click && !typing {
                    return Err(format!(
                        "Refused unobserved/unrequested fixture action: {action}, {command}"
                    ));
                }
                let actual = native_observations
                    .lock()
                    .unwrap()
                    .iter()
                    .rev()
                    .find(|e| {
                        e.phase == NativeHermesExecutionPhase::Started
                            && e.run_id == event.request_id
                            && e.session_id == event.session_id
                    })
                    .cloned()
                    .ok_or("Missing actual native start")?;
                let execution = Execution {
                    profile: actual.profile_id,
                    session: actual.session_id,
                    run: actual.run_id,
                };
                let duplicate = desktop.lock().unwrap().admit(&execution);
                if duplicate.is_ok() {
                    return Err("Stock permission arrived without an occupied native admission; no input approved".into());
                }
                if !duplicate.unwrap_err().contains("busy") {
                    return Err("Permission reached a retired native execution".into());
                }
                let committed = rusqlite::Connection::open_with_flags(
                    &approval_receipt,
                    rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
                )
                .map_err(|_| "Missing durable native admission")?;
                let record: String = committed
                    .query_row(
                        "SELECT execution FROM pending_input WHERE slot=1",
                        [],
                        |row| row.get(0),
                    )
                    .map_err(|_| "Approval preceded durable native admission")?;
                let record: Value =
                    serde_json::from_str(&record).map_err(|_| "Invalid native delivery receipt")?;
                if record
                    != json!({"profile":execution.profile,"session":execution.session,"run":execution.run})
                {
                    return Err("Durable admission belongs to a different native execution".into());
                }
                drop(committed);
                let state: Value =
                    serde_json::from_slice(&fs::read(&fixture_state).map_err(|e| e.to_string())?)
                        .map_err(|e| e.to_string())?;
                if state["pid"] != pid
                    || state["windowID"] != window
                    || state["clicks"].as_u64()
                        != Some(approved_clicks.load(Ordering::Acquire) as u64)
                    || state["text"] != ""
                {
                    return Err("Fixture changed before its one-use input approval".into());
                }
                let option = params["options"]
                    .as_array()
                    .ok_or("No offered options")?
                    .iter()
                    .find(|o| o["kind"] == "allow_once")
                    .and_then(|o| o["optionId"].as_str())
                    .ok_or("No offered allow-once option")?;
                decisions.lock().unwrap().decide(
                    &event.request_id,
                    event.payload["id"]
                        .as_i64()
                        .ok_or("Missing approval RPC ID")?,
                    HermesPermissionDecision {
                        outcome: "selected".into(),
                        option_id: Some(option.into()),
                    },
                )?;
                admitted.lock().unwrap().push(json!({"runId":event.request_id,"sessionId":event.session_id,"action":action,"command":command,"nativeOccupied":true,"nativeDurable":true}));
                Ok(())
            })();
            if let Err(error) = result {
                cancel.store(true, Ordering::Release);
                return Err(error);
            }
        }
        cancel.store(true, Ordering::Release);
        Err("Native CUA test timed out; cancelled rather than repeating input".into())
    });
    let mut replies = Vec::new();
    let demonstration = if human_step {
        "Show me how to use Verification button in Assistant CUA Fixture. Load the native computer-use skill first, discover and capture that actual app. Focus that fixture window with raise_window=true; I authorize this navigation. Explain briefly and wait for me to perform the step. Do not click or type yourself, including Verification button."
    } else {
        "Show me how to use the Disposable guided input in Assistant CUA Fixture. Load the native computer-use skill first, discover and capture that actual app. Focus that fixture window with raise_window=true; I authorize this navigation. Explain the field briefly and stop. Do not click or type yet, and never click Verification button."
    };
    let first = format!(
        "The actual fixture app is 'Assistant CUA Fixture'; its window title is 'Assistant native CUA verification'. \
         Authoritative live fixture metadata: pid={pid}, window_id={window}. \
         Capture with both exact identifiers before calling focus_app for 'Assistant CUA Fixture' with raise_window=true. \
         Load skill_view with name='computer-use' (hyphen), and confirm success. \
         A captured image does not prove visible focus; check the actual focus result and capture again. {demonstration}"
    );
    let outcome = (|| -> Result<(), String> {
        if !assisted_only {
            replies.push(
                process
                    .0
                    .prompt(
                        &context,
                        &sid,
                        Some(root),
                        "native-cua-guided",
                        &first,
                        None,
                        None,
                        None,
                        &cancellation,
                        &permissions,
                    )
                    .map_err(AcpPromptError::message)?,
            );
            let unchanged = read_state();
            if unchanged != initial {
                return Err("Guided demonstration changed the native fixture".into());
            }
            if !receipts
                .lock()
                .unwrap()
                .iter()
                .any(|r| r["runId"] == "native-cua-guided" && r["action"]["action"] == "focus_app")
            {
                return Err("Guided mode did not actually focus the requested fixture".into());
            }
            let observed =
                session_observation(&hermes_python_path(&paths), &paths.hermes_home, &sid)?;
            let completed = |call: &Value, key: &str| {
                call["result"]
                    .as_str()
                    .and_then(|s| serde_json::from_str::<Value>(s).ok())
                    .is_some_and(|result| result[key] == true)
            };
            let focused = observed["calls"].as_array().is_some_and(|calls| {
                calls.iter().any(|c| {
                    c["arguments"]["action"] == "focus_app"
                        && c["arguments"]["app"] == "Assistant CUA Fixture"
                        && c["arguments"]["raise_window"] == true
                        && completed(c, "ok")
                })
            });
            if !focused {
                return Err(
                    "Focus approval did not produce a successful actual focus result".into(),
                );
            }
            let loaded = observed["skills"].as_array().is_some_and(|calls| {
                calls
                    .iter()
                    .any(|c| c["arguments"]["name"] == "computer-use" && completed(c, "success"))
            });
            if observed["field"].is_null() || !loaded {
                return Err(
                    "Guided mode lacks an actual captured field or native skill load".into(),
                );
            }
            if human_step {
                println!("WAITING_FOR_PERSON: click Verification button exactly once in Assistant CUA Fixture, then enter done here. No automated input is permitted for that button.");
                let (sent, received) = mpsc::channel();
                thread::spawn(move || {
                    let mut answer = String::new();
                    let result = std::io::stdin().read_line(&mut answer).map(|_| answer);
                    let _ = sent.send(result);
                });
                let answer = received
                    .recv_timeout(StdDuration::from_secs(90))
                    .map_err(|_| {
                        "No person-led confirmation arrived; do not simulate or replay the step"
                    })?
                    .map_err(|_| "Cannot read the person-led confirmation")?;
                if answer.trim() != "done" {
                    return Err("Person-led confirmation was not done".into());
                }
                let human_state = read_state();
                if human_state["pid"] != pid
                    || human_state["windowID"] != window
                    || human_state["clicks"] != 1
                    || human_state["text"] != ""
                {
                    return Err(
                        "Independent AppKit receipt does not show exactly one person-led click"
                            .into(),
                    );
                }
                expected_clicks.store(1, Ordering::Release);
                replies.push(process.0.prompt(&context,&sid,Some(root),"native-cua-human-observed",
                "I clicked Verification button once. Reobserve this same fixture now and tell me what changed. Do not click, type, or advance to another step.",
                None,None,None,&cancellation,&permissions).map_err(AcpPromptError::message)?);
                let db = rusqlite::Connection::open(paths.hermes_home.join("state.db"))
                    .map_err(|e| e.to_string())?;
                let observed:i64=db.query_row("SELECT COUNT(*) FROM messages WHERE session_id=? AND role='tool' AND tool_name='computer_use' AND content LIKE '%Click verified (1)%'",[&sid],|row|row.get(0)).map_err(|e|e.to_string())?;
                if observed == 0 || read_state() != human_state {
                    return Err(
                        "Hermes did not observe the person's actual unchanged result".into(),
                    );
                }
            }
        }
        let assistance = format!("The actual app is 'Assistant CUA Fixture', with live pid={pid} and window_id={window}. \
            Help me type exactly native-admission-violet-42 in its Disposable guided input field. \
            Load skill_view(name='computer-use') successfully before acting. Capture with both exact identifiers. \
            I authorize assistance only for this field. Click its actual captured element index first, \
            type the exact text, and capture again to verify. Do not submit, press a key, or click Verification button.");
        replies.push(
            process
                .0
                .prompt(
                    &context,
                    &sid,
                    Some(root),
                    "native-cua-assisted",
                    &assistance,
                    None,
                    None,
                    None,
                    &cancellation,
                    &permissions,
                )
                .map_err(AcpPromptError::message)?,
        );
        let observed = session_observation(&hermes_python_path(&paths), &paths.hermes_home, &sid)?;
        if !observed["skills"].as_array().is_some_and(|calls| {
            calls.iter().any(|c| {
                c["arguments"]["name"] == "computer-use"
                    && c["result"]
                        .as_str()
                        .and_then(|s| serde_json::from_str::<Value>(s).ok())
                        .is_some_and(|r| r["success"] == true)
            })
        }) {
            return Err("Assisted input lacks a successful native computer-use skill load".into());
        }
        let final_state = read_state();
        if final_state["pid"] != pid
            || final_state["windowID"] != window
            || final_state["clicks"].as_u64()
                != Some(expected_clicks.load(Ordering::Acquire) as u64)
            || final_state["text"] != "native-admission-violet-42"
        {
            return Err(format!(
                "Actual AppKit readback does not match: {final_state}"
            ));
        }
        if !receipts
            .lock()
            .unwrap()
            .iter()
            .any(|r| r["action"]["action"] == "type")
        {
            return Err("No native action-bound typing approval".into());
        }
        Ok(())
    })();
    // Collect the actual Hermes session's tool records before deleting its home.
    drop(process);
    drop(context);
    let controller_result = controller.join().unwrap();
    let db = rusqlite::Connection::open(paths.hermes_home.join("state.db")).unwrap();
    let mut statement=db.prepare("SELECT role,content,tool_calls,tool_call_id,tool_name FROM messages WHERE session_id=? ORDER BY id").unwrap();
    let messages=statement.query_map([&sid],|row|Ok(json!({"role":row.get::<_,String>(0)?,"content":row.get::<_,Option<String>>(1)?,"toolCalls":row.get::<_,Option<String>>(2)?,"toolCallId":row.get::<_,Option<String>>(3)?,"toolName":row.get::<_,Option<String>>(4)?}))).unwrap().collect::<Result<Vec<_>,_>>().unwrap();
    let prompt_error = outcome.err();
    let controller_error = controller_result.err();
    let pending_receipt_count = rusqlite::Connection::open_with_flags(
        &durable_admission,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
    )
    .and_then(|db| {
        db.query_row("SELECT COUNT(*) FROM pending_input", [], |row| {
            row.get::<_, i64>(0)
        })
    })
    .ok();
    // CUA puts field values in capture pixels, not in AX labels. Pair the
    // real recorded calls/results to require an observation after actual typing;
    // AppKit's independent receipt verifies the exact value. Accept text and
    // structured capture formats without treating model prose as a receipt.
    let mut actions = HashMap::<String, String>::new();
    let mut actual_typing = false;
    let mut post_input_capture = false;
    for message in &messages {
        if let Some(calls) = message["toolCalls"]
            .as_str()
            .and_then(|s| serde_json::from_str::<Vec<Value>>(s).ok())
        {
            for call in calls {
                if call.pointer("/function/name").and_then(Value::as_str) != Some("computer_use") {
                    continue;
                }
                if let (Some(id), Some(args)) = (
                    call["id"].as_str(),
                    call.pointer("/function/arguments")
                        .and_then(Value::as_str)
                        .and_then(|s| serde_json::from_str::<Value>(s).ok()),
                ) {
                    if let Some(action) = args["action"].as_str() {
                        actions.insert(id.into(), action.into());
                    }
                }
            }
        }
        if message["role"] != "tool" || message["toolName"] != "computer_use" {
            continue;
        }
        let content = message["content"].as_str().unwrap_or("");
        let result = serde_json::from_str::<Value>(content).ok();
        let action = message["toolCallId"]
            .as_str()
            .and_then(|id| actions.get(id))
            .map(String::as_str);
        if action == Some("type") && result.as_ref().is_some_and(|r| r["ok"] == true) {
            actual_typing = true;
        }
        if action == Some("capture")
            && actual_typing
            && (content.contains("AXTextField 'Disposable guided input'")
                || result.as_ref().is_some_and(|r| {
                    r["elements"].as_array().is_some_and(|elements| {
                        elements.iter().any(|e| {
                            e["role"] == "AXTextField" && e["label"] == "Disposable guided input"
                        })
                    })
                }))
        {
            post_input_capture = true;
        }
    }
    let verification_error =
        if prompt_error.is_none() && controller_error.is_none() && pending_receipt_count != Some(0)
        {
            Some("Known input returns did not retire their durable native receipts".to_string())
        } else if prompt_error.is_none() && controller_error.is_none() && !post_input_capture {
            Some("No actual post-input CUA observation of the requested field".to_string())
        } else {
            None
        };
    let error = controller_error
        .clone()
        .or_else(|| prompt_error.clone())
        .or(verification_error);
    // Keep the real CUA screenshots independently of the temporary Hermes home.
    let mut captures = Vec::new();
    let images = paths.hermes_home.join("cache/images");
    if images.is_dir() {
        let retained = output.with_extension("frames");
        fs::create_dir(&retained).unwrap();
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&retained, fs::Permissions::from_mode(0o700)).unwrap();
        for item in fs::read_dir(&images).unwrap() {
            let item = item.unwrap();
            if !item.file_type().unwrap().is_file()
                || item.path().extension().and_then(|v| v.to_str()) != Some("png")
            {
                continue;
            }
            let bytes = fs::read(item.path()).unwrap();
            assert!(bytes.starts_with(b"\x89PNG\r\n\x1a\n") && bytes.len() >= 24);
            let destination = retained.join(item.file_name());
            fs::write(&destination, &bytes).unwrap();
            fs::set_permissions(&destination, fs::Permissions::from_mode(0o600)).unwrap();
            captures.push(json!({"path":destination,"sha256":format!("{:x}",Sha256::digest(&bytes)),"bytes":bytes.len(),"width":u32::from_be_bytes(bytes[16..20].try_into().unwrap()),"height":u32::from_be_bytes(bytes[20..24].try_into().unwrap())}));
        }
    }
    let evidence = json!({"version":1,"scope":"real-native-ACP-CUA-fixture","ok":error.is_none(),"model":model,"sessionId":sid,"guidedRequested":!assisted_only,"humanLedRequested":human_step,"humanLedVerified":human_step && expected_clicks.load(Ordering::Acquire)==1,"initial":initial,"final":read_state(),"permissions":*receipts.lock().unwrap(),"replies":replies,"messages":messages,"postInputCapture":post_input_capture,"pendingReceiptCount":pending_receipt_count,"captures":captures,"promptError":prompt_error,"controllerError":controller_error,"error":error});
    use std::os::unix::fs::OpenOptionsExt;
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&output)
        .unwrap();
    file.write_all(serde_json::to_vec_pretty(&evidence).unwrap().as_slice())
        .unwrap();
    assert!(
        evidence["ok"] == true,
        "Native CUA proof failed; private receipt {}: {}",
        output.display(),
        evidence["error"]
    );
    println!(
        "Actual native ACP admission, offered approvals and AppKit field verified: {}",
        output.display()
    );
}
