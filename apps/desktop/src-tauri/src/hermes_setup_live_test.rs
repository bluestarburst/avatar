/// Shipping readiness and compatibility probes through real native inference clients.
#[test]
#[ignore = "requires installed native Hermes; inference uses only a loopback protocol fixture"]
fn profile_readiness_preserves_native_reasoning_configuration() {
    use std::io::{BufRead, BufReader};
    let _test = test_env_lock().lock().unwrap();
    let source = PathBuf::from(env::var_os("ASSISTANT_TEST_HERMES_SOURCE").expect("provide an installed qualified Hermes source"));
    let bin = source.join("venv").join(bin_directory());
    let directory = tempfile::Builder::new().prefix("avatar-reasoning-readiness-").tempdir().unwrap();
    let paths = HermesPaths {
        uv_path: directory.path().join("unused-uv"), rg_path: directory.path().join("rg"), fabric_path: directory.path().join("unused-fabric"),
        fabric_secret_dir: directory.path().join("secrets"), fabric_database: directory.path().join("fabric.sqlite"),
        app_bin_dir: directory.path().join("bin"), python_install_dir: directory.path().join("python"), tool_dir: directory.path().join("tools"),
        tool_bin_dir: bin.clone(), cache_dir: directory.path().join("cache"), hermes_home: directory.path().join("home"),
        hermes_path: bin.join(executable_name("hermes")), hermes_acp_path: bin.join(executable_name("hermes-acp")), bundled_rg_candidates: vec![],
    };
    create_scoped_dirs(&paths).unwrap();
    write_provider_config(&paths, Some("qwen3.5:0.8b")).unwrap();
    setup_profiles_at(&paths, "qwen3.5:0.8b", true).unwrap();
    let execution_identity = fs::read_to_string(paths.hermes_home.join("SOUL.md")).unwrap();
    assert!(execution_identity.contains("You are Avatar"), "Fresh setup left execution with the native default identity");
    // The endpoint implements OpenAI's response protocol and records actual wire
    // requests. It does not generate, echo, or enforce the expected reasoning.
    let server = r#"
import json,sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
class Handler(BaseHTTPRequestHandler):
    def log_message(self,*args): pass
    def do_POST(self):
        if self.path != '/v1/chat/completions': self.send_error(404); return
        request=json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        with open(sys.argv[1], 'a') as receipt: receipt.write(json.dumps(request)+'\n')
        # Native completion, rather than marker echoing, establishes health.
        message={'role':'assistant','content':'Ready when you are.'}
        if request.get('tools'):
            message={'role':'assistant','content':None,'tool_calls':[{'id':'probe-1','type':'function','function':{'name':'assistant_compatibility_probe','arguments':'{"value":"OK"}'}}]}
        response={'id':'fixture-1','object':'chat.completion','created':1,'model':request['model'],
            'choices':[{'index':0,'message':message,'finish_reason':'tool_calls' if request.get('tools') else 'stop'}],
            'usage':{'prompt_tokens':10,'completion_tokens':1,'total_tokens':11}}
        if request.get('stream'):
            response['object']='chat.completion.chunk'
            response['choices']=[{'index':0,'delta':{'role':'assistant','content':'Ready when you are.'},'finish_reason':'stop'}]
            data=('data: '+json.dumps(response)+'\n\ndata: [DONE]\n\n').encode()
            kind='text/event-stream'
        else: data=json.dumps(response).encode(); kind='application/json'
        self.send_response(200); self.send_header('Content-Type',kind); self.send_header('Content-Length',str(len(data))); self.end_headers(); self.wfile.write(data)
server=ThreadingHTTPServer(('127.0.0.1',0),Handler)
print(server.server_port,flush=True)
server.serve_forever()
"#;
    struct Endpoint(std::process::Child);
    impl Drop for Endpoint { fn drop(&mut self) { let _ = self.0.kill(); let _ = self.0.wait(); } }
    let receipts = directory.path().join("requests.jsonl");
    let mut endpoint = Endpoint(crate::hidden_process::command(hermes_python_path(&paths)).args(["-u", "-c", server, receipts.to_str().unwrap()])
        .stdout(Stdio::piped()).stderr(Stdio::null()).spawn().unwrap());
    let mut port = String::new();
    BufReader::new(endpoint.0.stdout.take().unwrap()).read_line(&mut port).unwrap();
    let endpoint_url = format!("http://127.0.0.1:{}/v1", port.trim().parse::<u16>().unwrap());
    let seed = r#"
import json,sys
from hermes_cli.web_server_profiles import _config_profile_scope
from hermes_cli.config import save_config
with _config_profile_scope(sys.argv[2]):
    save_config({'model':{'provider':'assistant-cloudflare','default':'gpt-oss-20b'},
        'providers':{'assistant-cloudflare':{'base_url':sys.argv[1],'api_key':'loopback-fixture'}},
        'agent':json.loads(sys.argv[3])},merge_existing=True,strip_defaults=False)
print('SEEDED')
"#;
    let models = serde_json::to_string(HERMES_MODELS_SOURCE).unwrap();
    let companion = serde_json::to_string(HERMES_COMPANION_SOURCE).unwrap();
    let validate = format!(r#"
import asyncio,types,sys
models=types.ModuleType('hermes_models');sys.modules['hermes_models']=models;exec({models},models.__dict__)
companion=types.ModuleType('hermes_companion');sys.modules['hermes_companion']=companion;exec({companion},companion.__dict__)
owner=types.SimpleNamespace(tasks=set(),offers={{}},runtime={{'attached':{{}}}})
result=asyncio.run(models.ModelsBridge(owner).validate(sys.argv[1],models.model_ref('assistant-cloudflare','gpt-oss-20b','cloudflare')))
assert result['status']=='ok'
print('VALIDATED')
"#);
    for (profile, agent, expected) in [
        ("default", json!({"reasoning_effort":"high","reasoning_overrides":{}}), "high"),
        ("assistant-companion", json!({"reasoning_effort":"high","reasoning_overrides":{"gpt-oss-20b":"low"}}), "low"),
        ("default", json!({"reasoning_effort":false,"reasoning_overrides":{}}), "none"),
    ] {
        assert!(probe_stdout_with_env(&hermes_python_path(&paths), &["-c", seed, &endpoint_url, profile, &agent.to_string()], StdDuration::from_secs(30), &scoped_env(&paths)).unwrap().contains("SEEDED"));
        fs::write(&receipts, "").unwrap();
        let config = if profile == "default" { paths.hermes_home.join("config.yaml") } else { paths.hermes_home.join("profiles").join(profile).join("config.yaml") };
        let original = fs::read(&config).unwrap();
        let proof = verify_profile_turn_at(&paths, profile).expect("real native compatibility and agent turns must complete");
        assert_eq!(proof["assistantTurnCompleted"], true);
        // Settings validates the destination role, not the operational profile.
        let purpose = if profile == "assistant-companion" { "conversation" } else { "workers" };
        assert!(probe_stdout_with_env(&hermes_python_path(&paths), &["-c", &validate, purpose], StdDuration::from_secs(30), &scoped_env(&paths)).unwrap().contains("VALIDATED"));
        let requests: Vec<Value> = fs::read_to_string(&receipts).unwrap().lines().map(|line| serde_json::from_str(line).unwrap()).collect();
        assert!(requests.iter().any(|v| v["tools"].as_array().is_some_and(|tools| !tools.is_empty())), "tool compatibility request missing");
        assert!(requests.iter().any(|v| v["stream"] == true), "streaming compatibility request missing");
        assert!(requests.iter().any(|v| v["messages"].as_array().is_some_and(|messages| messages.iter().any(|message| message["role"] == "user" && message["content"].as_str().is_some_and(|content| content.starts_with("Readiness check:"))))), "actual agent turn missing");
        for request in &requests { assert_eq!(request["reasoning_effort"], expected, "profile {profile} sent different reasoning on the actual inference wire: tools={} stream={} reasoning={}", request["tools"].is_array(), request["stream"], request["reasoning"]); }
        assert_eq!(fs::read(&config).unwrap(), original, "readiness must not rewrite user configuration");
    }
}

/// Existing installation migration through the real native profile/config boundary.
#[test]
#[ignore = "requires an installed qualified native source; all profile writes are isolated"]
fn existing_profile_setup_uses_native_migration_without_replacing_user_state() {
    let _test = test_env_lock().lock().unwrap();
    let source = PathBuf::from(env::var_os("ASSISTANT_TEST_HERMES_SOURCE").expect("provide an installed qualified Hermes source"));
    let directory = tempfile::Builder::new().prefix("avatar-profile-recovery-").tempdir().unwrap().keep();
    println!("Profile recovery evidence: {}", directory.display());
    let bin = fs::canonicalize(source.join("venv").join(bin_directory())).unwrap();
    let mut paths = HermesPaths {
        uv_path: directory.join("unused-uv"), rg_path: directory.join("rg"), fabric_path: directory.join("unused-fabric"),
        fabric_secret_dir: directory.join("secrets"), fabric_database: directory.join("fabric.sqlite"),
        app_bin_dir: directory.join("bin"), python_install_dir: directory.join("python"), tool_dir: directory.join("tools"),
        tool_bin_dir: bin.clone(), cache_dir: directory.join("cache"), hermes_home: directory.join("home"),
        hermes_path: bin.join(executable_name("hermes")), hermes_acp_path: bin.join(executable_name("hermes-acp")), bundled_rg_candidates: vec![],
    };
    create_scoped_dirs(&paths).unwrap();
    // Discovery canonicalizes launchers; an installed interpreter can live
    // outside the source tree. The native import, not bin's ancestry, owns it.
    assert_eq!(hermes_source_root(&paths).unwrap(), fs::canonicalize(&source).unwrap(),
        "Canonical external launchers must resolve the installed package source");
    // Reuse the current installer layout through Hermes' official launchers,
    // in a disposable source copy. Never publish to the user's CLI directory.
    let native = command_stdout(&source.join("venv").join(bin_directory()).join(executable_name("hermes")), &["--version"])
        .and_then(|v| parse_version(&v)).as_deref() == Some(HERMES_NATIVE_QUALIFIED_VERSION);
    let bin = if native {
        let copy = directory.join("external-home/hermes-agent");
        let publish = r#"
import json,os,shutil,sys
from pathlib import Path
from hermes_cli._launchers import ensure_install_launchers
from pm import sync_venv
source=Path(sys.argv[1]); target=Path(sys.argv[2]).resolve()
shutil.copytree(source,target,ignore=shutil.ignore_patterns('venv','.venv','.hermes','__pycache__','.git'))
stamp=target/'install-stamp.json'
value=json.loads(stamp.read_text());value['runtimeDir']=str(target/'.hermes-runtime');stamp.write_text(json.dumps(value))
os.environ['HERMES_HOME']=str(target.parent)
sync_venv(['acp','web','computer-use'],project_root=target,explicit=True)
ensure_install_launchers(target,target/'.hermes/bin')
print('EXTERNAL_LAUNCHERS_PUBLISHED')
"#;
        let (ok, output) = probe_output_with_diagnostics(&source.join("venv").join(bin_directory()).join(executable_name("python")),
            &["-c", publish, source.to_str().unwrap(), copy.to_str().unwrap()], StdDuration::from_secs(180), &[], Some(&directory.join("publish.log")))
            .expect("Native launcher preparation must complete; inspect isolated publish.log");
        assert!(ok && output.contains("EXTERNAL_LAUNCHERS_PUBLISHED"), "Native launcher preparation failed; inspect isolated publish.log");
        let bin = copy.join(".hermes/bin");
        assert!(!bin.join(executable_name("python")).exists());
        let previous = env::var_os("ASSISTANT_HERMES_EXECUTABLE");
        env::set_var("ASSISTANT_HERMES_EXECUTABLE", bin.join(executable_name("hermes")));
        let found = existing_hermes_bins();
        if let Some(previous) = previous { env::set_var("ASSISTANT_HERMES_EXECUTABLE",previous); }
        else { env::remove_var("ASSISTANT_HERMES_EXECUTABLE"); }
        assert!(found.contains(&fs::canonicalize(&bin).unwrap()), "Discovery discarded Hermes' native PM launcher layout");
        fs::canonicalize(bin).unwrap()
    } else { source.join("venv").join(bin_directory()) };
    paths.tool_bin_dir = bin.clone();
    paths.hermes_path = bin.join(executable_name("hermes"));
    paths.hermes_acp_path = bin.join(executable_name("hermes-acp"));
    assert!(installation_is_external(&paths).unwrap());
    let external_store = if native { Some(fs::read(directory.join("external-home/hermes-agent/.hermes-runtime/facts.json")).unwrap()) } else { None };
    prepare_external_runtime(&paths).unwrap();
    if let Some(original) = external_store { assert_eq!(fs::read(directory.join("external-home/hermes-agent/.hermes-runtime/facts.json")).unwrap(),original); }
    assert_eq!(status_from_paths(&paths).status, "ready", "A complete external runtime does not need Avatar uv");
    if native { assert_eq!(hermes_source_root(&paths).unwrap(), fs::canonicalize(directory.join("external-home/hermes-agent")).unwrap()); }
    write_provider_config(&paths, Some("qwen3.5:0.8b")).unwrap();
    setup_profiles_at(&paths, "qwen3.5:0.8b", true).unwrap();
    // Qualified 0.21.5 setup must use independent task sessions from first
    // launch; otherwise unrelated jobs reuse one operational transcript.
    if command_stdout(&paths.hermes_path, &["--version"]).and_then(|v| parse_version(&v)).as_deref() == Some("0.21.5") {
        let configuration: Value = serde_json::from_slice(&fs::read(paths.hermes_home.join("runtime/assistant-companion.json")).unwrap()).unwrap();
        assert_eq!(configuration["managerMode"], true, "New setup must isolate native worker task sessions");
    }
    // Use the native config writer to emulate an existing installation's replay
    // setting and explicit cloud models. No inference or real credentials needed.
    let seed = r#"
from hermes_cli.web_server_profiles import _config_profile_scope
from hermes_cli.config import save_config, read_user_config_raw
from hermes_cli.credential_lifecycle import save_provider_env_credential
from hermes_constants import get_hermes_home
from hermes_state import SessionDB
for profile in ['default','assistant-companion']:
    with _config_profile_scope(profile):
        save_config({'model':{'provider':'anthropic','default':'preserved-'+profile},
            'agent':{'reasoning_effort':'high'},
            'desktop':{'auto_continue':{'enabled':True,'max_attempts':7},'recovery_fixture':'keep'},
            'security':{'recovery_fixture':'keep'}}, merge_existing=True, strip_defaults=False)
        # Real installations may be unversioned; Hermes must move the user's
        # legacy provider while preserving its endpoint and private settings.
        raw=read_user_config_raw()
        raw.pop('_config_version', None)
        raw['custom_providers']=[{'name':'User local', 'base_url':'http://127.0.0.1:19876/v1',
            'model':'user-selected-model', 'extra_body':{'temperature':0.7}}]
        save_config(raw, strip_defaults=False)
        save_provider_env_credential('ANTHROPIC_API_KEY', 'disposable-migration-fixture-'+profile)
        db=SessionDB(db_path=get_hermes_home()/'state.db')
        try:
            db.ensure_session('preserved-history', source='acp')
            db.append_message('preserved-history', 'user', 'Existing dialogue for '+profile)
            db.append_message('preserved-history', 'assistant', 'Existing reply for '+profile)
        finally:
            db.close()
print('SEEDED')
"#;
    assert!(probe_hermes_script(&paths, seed, &[], StdDuration::from_secs(30), &scoped_env(&paths), None).and_then(|(ok, text)| ok.then_some(text)).unwrap().contains("SEEDED"));
    let companion_home = paths.hermes_home.join("profiles/assistant-companion");
    fs::write(companion_home.join("memories/USER.md"), "Existing relationship memory.").unwrap();
    let protected_paths = [paths.hermes_home.join("runtime/assistant-companion.json"),
        paths.hermes_home.join("SOUL.md"), companion_home.join("SOUL.md"), companion_home.join("memories/USER.md"),
        paths.hermes_home.join(".env"), companion_home.join(".env")];
    let protected: Vec<_> = protected_paths.iter().map(|p| fs::read(p).unwrap()).collect();
    setup_profiles_at(&paths, "must-not-replace-the-selected-model", true).unwrap();
    let verify = r#"
import sqlite3,sys
from hermes_cli.web_server_profiles import _config_profile_scope
from hermes_cli.config import load_config_readonly, check_config_version, read_user_config_raw
from hermes_constants import get_hermes_home
from tui_gateway.server import _auto_continue_config
for profile in ['default','assistant-companion']:
    with _config_profile_scope(profile):
        config=load_config_readonly()
        current,latest=check_config_version(raise_on_parse_error=True)
        assert current==latest, 'Setup left the native configuration schema outdated'
        raw=read_user_config_raw()
        assert 'custom_providers' not in raw, 'Hermes did not migrate the legacy provider'
        providers=raw['providers']
        user=next(entry for entry in providers.values() if entry.get('name')=='User local')
        assert user['api']=='http://127.0.0.1:19876/v1' and user['default_model']=='user-selected-model'
        assert user['extra_body']['temperature']==0.7
        assert config['agent']['reasoning_effort']=='high'
        assert config['model']['provider']=='anthropic' and config['model']['default']=='preserved-'+profile
        assert config['desktop']['auto_continue']['max_attempts']==7
        assert config['desktop']['recovery_fixture']=='keep' and config['security']['recovery_fixture']=='keep'
        assert _auto_continue_config()[0] is False, 'Existing setup still permits crash resubmission'
        with sqlite3.connect('file:'+str(get_hermes_home()/'state.db')+'?mode=ro', uri=True) as db:
            rows=db.execute('SELECT role,content FROM messages WHERE session_id=? ORDER BY id', ['preserved-history']).fetchall()
        assert rows==[('user','Existing dialogue for '+profile),('assistant','Existing reply for '+profile)], 'Native history changed during setup'
# Importing the native RPC server reserves stdout for its protocol.
print('RECOVERY_POLICY_VERIFIED', file=sys.__stdout__)
"#;
    let proof = probe_hermes_script(&paths, verify, &[], StdDuration::from_secs(30), &scoped_env(&paths), None).and_then(|(ok, text)| ok.then_some(text))
        .expect("native policy must reject automatic crash resubmission without altering existing settings");
    assert!(proof.contains("RECOVERY_POLICY_VERIFIED"));
    for (path, content) in protected_paths.iter().zip(protected) { assert_eq!(fs::read(path).unwrap(), content); }
    // Repeated setup must not rewrite already qualified native configuration.
    let configs = [paths.hermes_home.join("config.yaml"), companion_home.join("config.yaml")];
    let before: Vec<_> = configs.iter().map(|p| fs::read(p).unwrap()).collect();
    setup_profiles_at(&paths, "still-not-a-model-selection", true).unwrap();
    for (path, content) in configs.iter().zip(before) { assert_eq!(fs::read(path).unwrap(), content); }
    // Preflight both homes before writing either one. A damaged or unsupported
    // companion must not trigger a successful root migration or alter secrets.
    let good_companion = fs::read(&configs[1]).unwrap();
    for invalid in [b"_config_version: 1\n".as_slice(), b"model: [\n".as_slice(), b"_config_version: 9999\n".as_slice()] {
        fs::write(&configs[1], invalid).unwrap();
        let untouched: Vec<_> = configs.iter().chain(protected_paths.iter()).map(|p| fs::read(p).unwrap()).collect();
        assert!(setup_profiles_at(&paths, "do-not-reset", true).is_err());
        for (path, content) in configs.iter().chain(protected_paths.iter()).zip(untouched) {
            assert_eq!(fs::read(path).unwrap(), content, "Refused setup altered an existing file");
        }
    }
    fs::write(&configs[1], good_companion).unwrap();
    #[cfg(target_os = "macos")]
    {
        let unversion = r#"
from hermes_cli.web_server_profiles import _config_profile_scope
from hermes_cli.config import read_user_config_raw, save_config
with _config_profile_scope('assistant-companion'):
    raw=read_user_config_raw(); raw.pop('_config_version',None)
    save_config(raw, strip_defaults=False)
print('UNVERSIONED')
"#;
        assert!(probe_hermes_script(&paths, unversion, &[], StdDuration::from_secs(30), &scoped_env(&paths), None).and_then(|(ok, text)| ok.then_some(text)).unwrap().contains("UNVERSIONED"));
        // Native config ownership repairs ordinary directory permissions. A
        // macOS immutable file exercises a write failure it cannot repair.
        assert!(crate::hidden_process::command("/usr/bin/chflags").arg("uchg").arg(&configs[1]).status().unwrap().success());
        let failed = setup_profiles_at(&paths, "do-not-replace", true);
        assert!(crate::hidden_process::command("/usr/bin/chflags").arg("nouchg").arg(&configs[1]).status().unwrap().success());
        assert!(failed.is_err(), "A native configuration write failure must stop setup");
        // Inspect the outcome written by the real owner, then start again after
        // the filesystem recovers. No fixture supplies the migration receipt.
        let pending = paths.hermes_home.join("runtime/assistant-config-migration-pending.json");
        assert!(pending.exists(), "Failed native migration lost its outcome evidence");
        let diagnostic = read_setup_doctor_reports(&paths.hermes_home.join("runtime/setup-doctor-v1.json")).unwrap();
        assert_eq!(diagnostic["configurationMigrationIncomplete"], true);
        assert!(!diagnostic.to_string().contains("disposable-migration-fixture"));
        // The cause is gone, so the next start resumes the native migration
        // once and clears its receipt.
        setup_profiles_at(&paths, "do-not-replace", true).expect("an interrupted migration resumes on the next start");
        assert!(!pending.exists(), "A resumed migration kept its receipt");
    }
}

/// Opt-in dependency installation proof. Mocked UI installation cannot satisfy this check.
#[tokio::test]
#[ignore = "downloads a qualified release and provisions a real isolated managed Python environment"]
async fn clean_home_installs_qualified_hermes_directly() {
    let root = env::var_os("ASSISTANT_TEST_HERMES_INSTALL_ROOT").map(PathBuf::from).unwrap_or_else(|| tempfile::Builder::new().prefix("avatar-hermes-install-").tempdir().unwrap().keep());
    println!("Hermes installation evidence: {}", root.display());
    let bundled_uv = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("binaries").join(sidecar_file_name("uv", target_triple()));
    assert!(bundled_uv.is_file(), "the distributed bootstrap component must exist");
    let paths = HermesPaths {
        uv_path: bundled_uv, rg_path: root.join("bin/rg"), fabric_path: root.join("not-needed-fabric"),
        fabric_secret_dir: root.join("secrets"), fabric_database: root.join("fabric.sqlite"),
        app_bin_dir: root.join("bin"), python_install_dir: root.join("python"), tool_dir: root.join("tools"),
        tool_bin_dir: root.join("hermes/bin"), cache_dir: root.join("cache"), hermes_home: root.join("hermes/home"),
        hermes_path: root.join("hermes/bin/hermes"), hermes_acp_path: root.join("hermes/bin/hermes-acp"), bundled_rg_candidates: vec![],
    };
    create_scoped_dirs(&paths).unwrap();
    // The shipping installer seeds its provider before provisioning Python.
    write_provider_config(&paths, Some("qwen3.5:0.8b")).unwrap();
    let release = qualified_install_release();
    let archive = download_release_archive_at(&paths.cache_dir, &release, &|_, _, _| {}, &|_, _| {}).await.unwrap();
    let outcome = apply_managed_release_at(&paths, &release, &archive, &|_, _, _| {}).unwrap();
    assert!(outcome.updated || outcome.current_version.as_deref() == Some(release.version.as_str()));
    let active = select_managed_runtime_paths(paths.clone()).unwrap();
    let ready = status_from_paths(&active);
    assert_eq!(ready.status, "ready");
    assert_eq!(ready.version.as_deref(), Some(release.version.as_str()));
    assert!(paths.python_install_dir.read_dir().unwrap().next().is_some(), "Python must be provisioned by the bundled bootstrap");
    assert!(!paths.tool_dir.join("hermes-agent").exists(), "legacy PyPI bootstrap must not be installed first");
    setup_profiles_at(&active, "qwen3.5:0.8b", true).expect("the actual native profile manager must configure the pair");
    let bindings: Value = serde_json::from_slice(&fs::read(active.hermes_home.join("runtime/assistant-companion.json")).unwrap()).unwrap();
    assert_eq!(bindings["companionModel"], "qwen3.5:0.8b");
    assert_eq!(bindings["workerModel"], "qwen3.5:0.8b");
    assert_eq!(bindings["checkIns"]["enabled"], false);
    assert!(!active.hermes_home.join("profiles/assistant-coder").exists());
    assert!(!active.hermes_home.join("profiles/assistant-researcher").exists());
    if env::var("ASSISTANT_HERMES_NATIVE_CONVERSATION_VERSION").as_deref() == Ok("1") {
        assert_eq!(ready.version.as_deref(), Some(HERMES_NATIVE_QUALIFIED_VERSION));
        let installed = read_managed_release(&active).unwrap();
        let source = managed_release_source(&active.hermes_home, &installed).unwrap();
        let stamp: Value = serde_json::from_slice(&fs::read(source.join("install-stamp.json")).unwrap()).unwrap();
        assert_eq!(stamp["commit"], HERMES_NATIVE_QUALIFIED_COMMIT);
        assert_eq!(stamp["baseVersion"], HERMES_NATIVE_QUALIFIED_VERSION);
        assert_eq!(stamp["dirty"], false, "An enclosing application checkout is not Hermes provenance");
        assert_eq!(stamp["branch"], "");
        assert_eq!(stamp["updateMechanism"], "external", "Avatar owns managed release activation");
        assert_eq!(stamp["runtimeDir"], source.join(".hermes-runtime").to_string_lossy().as_ref());
        assert!(source.join(".hermes-runtime/facts.json").is_file(), "Native tool state must belong to this staged release");
        assert!(!active.hermes_home.join("tools/facts.json").exists(), "Staging must not publish into a shared profile tool store");
        let verify = r#"
import hermes_bootstrap, sqlite3
from pm import check, enabled_extras
from hermes_state_wal import is_sqlite_wal_reset_vulnerable
assert not check(include_venv=False), 'native required tool closure is incomplete'
extras = set(enabled_extras())
assert {'web', 'acp', 'computer-use'} <= extras
assert 'all' not in extras and not extras.intersection({'voice', 'tts-premium', 'wake-openwakeword'})
assert not is_sqlite_wal_reset_vulnerable(), 'native interpreter links unsafe SQLite'
print('NATIVE_INSTALL_READY')
"#;
        assert!(probe_stdout_with_env(&hermes_python_path(&active), &["-c", verify],
            StdDuration::from_secs(30), &scoped_env(&active)).unwrap().contains("NATIVE_INSTALL_READY"));
    }
    let (doctor_exit_success, doctor) = probe_output_with_env(&active.hermes_path, &["doctor"], StdDuration::from_secs(30), &scoped_env(&active)).expect("native doctor must complete");
    assert!(doctor.contains("Hermes"));
    fs::write(root.join("qualification.json"), json!({"version":ready.version,"tag":release.tag,"managedPython":true,"nativeDoctorCompleted":true,"doctorExitSuccess":doctor_exit_success,"doctorFindings":doctor.contains("Found "),"readiness":"runtime-only; inference and clean-machine qualification are separate"}).to_string()).unwrap();
}

#[tokio::test]
#[ignore = "requires the prior isolated real installation and an installed local smoke model"]
async fn newly_installed_hermes_completes_an_actual_readiness_turn() {
    let root = PathBuf::from(env::var_os("ASSISTANT_TEST_HERMES_INSTALL_ROOT").expect("provide the isolated installation evidence directory"));
    let home = root.join("hermes/home");
    let release = read_managed_release_home(&home).expect("the installer must have committed a real release");
    let bin = managed_release_source(&home, &release).unwrap().join("venv").join(bin_directory());
    let paths = HermesPaths {
        uv_path: root.join("unused-uv"), rg_path: root.join("bin/rg"), fabric_path: root.join("unused-fabric"),
        fabric_secret_dir: root.join("secrets"), fabric_database: root.join("fabric.sqlite"), app_bin_dir: root.join("bin"),
        python_install_dir: root.join("python"), tool_dir: root.join("tools"), tool_bin_dir: bin.clone(), cache_dir: root.join("cache"),
        hermes_home: home, hermes_path: bin.join(executable_name("hermes")), hermes_acp_path: bin.join(executable_name("hermes-acp")), bundled_rg_candidates: vec![],
    };
    let endpoint = crate::llm_backend::ollama_endpoint();
    let model = "qwen3.5:0.8b".to_string();
    crate::managed_ollama::load_model_at(&model, &endpoint, true, None, None).await.expect("Ollama must serve the smoke model with Hermes' context");
    // Exercise the actual selected profile configurations in a fresh state home,
    // rather than override the model only inside the successful probe agent.
    let profile_home = tempfile::Builder::new().prefix("avatar-profile-readiness-").tempdir().unwrap().keep();
    println!("Profile readiness evidence: {}", profile_home.display());
    let mut configured = paths.clone(); configured.hermes_home = profile_home.join("home");
    create_scoped_dirs(&configured).unwrap();
    write_provider_config(&configured, Some(&model)).unwrap();
    setup_profiles_at(&configured, &model, true).unwrap();
    let worker = verify_profile_turn_at(&configured, "default").expect("execution profile must use the verified model");
    let companion = verify_profile_turn_at(&configured, "assistant-companion").expect("companion profile must use the verified model");
    assert_eq!(worker["model"], model); assert_eq!(companion["model"], model);
    for proof in [&worker, &companion] { assert_eq!(proof["assistantTurnCompleted"], true); assert_eq!(proof["toolCalling"], true); assert_eq!(proof["streaming"], true); assert_eq!(proof["effectiveContext"], 65536); }
    fs::write(root.join("assistant-turn-qualified.json"), json!({"model":model,"effectiveContextAtLeast":65536,"nativeHermesTurn":true,"worker":worker,"companion":companion,"isolatedInstallation":true,"cleanMachine":false}).to_string()).unwrap();
}
