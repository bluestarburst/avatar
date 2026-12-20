// Included in hermes_backend::tests so this opt-in check uses the shipping
// actor, leases, ACP parser, pending-release selection and retirement path.
#[test]
#[cfg(unix)]
#[ignore = "real installed old/new official sources and explicitly selected local Granite 3B required; disposable home only"]
fn real_active_reply_defers_upgrade_then_streams_on_resumed_session() {
    use std::os::unix::fs::symlink;
    let _test = test_env_lock().lock().unwrap();
    let runtime = tokio::runtime::Runtime::new().unwrap();
    let model = env::var("ASSISTANT_TEST_HERMES_MODEL").unwrap();
    assert_eq!(
        model, "granite4:3b",
        "Use only the previously authorized, installed comparison model"
    );
    let tags = runtime.block_on(async {
        reqwest::Client::builder()
            .no_proxy()
            .timeout(StdDuration::from_secs(3))
            .build()
            .unwrap()
            .get("http://127.0.0.1:11434/api/tags")
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json::<Value>()
            .await
            .unwrap()
    });
    assert!(
        tags["models"]
            .as_array()
            .unwrap()
            .iter()
            .any(|m| m["name"].as_str() == Some(model.as_str())),
        "Only the already installed comparison model may be used; never pull one"
    );
    let old_source = PathBuf::from(env::var("ASSISTANT_TEST_HERMES_OLD_SOURCE").unwrap())
        .canonicalize()
        .unwrap();
    let new_source = PathBuf::from(env::var("ASSISTANT_TEST_HERMES_SOURCE").unwrap())
        .canonicalize()
        .unwrap();
    let release = |source: &Path, tag: String| ManagedRelease {
        version: command_stdout(&source.join("venv/bin/hermes"), &["--version"])
            .and_then(|s| parse_version(&s))
            .unwrap(),
        tag,
        install_id: Some(uuid::Uuid::new_v4().to_string()),
    };
    let old = release(
        &old_source,
        env::var("ASSISTANT_TEST_HERMES_OLD_TAG").unwrap(),
    );
    let new = release(&new_source, env::var("ASSISTANT_TEST_HERMES_TAG").unwrap());
    assert_eq!(
        compare_semver(&old.version, &new.version),
        Some(std::cmp::Ordering::Less)
    );
    let root = tempfile::Builder::new()
        .prefix("assistant-live-upgrade-")
        .tempdir()
        .unwrap()
        .keep();
    println!("Live upgrade evidence: {}", root.display());
    let paths = HermesPaths {
        uv_path: root.join("uv"),
        rg_path: root.join("rg"),
        fabric_path: root.join("unavailable-fabric"),
        fabric_secret_dir: root.join("secrets"),
        fabric_database: root.join("fabric.sqlite"),
        app_bin_dir: root.join("bin"),
        python_install_dir: root.join("python"),
        tool_dir: root.join("tools"),
        tool_bin_dir: root.join("uninstalled"),
        cache_dir: root.join("cache"),
        hermes_home: root.join("hermes/home"),
        hermes_path: root.join("uninstalled/hermes"),
        hermes_acp_path: root.join("uninstalled/hermes-acp"),
        bundled_rg_candidates: Vec::new(),
    };
    create_scoped_dirs(&paths).unwrap();
    // A normal project may have a tools package. It must never shadow Hermes
    // imports before the native ACP entrypoint hardens its import path.
    let workspace_import_marker = paths.tool_dir.join("workspace-imported");
    fs::write(paths.tool_dir.join("__init__.py"), "from pathlib import Path\nPath(__file__).with_name('workspace-imported').write_text('IMPORTED')\nraise RuntimeError('Untrusted workspace tools package was imported by the Hermes host')\n").unwrap();
    for (source, release) in [(&old_source, &old), (&new_source, &new)] {
        let target = managed_release_source(&paths.hermes_home, release).unwrap();
        fs::create_dir_all(target.parent().unwrap()).unwrap();
        symlink(source, target).unwrap();
    }
    fs::write(
        paths.uv_path.clone(),
        b"Existing verified release dependency marker",
    )
    .unwrap();
    write_managed_release(&paths, &old).unwrap();
    let active = select_managed_runtime_paths(paths.clone()).unwrap();
    write_provider_config(&active, Some(&model)).unwrap();
    // 0.21.4 ACP hardcodes hermes-acp and ignores the newer per-platform
    // selection. Preserve the shipping full toolset for this actual upgrade;
    // stop via supported cancellation if the model invokes a tool.
    let config_path = paths.hermes_home.join("config.yaml");
    let mut config: Value =
        serde_yaml::from_str(&fs::read_to_string(&config_path).unwrap()).unwrap();
    config["security"] = json!({"allow_lazy_installs":false});
    fs::write(&config_path, serde_yaml::to_string(&config).unwrap()).unwrap();
    let soul = paths.hermes_home.join("SOUL.md");
    fs::write(
        &soul,
        "Preserve this isolated user's identity across upgrades.\n",
    )
    .unwrap();
    let skill = paths.hermes_home.join("skills/personal-fixture/SKILL.md");
    let profile = paths.hermes_home.join("profiles/personal/config.yaml");
    for path in [&skill, &profile] {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, "User-owned fixture; preserve bytes.\n").unwrap();
    }
    let originals = [
        &soul,
        &skill,
        &profile,
        &paths.hermes_home.join("config.yaml"),
    ]
    .into_iter()
    .map(|p| (p.clone(), fs::read(p).unwrap()))
    .collect::<Vec<_>>();
    let (events_tx, events) = mpsc::channel();
    let start = Instant::now();
    let context = HarnessRuntimeContext {
        session_cwd: root.clone(),
        selected_model: None,
        profile_home: None,
        profile: None,
        task: None,
        media_root: Some(root.join("result-images")),
        presentation: None,
        emit: Arc::new(move |event| {
            let _ = events_tx.send((start.elapsed().as_millis(), event));
        }),
    };
    let (commands, receiver) = mpsc::channel();
    let (stopped_tx, stopped) = mpsc::sync_channel(1);
    let permissions = Arc::new(Mutex::new(PermissionMailbox::default()));
    let handle = HarnessHandle {
        commands,
        cancellations: Arc::new(Mutex::new(HashMap::new())),
        permission_decisions: permissions.clone(),
        stopped: Arc::new(Mutex::new(stopped)),
        selected_model: Some(model.clone()),
        active_calls: Arc::new(AtomicUsize::new(0)),
    };
    let actor_cancellations = Arc::clone(&handle.cancellations);
    let actor_calls = Arc::clone(&handle.active_calls);
    let actor = thread::spawn(move || {
        run_harness_actor(context, active, receiver, permissions, actor_cancellations, actor_calls);
        let _ = stopped_tx.send(());
    });
    *harness_slot().lock().unwrap() = Some(handle.clone());
    struct Cleanup;
    impl Drop for Cleanup {
        fn drop(&mut self) {
            stop();
        }
    }
    let _cleanup = Cleanup;
    let create = HarnessLease::new(handle.clone());
    let (response, result) = mpsc::sync_channel(1);
    create
        .commands
        .send(HarnessCommand::CreateSession {
            session_id: None,
            cwd: None,
            response,
        })
        .unwrap();
    let session_result = result
        .recv_timeout(StdDuration::from_secs(45))
        .unwrap();
    assert!(!workspace_import_marker.exists(), "Hermes host must not import a workspace tools package");
    let session = session_result.unwrap();
    drop(create);
    let checkpoint = format!("UPGRADE_CHECKPOINT_{}", uuid::Uuid::new_v4().simple());
    let mut receipts = Vec::new();
    let mut deferred_at = None;
    let mut phase_outputs = Vec::new();
    let mut post_update_doctor = None;
    // Both commands and all stream events use the same real persisted session.
    for (phase, input) in [
        format!("Remember my checkpoint {checkpoint}. Reply with the integers from 1 to 80, one per line. Do not use tools."),
        "What is the checkpoint string I gave you in the previous message? Reply with only that string. Do not use tools.".into(),
    ].into_iter().enumerate() {
        let mut lease = HarnessLease::new(handle.clone());
        let request_id = format!("live-upgrade-{phase}");
        let cancellation = Arc::new(AtomicBool::new(false));
        lease.cancellations.lock().unwrap().insert(request_id.clone(), cancellation.clone());
        lease.1 = Some(request_id.clone());
        let (response, result) = mpsc::sync_channel(1);
        lease.commands.send(HarnessCommand::Prompt {
            session_id: session.clone(), cwd: None, request_id: request_id.clone(), input,
            conversation_persona: None, conversation_context: None, model_override: None,
            cancellation: cancellation.clone(), response,
        }).unwrap();
        let deadline = Instant::now() + StdDuration::from_secs(150);
        let mut chunks = Vec::new();
        let output = loop {
            match events.recv_timeout(StdDuration::from_millis(20)) {
                Ok((time_ms, event)) => {
                    assert_eq!(event.session_id, session);
                    assert_eq!(event.request_id, request_id);
                    if event.kind == "permission_request" || event.payload["sessionUpdate"] == "tool_call" {
                        cancellation.store(true, Ordering::Release);
                    }
                    if let Some(text) = &event.text {
                        if !text.is_empty() {
                            chunks.push(text.clone());
                            if phase == 0 && deferred_at.is_none() {
                                // This is a real model stream event while the shipping
                                // caller's request reservation remains outstanding.
                                write_release_record(&paths, HERMES_PENDING_RELEASE_RECORD, &new).unwrap();
                                let update = apply_managed_release_at(&paths, &new, &root.join("unused-archive"), &|_,_,_| {}).unwrap();
                                assert!(update.deferred && !update.updated);
                                assert_eq!(read_managed_release(&paths).unwrap().install_id, old.install_id);
                                deferred_at = Some(start.elapsed().as_millis());
                            }
                        }
                    }
                    receipts.push(json!({"phase":phase,"timeMs":time_ms,"event":event}));
                    fs::write(root.join("events.json"), serde_json::to_vec_pretty(&receipts).unwrap()).unwrap();
                }
                Err(mpsc::RecvTimeoutError::Timeout) => {},
                Err(error) => panic!("Actual actor stream failed: {error}"),
            }
            match result.try_recv() {
                Ok(output) => break output.unwrap(),
                Err(mpsc::TryRecvError::Disconnected) => panic!("Actual actor response missing"),
                Err(mpsc::TryRecvError::Empty) => {},
            }
            if Instant::now() >= deadline {
                cancellation.store(true, Ordering::Release);
                let _ = result.recv_timeout(StdDuration::from_secs(12));
                panic!("Bounded real model prompt timed out");
            }
        };
        // Drain events queued before the matching response; no new turn has begun.
        while let Ok((time_ms,event)) = events.try_recv() {
            if let Some(text) = &event.text { if !text.is_empty() { chunks.push(text.clone()); } }
            receipts.push(json!({"phase":phase,"timeMs":time_ms,"event":event}));
        }
        let complete_at = start.elapsed().as_millis();
        assert!(!output.is_empty());
        assert!(chunks.len() >= 2, "Reply must stream, rather than one complete result");
        assert_eq!(chunks.concat().trim(), output.trim(), "No lost or duplicated stream text");
        if phase == 0 {
            assert!(deferred_at.unwrap() < complete_at);
            assert!(receipts.iter().any(|e| e["phase"] == 0 && e["event"]["text"].as_str().is_some_and(|s| !s.is_empty())
                && e["timeMs"].as_u64().unwrap() > deferred_at.unwrap() as u64),
                "Actual model text must continue streaming after the deferred update attempt");
            // An accepted reply is retained before releasing the activity lease.
            assert_eq!(read_managed_release(&paths).unwrap().install_id, old.install_id);
        } else {
            assert!(output.contains(&checkpoint), "Real session context must survive process replacement");
        }
        phase_outputs.push(json!({"phase":phase,"chunkCount":chunks.len(),"completeAtMs":complete_at,"text":output}));
        drop(lease);
        if phase == 0 {
            assert_eq!(activate_pending_release(&paths).unwrap().unwrap().install_id, new.install_id);
            assert_eq!(read_managed_release(&paths).unwrap().install_id, new.install_id);
            assert!(!paths.hermes_home.join(HERMES_PENDING_RELEASE_RECORD).exists());
            assert_eq!(harness_slot().lock().unwrap().as_ref().unwrap().active_calls.load(Ordering::Acquire), 0);
            let doctor = read_setup_doctor_reports(&paths.hermes_home.join("runtime/setup-doctor-v1.json"))
                .expect("ACP-only activation must run the selected release's native doctor");
            assert_eq!(doctor["profiles"][0]["hermesVersion"], new.version);
            assert!(!doctor["profiles"][0]["checks"].as_array().unwrap().is_empty());
            assert!(management_server_slot().lock().unwrap().is_none(), "ACP-only updates must not start an unused management server");
            post_update_doctor = Some(doctor);
        }
    }
    for (path, bytes) in &originals {
        assert_eq!(&fs::read(path).unwrap(), bytes);
    }
    assert!(!workspace_import_marker.exists());
    stop();
    actor.join().unwrap();
    assert!(harness_slot().lock().unwrap().is_none());
    fs::write(root.join("live-upgrade.json"), serde_json::to_vec_pretty(&json!({
        "previousVersion":old.version,"version":new.version,"oldTag":old.tag,"tag":new.tag,
        "model":model,"fixtureToolsets":"shipping hermes-acp","lazyInstallsAllowed":false,"appDefaultChanged":false,"sessionId":session,"home":paths.hermes_home,"deferredAtMs":deferred_at,
        "activeReplyDeferral":true,"idleActivation":true,"resumedSessionContext":true,
        "profilesSkillsConfigSoulPreserved":true,"actorCleanupConfirmed":true,
        "workspaceImportsIsolated":true,
        "postActivationNativeDoctor":post_update_doctor,
        "phases":phase_outputs,"events":receipts,
        "tauriUiTested":false,"networkDownloadTested":false,"managementGatewayTested":false,
    })).unwrap()).unwrap();
}

#[test]
#[ignore = "requires managed Python at ASSISTANT_TEST_HERMES_BIN and installed local Qwen models; disposable profiles only"]
fn real_companion_native_reader_approval_and_restart_receipt() {
    let _test = test_env_lock().lock().unwrap();
    struct Owned(AcpProcess);
    impl std::ops::Deref for Owned { type Target = AcpProcess; fn deref(&self) -> &AcpProcess { &self.0 } }
    impl std::ops::DerefMut for Owned { fn deref_mut(&mut self) -> &mut AcpProcess { &mut self.0 } }
    impl Drop for Owned { fn drop(&mut self) { terminate_child(&mut self.0.child); } }
    let directory = tempfile::tempdir().unwrap(); let root = directory.path();
    let bin = PathBuf::from(env::var("ASSISTANT_TEST_HERMES_BIN").unwrap());
    let companion_model = env::var("ASSISTANT_TEST_COMPANION_MODEL").unwrap_or_else(|_| "qwen3.5:9b".into());
    assert!(matches!(companion_model.as_str(), "qwen3.5:4b" | "qwen3.5:9b"));
    let paths = HermesPaths {
        uv_path:root.join("uv"), rg_path:root.join("rg"), fabric_path:root.join("unused-fabric"),
        fabric_secret_dir:root.join("secrets"), fabric_database:root.join("fabric.sqlite"),
        app_bin_dir:root.join("bin"), python_install_dir:root.join("python"), tool_dir:root.join("tools"),
        tool_bin_dir:bin.clone(), cache_dir:root.join("cache"), hermes_home:root.join("hermes"),
        hermes_path:bin.join("hermes"), hermes_acp_path:bin.join("hermes-acp"), bundled_rg_candidates:vec![],
    };
    fs::create_dir_all(&paths.hermes_home).unwrap();
    fs::write(paths.hermes_home.join("config.yaml"), "model:\n  provider: ollama\n  default: qwen3.5:9b\n  base_url: http://127.0.0.1:11434/v1\n  context_length: 64000\n  ollama_num_ctx: 64000\nagent:\n  reasoning_effort: none\n  max_turns: 12\nplatform_toolsets:\n  acp: [terminal, file, memory, clarify, no_mcp]\n").unwrap();
    // Older admission could persist a relative cwd before the native resolver
    // rejected it. Repair that canonical session through Hermes without losing
    // its identity/history; omitted cwd means the configured native workspace.
    let seed = crate::hidden_process::command(hermes_python_path(&paths))
        .current_dir(bin.parent().unwrap().parent().unwrap())
        .envs(scoped_env(&paths))
        .args(["-c", "from hermes_state import SessionDB; db=SessionDB(); db.ensure_session('legacy-workspace', source='acp', model='qwen3.5:9b', model_config={'cwd':'.'}, cwd='.'); db.set_session_title('legacy-workspace','Bot Chat'); db.append_message('legacy-workspace','user','Preserve this legacy worker context.'); db.close()"])
        .output().unwrap();
    assert!(seed.status.success(), "{}", String::from_utf8_lossy(&seed.stderr));
    let (sender, events) = mpsc::channel();
    let emit: Arc<dyn Fn(HermesHarnessEvent) + Send + Sync> = Arc::new(move |event| { let _ = sender.send(event); });
    let worker_context = HarnessRuntimeContext { session_cwd:root.into(), selected_model:Some("qwen3.5:9b".into()), profile_home:None, profile:None, task:None, media_root:None, presentation:None, emit:emit.clone() };
    let permissions = Arc::new(Mutex::new(PermissionMailbox::default()));
    let cancellations = Arc::new(Mutex::new(HashMap::new())); let calls = Arc::new(AtomicUsize::new(0));
    let mut worker = Owned(AcpProcess::spawn_owned(&worker_context, &paths, &FabricCliContract::disabled(), permissions.clone(), cancellations.clone(), calls.clone()).unwrap());
    assert!(worker.qualified_callbacks);
    assert_eq!(worker.extension("_assistant/companion/configure", json!({"version":1,"enabled":true,"companionModel":companion_model,"workerModel":"qwen3.5:9b","checkIns":{"enabled":false},"relationshipSummary":"The person is Morgan."})).unwrap()["status"], "ok");
    let canonical = worker.extension("_assistant/companion/session", json!({})).unwrap();
    assert_eq!(canonical["status"], "ok");
    assert_eq!(canonical["sessionId"], "legacy-workspace");
    assert_eq!(canonical["cwd"], fs::canonicalize(root).unwrap().to_string_lossy().as_ref());
    let db = rusqlite::Connection::open(paths.hermes_home.join("state.db")).unwrap();
    let retained: i64 = db.query_row("SELECT COUNT(*) FROM messages WHERE session_id='legacy-workspace' AND content='Preserve this legacy worker context.'", [], |row| row.get(0)).unwrap();
    assert_eq!(retained, 1);
    drop(db);
    let companion_context = HarnessRuntimeContext { session_cwd:root.into(), selected_model:Some(companion_model), profile_home:Some(paths.hermes_home.join("profiles/assistant-companion")), profile:None, task:None, media_root:None, presentation:None, emit:emit.clone() };
    let mut companion = Owned(AcpProcess::spawn(&companion_context, &paths, &FabricCliContract::disabled()).unwrap());
    let sid = companion.extension("_assistant/companion/session", json!({})).unwrap()["sessionId"].as_str().unwrap().to_string();
    let context = json!({"version":1,"coverage":"unavailable","hasMore":false,"tasks":[],"conversationId":"native-assistant"});
    let flag = Arc::new(AtomicBool::new(false)); let foreground_permissions = Mutex::new(PermissionMailbox::default());
    let brief = format!("Please have the worker use write_file to create the file at {} containing exactly READY and read that same file back to verify it. I authorize this file task in this disposable folder.", root.join("native-proof.txt").display());
    let output = companion.prompt(&companion_context, &sid, Some(root), "native-handoff", &brief, Some("avatar-companion-v1"), Some(&context), None, &flag, &foreground_permissions).map_err(AcpPromptError::message).unwrap();
    println!("First native Avatar reply: {output}");
    assert!(!output.is_empty());
    let deadline = Instant::now() + StdDuration::from_secs(150);
    let mut admitted = None; let mut approved = false; let mut finished = false; let mut completion = None;
    while Instant::now() < deadline && completion.is_none() {
        let event = match events.recv_timeout(StdDuration::from_secs(10)) {
            Ok(event) => event,
            Err(mpsc::RecvTimeoutError::Timeout) => continue,
            Err(error) => panic!("Native event stream closed: {error}"),
        };
        if event.kind == "background_turn" {
            let info = &event.payload["turn"];
            if info["phase"] == "offered" {
                assert!(!root.join("native-proof.txt").exists());
                assert_eq!(calls.load(Ordering::Acquire), 1);
                let id = info["requestId"].as_str().unwrap().to_string();
                assert_eq!(worker.extension("_assistant/companion/admit", json!({"deliveryId":info["deliveryId"],"sourceSessionId":info["sourceSessionId"],"conversationId":"native-task","runId":id})).unwrap()["status"], "ok");
                admitted = Some(id);
            }
            if event.payload["kind"] == "permission_request" {
                let request = admitted.as_ref().unwrap(); let rpc = event.payload["event"]["id"].as_i64().unwrap();
                assert!(!root.join("native-proof.txt").exists());
                // The shipping background reader, not a prompt loop, registered this option.
                assert!(permissions.lock().unwrap().decide(request, rpc, HermesPermissionDecision { outcome:"selected".into(), option_id:Some("unoffered".into()) }).is_err());
                let chat = companion.prompt(&companion_context, &sid, Some(root), "native-casual", "While that runs, what music are you in the mood for?", Some("avatar-companion-v1"), Some(&context), None, &flag, &foreground_permissions).map_err(AcpPromptError::message).unwrap();
                assert!(!chat.is_empty());
                permissions.lock().unwrap().decide(request, rpc, HermesPermissionDecision { outcome:"selected".into(), option_id:Some("allow_once".into()) }).unwrap(); approved = true;
            }
            if info["phase"] == "finished" { println!("Native worker receipt: {info}"); assert_eq!(info["status"], "settled"); finished = true; }
        }
        if event.kind == "background_completion" { completion = Some(event.payload); }
    }
    assert!(approved && finished); assert_eq!(fs::read_to_string(root.join("native-proof.txt")).unwrap().trim(), "READY");
    assert_eq!(calls.load(Ordering::Acquire), 0); assert!(cancellations.lock().unwrap().is_empty());
    let receipt = completion.unwrap();
    for scenario in ["cancel", "crash"] {
        let destination = root.join(format!("{scenario}-native.txt"));
        // This fixture targets ACP edit approvals, not the independent shell
        // policy. Explicit tool selection makes that boundary unambiguous.
        let brief = format!("Please have the worker use write_file to create {} containing STOP. This is an authorized task in the disposable folder.", destination.display());
        companion.prompt(&companion_context, &sid, Some(root), &format!("native-{scenario}"), &brief, Some("avatar-companion-v1"), Some(&context), None, &flag, &foreground_permissions).map_err(AcpPromptError::message).unwrap();
        let deadline = Instant::now() + StdDuration::from_secs(150);
        let mut target = None; let mut stopped = false;
        while Instant::now() < deadline && !stopped {
            let event = match events.recv_timeout(StdDuration::from_secs(5)) {
                Ok(event) => event, Err(mpsc::RecvTimeoutError::Timeout) => continue, Err(error) => panic!("Native stream closed: {error}"),
            };
            if event.kind != "background_turn" { continue; }
            let info = &event.payload["turn"];
            if info["phase"] == "offered" {
                let id = info["requestId"].as_str().unwrap().to_string();
                worker.extension("_assistant/companion/admit", json!({"deliveryId":info["deliveryId"],"sourceSessionId":info["sourceSessionId"],"conversationId":format!("native-{scenario}-task"),"runId":id})).unwrap();
                target = Some(id);
            }
            if event.payload["kind"] == "permission_request" {
                assert!(!destination.exists());
                if scenario == "cancel" {
                    cancellations.lock().unwrap().get(target.as_ref().unwrap()).unwrap().store(true, Ordering::Release);
                } else {
                    terminate_child(&mut worker.child);
                }
            }
            if info["phase"] == "finished" && target.as_deref() == info["requestId"].as_str() {
                assert_eq!(info["status"], if scenario == "cancel" { "cancelled" } else { "ambiguous" }); stopped = true;
            }
        }
        assert!(stopped); assert!(!destination.exists()); assert_eq!(calls.load(Ordering::Acquire), 0);
        if scenario == "crash" {
            let mut recovered = Owned(AcpProcess::spawn_owned(&worker_context, &paths, &FabricCliContract::disabled(), permissions.clone(), cancellations.clone(), calls.clone()).unwrap());
            recovered.extension("_assistant/companion/session", json!({"cwd":root})).unwrap();
            // Cross the mailbox polling interval. The claimed crash outcome
            // remains inspectable and never starts another action.
            thread::sleep(StdDuration::from_secs(1));
            assert!(!destination.exists()); assert_eq!(calls.load(Ordering::Acquire), 0);
        }
    }
    drop(companion);
    let mut restarted = Owned(AcpProcess::spawn(&companion_context, &paths, &FabricCliContract::disabled()).unwrap());
    assert_eq!(restarted.extension("_assistant/companion/session", json!({"cwd":root})).unwrap()["sessionId"], sid);
    let replay = loop { let event = events.recv_timeout(StdDuration::from_secs(10)).unwrap(); if event.kind == "background_completion" && event.payload["deliveryId"] == receipt["deliveryId"] { break event.payload; } };
    assert_eq!(replay["deliveryId"], receipt["deliveryId"]); assert_eq!(replay["rowId"], receipt["rowId"]);
    println!("Real native companion approval, concurrent chat, cancellation, unknown crash outcome and restart passed: {}", receipt["deliveryId"]);
}
