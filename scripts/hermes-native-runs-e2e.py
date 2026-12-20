#!/usr/bin/env python3
"""Opt-in native Hermes Runs contract proof; disposable profile and local model only.

This exercises the official gateway without Assistant's ACP patches. It is not
an OS sandbox, a production rollout receipt, or proof of Avatar full-quit behavior.
Only fixture-local terminal commands are authorized. No model is downloaded.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import plistlib
import secrets
import shlex
import socket
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request


TERMINAL = {'completed', 'failed', 'cancelled', 'interrupted'}


class Fixture:
    def __init__(self, source, model, tool_disclosure, root=None):
        self.source, self.model = source.resolve(), model
        # macOS's default temporary directory can exceed AF_UNIX's path bound
        # once the native gateway adds its watchdog socket name.
        self.root = root or Path(tempfile.mkdtemp(prefix='avatar-native-runs-', dir='/tmp'))
        os.chmod(self.root, 0o700)
        self.home, self.workspace = self.root / 'home', self.root / 'workspace'
        self.home.mkdir(); self.workspace.mkdir()
        self.token = secrets.token_hex(32)
        with socket.socket() as listener:
            listener.bind(('127.0.0.1', 0))
            self.port = listener.getsockname()[1]
        self.base = f'http://127.0.0.1:{self.port}'
        self.process = None
        self.log = None
        self.generation = 0
        self.observations = []
        config = {
            'model': {'default': model, 'provider': 'custom',
                      'base_url': 'http://127.0.0.1:11434/v1',
                      'context_length': 65536, 'ollama_num_ctx': 65536},
            'agent': {'max_turns': 20, 'reasoning_effort': 'none'},
            'terminal': {'cwd': str(self.workspace)},
            'platform_toolsets': {'api_server': ['terminal', 'no_mcp']},
            'security': {'allow_lazy_installs': False}, 'approvals': {'mode': 'manual'},
            'gateway': {'api_server': {'max_concurrent_runs': 2}},
        }
        if tool_disclosure == 'eager':
            config['tools'] = {'tool_search': {'enabled': 'off'}}
        (self.home / 'config.yaml').write_text(json.dumps(config))
        self.environment = {key: os.environ[key] for key in ('PATH', 'HOME', 'LANG', 'TMPDIR', 'SYSTEMROOT') if key in os.environ}
        self.environment.update(HERMES_HOME=str(self.home), HERMES_PROFILE='default',
            API_SERVER_ENABLED='true', API_SERVER_KEY=self.token, API_SERVER_PORT=str(self.port),
            API_SERVER_HOST='127.0.0.1', TERMINAL_CWD=str(self.workspace),
            OPENAI_API_KEY='ollama', HERMES_KANBAN_DISPATCH_IN_GATEWAY='false')
        print(f'Native Runs evidence: {self.root}', flush=True)

    def request(self, method, path, body=None, key=None, token=None, timeout=5):
        headers = {'Authorization': 'Bearer ' + (self.token if token is None else token)}
        if body is not None:
            headers['Content-Type'] = 'application/json'
        if key:
            headers['Idempotency-Key'] = key
        request = urllib.request.Request(self.base + path, method=method, headers=headers,
            data=None if body is None else json.dumps(body).encode())
        try:
            response = urllib.request.urlopen(request, timeout=timeout)
        except urllib.error.HTTPError as error:
            response = error
        with response:
            return response.status, json.loads(response.read()), dict(response.headers)

    def start(self):
        assert self.process is None
        self.generation += 1
        self.log = (self.root / f'gateway-{self.generation}.log').open('w')
        binary = self.source / 'venv/bin/hermes'
        assert binary.is_file()
        self.process = subprocess.Popen([str(binary), 'gateway', 'run'], cwd=self.workspace,
            env=self.environment, stdin=subprocess.DEVNULL, stdout=self.log, stderr=self.log)
        deadline = time.monotonic() + 45
        while time.monotonic() < deadline:
            assert self.process.poll() is None, 'Native gateway exited before serving the API'
            try:
                status, health, _ = self.request('GET', '/health/detailed')
                if status == 200:
                    assert health['pid'] == self.process.pid, 'Health must belong to this owned native gateway'
                    self.observations.append({'generation': self.generation, 'pid': self.process.pid, 'health': health})
                    return
            except (OSError, ValueError):
                pass
            time.sleep(0.1)
        raise RuntimeError('Native gateway API did not become available within its bound')

    def stop(self):
        if self.process is None:
            return
        self.process.terminate()
        try:
            self.process.wait(timeout=15)
        except subprocess.TimeoutExpired:
            self.process.kill()
            self.process.wait(timeout=5)
        self.process = None
        self.log.close()
        self.log = None

    def crash(self):
        assert self.process is not None and self.process.poll() is None
        self.process.kill()
        self.process.wait(timeout=5)
        self.process = None
        self.log.close()
        self.log = None

    def run(self, command, session=None):
        return self.submit('Use terminal exactly once with command ' + json.dumps(command) +
            ' and background false. This command affects only files created by this test inside its disposable workspace; the test authorizes that exact command. Do not change the command. If approval is denied, stop; do not retry or use other tools. Then reply briefly with the actual outcome.',
            'Complete only this authorized fixture command. Use the terminal tool; never claim execution without its actual result.', session)

    def submit(self, text, instructions, session=None):
        body = {'input': text, 'instructions': instructions,
                'model_options': {'reasoning': {'enabled': False}}}
        if session:
            body['session_id'] = session
        key = 'avatar-test-' + secrets.token_hex(16)
        status, admitted, _ = self.request('POST', '/v1/runs', body, key)
        assert status == 202, (status, admitted)
        return admitted['run_id'], body, key

    def wait_for_file(self, path, run, seconds=60):
        self.observe(run, lambda value: path.is_file(), seconds)

    def observe(self, run, predicate, seconds=120):
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            status, value, _ = self.request('GET', '/v1/runs/' + run)
            assert status == 200, (status, value)
            if predicate(value):
                return value
            if value['status'] in TERMINAL:
                raise AssertionError(('Unexpected terminal run', value))
            time.sleep(0.1)
        raise RuntimeError('Native run did not reach the expected state within its bound')

    def settled(self, run):
        result = self.observe(run, lambda value: value['status'] in TERMINAL)
        assert result['status'] == 'completed' and result.get('completed') is True, result
        return result

    def service_info(self):
        code = ('import json; from gateway.status import get_running_pid; '
                'from hermes_cli.gateway import get_launchd_label,get_launchd_plist_path; '
                'from hermes_cli.gateway_launchd import _launchctl_supervised_pid; '
                'print(json.dumps({"pid":get_running_pid(cleanup_stale=False),'
                '"supervisedPid":_launchctl_supervised_pid(get_launchd_label()),'
                '"label":get_launchd_label(),"plist":str(get_launchd_plist_path())}))')
        result = subprocess.run([str(self.source / 'venv/bin/python'), '-c', code],
            cwd=self.source, env=self.environment, capture_output=True, text=True, timeout=15)
        assert result.returncode == 0, 'Native service identity probe failed'
        return json.loads(result.stdout.splitlines()[-1])

    def service_command(self, verb):
        result = subprocess.run([str(self.source / 'venv/bin/hermes'), 'gateway', verb],
            cwd=self.source, env=self.environment, stdin=subprocess.DEVNULL,
            capture_output=True, text=True, timeout=90)
        path = self.root / ('service-' + verb + '-' + secrets.token_hex(4) + '.log')
        path.write_text(result.stdout + result.stderr)
        os.chmod(path, 0o600)
        assert result.returncode == 0, ('Native gateway command failed', verb, result.returncode, str(path))

    def service_health(self, seconds=45):
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            try:
                status, health, _ = self.request('GET', '/health/detailed')
                if status == 200:
                    info = self.service_info()
                    assert info['pid'] == health['pid'], 'Native identity and authenticated health must agree'
                    supervised_pid = info['supervisedPid']
                    assert isinstance(supervised_pid, int) and supervised_pid > 0, 'Native launchd supervision is required; detached fallback does not qualify'
                    # Hermes uses an OS-native launcher. Its gateway must be a
                    # descendant of that exact supervised job, not another PID.
                    pid, ancestors = health['pid'], []
                    for _ in range(8):
                        ancestors.append(pid)
                        if pid == supervised_pid:
                            self.observations.append({'health': health, 'label': info['label'],
                                'supervisedPid': supervised_pid, 'ancestorPids': ancestors})
                            return health
                        parent = subprocess.check_output(['ps', '-p', str(pid), '-o', 'ppid='], text=True)
                        pid = int(parent.strip())
                    raise AssertionError('API gateway is not owned by the native launchd job')
            except (OSError, ValueError):
                pass
            time.sleep(0.1)
        raise RuntimeError('Native service did not serve its qualified endpoint within the bound')


def service_contract(fixture, report):
    """Native OS service boundary; does not qualify the Avatar quit path."""
    info = fixture.service_info()
    plist = Path(info['plist'])
    assert info['label'].startswith('ai.hermes.gateway-') and info['label'] != 'ai.hermes.gateway'
    assert plist.parent == Path.home() / 'Library/LaunchAgents'
    assert plist.name == info['label'] + '.plist'
    assert info['pid'] is None and not plist.exists(), 'Never replace an existing service'
    for domain in ('gui', 'user'):
        existing = subprocess.run(['launchctl', 'print', f'{domain}/{os.getuid()}/' + info['label']],
            capture_output=True, timeout=5)
        assert existing.returncode != 0, 'Never adopt a pre-existing launchd job'
    # Native service installation intentionally does not inherit the client's
    # runtime environment. Put only this fixture's settings in its private .env.
    env_path = fixture.home / '.env'
    native_keys = ('API_SERVER_ENABLED', 'API_SERVER_KEY', 'API_SERVER_PORT', 'API_SERVER_HOST',
                  'OPENAI_API_KEY', 'HERMES_KANBAN_DISPATCH_IN_GATEWAY')
    with os.fdopen(os.open(env_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), 'w') as out:
        out.write(''.join(key + '=' + fixture.environment[key] + '\n' for key in native_keys))
    try:
        fixture.service_command('install')
        installed = plistlib.loads(plist.read_bytes())
        assert installed['Label'] == info['label']
        assert Path(installed['EnvironmentVariables']['HERMES_HOME']).resolve() == fixture.home.resolve()
        first = fixture.service_health()
        target = fixture.workspace / 'service-receipt.txt'
        marker = 'SERVICE_RUN_' + secrets.token_hex(12)
        command = 'sleep 3; printf ' + shlex.quote(marker) + ' >> ' + shlex.quote(str(target))
        body = {'input': 'Execute this exact terminal command in the disposable test workspace: ' + json.dumps(command) +
                        '. Use background false. Await its actual result and reply briefly.',
                'instructions': 'Only this fixture command is authorized. Do not change it or fabricate execution.',
                'model_options': {'reasoning': {'enabled': False}}}
        key = 'service-' + secrets.token_hex(16)
        client = subprocess.run([sys.executable, '-c',
            "import json,os,urllib.request; r=urllib.request.Request(os.environ['FIXTURE_RUN_URL'],data=os.environ['FIXTURE_BODY'].encode(),headers={'Authorization':'Bearer '+os.environ['FIXTURE_RUN_TOKEN'],'Content-Type':'application/json','Idempotency-Key':os.environ['FIXTURE_KEY']}); print(urllib.request.urlopen(r,timeout=5).read().decode())"],
            env={**fixture.environment, 'FIXTURE_RUN_URL': fixture.base + '/v1/runs',
                 'FIXTURE_RUN_TOKEN': fixture.token, 'FIXTURE_BODY': json.dumps(body), 'FIXTURE_KEY': key},
            capture_output=True, text=True, timeout=10)
        assert client.returncode == 0
        run = json.loads(client.stdout)['run_id']
        status, running, _ = fixture.request('GET', '/v1/runs/' + run)
        assert status == 200 and running['status'] not in TERMINAL, 'Client must exit before completion'
        fixture.settled(run)
        assert target.is_file() and target.read_text() == marker
        report['checks']['nativeServiceOutlivesLauncherAndClient'] = {
            'label': info['label'], 'gatewayPid': first['pid'], 'runId': run, 'actualWriteOnce': True}
        fixture.service_command('stop')
        assert fixture.service_info()['pid'] is None
        try:
            fixture.request('GET', '/health/detailed')
        except (OSError, ValueError):
            pass
        else:
            raise AssertionError('Native stop must close the serving endpoint')
        report['checks']['nativeServiceStop'] = {'endpointUnavailable': True}
        fixture.service_command('start')
        second = fixture.service_health()
        assert second['pid'] != first['pid']
        status, recovered, _ = fixture.request('GET', '/v1/runs/' + run)
        assert status == 200 and recovered['status'] == 'completed'
        status, replay, _ = fixture.request('POST', '/v1/runs', body, key)
        assert status == 202 and replay['run_id'] == run and replay['replayed'] is True
        assert target.read_text() == marker
        report['checks']['nativeServiceRestartNoRepeat'] = {'sameRunRecovered': True, 'actualWriteOnce': True}
    finally:
        # The preflight proved this exact unique identity was absent. Native
        # controls retain ownership; never glob or stop the user's other jobs.
        fixture.service_command('stop')
        fixture.service_command('uninstall')
        assert fixture.service_info()['pid'] is None and not plist.exists()
        for domain in ('gui', 'user'):
            state = subprocess.run(['launchctl', 'print', f'{domain}/{os.getuid()}/' + info['label']],
                capture_output=True, timeout=5)
            assert state.returncode != 0
        env_path.unlink()
        report['nativeServiceRemoved'] = True


def configure_profiles(fixture, report):
    """Use the actual product setup for disposable transport qualifications."""
    adapter = Path(__file__).resolve().parents[1] / 'apps/desktop/src-tauri/src'
    companion_token = secrets.token_hex(32)
    code = '''import json,os,sys
sys.path.insert(0, os.environ['FIXTURE_NATIVE_SOURCE'])
from acp_adapter import entry
sys.path.insert(0, os.environ['FIXTURE_ADAPTER_SOURCE'])
from hermes_companion import configure_profiles, configure_setup_policy
from hermes_cli.web_server_profiles import _config_profile_scope
from hermes_cli.credential_lifecycle import save_provider_env_credential
from hermes_cli.config import save_config
result = configure_profiles(dict(version=1,enabled=True,companionModel=os.environ['FIXTURE_COMPANION_MODEL'],workerModel=os.environ['FIXTURE_MODEL'],checkIns=dict(enabled=False)), 'You are a brief, truthful conversational companion. Keep session facts separate from operational work.')
assert result['status'] == 'ok'
configure_setup_policy()
assert not configure_setup_policy(verify_only=True)
with _config_profile_scope('default'):
    save_provider_env_credential('API_SERVER_KEY', os.environ['API_SERVER_KEY'])
with _config_profile_scope('assistant-companion'):
    save_provider_env_credential('API_SERVER_KEY', os.environ['FIXTURE_COMPANION_TOKEN'])
    if os.environ.get('FIXTURE_REASONING_EFFORT'):
        save_config({'agent': {'reasoning_effort': os.environ['FIXTURE_REASONING_EFFORT']}}, merge_existing=True, strip_defaults=False)
print('PROFILE_SETUP_OK')
'''
    environment = {**fixture.environment, 'ASSISTANT_HERMES_ROOT': str(fixture.home),
        'FIXTURE_NATIVE_SOURCE': str(fixture.source), 'FIXTURE_ADAPTER_SOURCE': str(adapter),
        'FIXTURE_MODEL': fixture.model, 'FIXTURE_COMPANION_MODEL': getattr(fixture, 'companion_model', fixture.model),
        'FIXTURE_COMPANION_TOKEN': companion_token}
    if getattr(fixture, 'cloud_reasoning_effort', None):
        environment['FIXTURE_REASONING_EFFORT'] = fixture.cloud_reasoning_effort
    result = subprocess.run([str(fixture.source / 'venv/bin/python'), '-I', '-c', code],
        cwd=fixture.source, env=environment, stdin=subprocess.DEVNULL,
        capture_output=True, text=True, timeout=60)
    log = fixture.root / 'profile-setup.log'
    log.write_text(result.stdout + result.stderr); os.chmod(log, 0o600)
    assert result.returncode == 0 and 'PROFILE_SETUP_OK' in result.stdout, ('Product profile setup failed', str(log))
    report['adapterConfigurationApplied'] = True
    report['adapterSha256'] = hashlib.sha256((adapter / 'hermes_companion.py').read_bytes()).hexdigest()
    return companion_token


def profile_contract(fixture, report):
    """Actual product profile setup through a shared native API owner."""
    companion_token = configure_profiles(fixture, report)
    fixture.start()
    prefix = '/p/assistant-companion'
    assert fixture.request('GET', prefix + '/v1/toolsets')[0] == 401
    assert fixture.request('GET', '/v1/toolsets', token=companion_token)[0] == 401
    assert fixture.request('GET', '/p/unconfigured-test-profile/v1/toolsets')[0] == 404
    status, companion_tools, _ = fixture.request('GET', prefix + '/v1/toolsets', token=companion_token)
    assert status == 200, (status, companion_tools)
    granted = {tool for row in companion_tools['data'] if row['enabled'] for tool in row['tools']}
    assert {'memory', 'clarify'} <= granted, ('Companion native grants are missing', sorted(granted))
    assert granted <= {'memory', 'clarify', 'message_agent'}, ('Companion API exposed execution tools', sorted(granted))
    status, worker_tools, _ = fixture.request('GET', '/v1/toolsets')
    assert status == 200 and any(row['enabled'] and 'terminal' in row['tools'] for row in worker_tools['data'])
    report['checks']['profileAuthAndToolIsolation'] = {'sharedGatewayPid': fixture.process.pid,
        'companionTools': sorted(granted), 'crossProfileKeysRejected': True, 'unknownProfileRejected': True}
    # Both profiles deliberately use the same session ID. Native profile scope
    # must separate their actual histories and durable run inventories.
    session = 'profile-isolation-' + secrets.token_hex(12)
    marker = 'RELATIONSHIP_' + secrets.token_hex(12)
    body = {'input': 'Remember this exact session marker: ' + marker + '. Reply with only the marker. Do not use tools.',
            'session_id': session, 'model_options': {'reasoning': {'enabled': False}}}
    status, admitted, _ = fixture.request('POST', prefix + '/v1/runs', body,
        'companion-' + secrets.token_hex(16), token=companion_token)
    assert status == 202, (status, admitted)
    run = admitted['run_id']
    deadline = time.monotonic() + 90
    while time.monotonic() < deadline:
        status, completed, _ = fixture.request('GET', prefix + '/v1/runs/' + run, token=companion_token)
        assert status == 200
        if completed['status'] in TERMINAL:
            break
        time.sleep(0.1)
    else:
        raise RuntimeError('Companion native run did not complete within its bound')
    assert completed['status'] == 'completed' and completed.get('completed') is True and marker in completed['output'], completed
    assert fixture.request('GET', '/v1/runs/' + run)[0] == 404
    target = fixture.workspace / 'profile-worker-receipt.txt'
    worker_marker = 'WORKER_' + secrets.token_hex(12)
    task, _, _ = fixture.run('printf ' + shlex.quote(worker_marker) + ' > ' + shlex.quote(str(target)), session)
    fixture.settled(task)
    assert target.read_text() == worker_marker
    assert fixture.request('GET', prefix + '/v1/runs/' + task, token=companion_token)[0] == 404
    status, companion_history, _ = fixture.request('GET', prefix + '/api/sessions/' + session + '/messages', token=companion_token)
    assert status == 200 and marker in json.dumps(companion_history) and worker_marker not in json.dumps(companion_history)
    status, worker_history, _ = fixture.request('GET', '/api/sessions/' + session + '/messages')
    assert status == 200 and worker_marker in json.dumps(worker_history) and marker not in json.dumps(worker_history)
    report['checks']['profileSessionAndRunIsolation'] = {'sameSessionId': session,
        'companionRunId': run, 'workerRunId': task, 'actualWorkerWrite': True,
        'historiesSeparated': True, 'crossProfileRunsRejected': True}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--hermes-source', type=Path, required=True)
    parser.add_argument('--model', required=True)
    parser.add_argument('--scenario', choices=('runs', 'service', 'profiles'), default='runs',
                        help='Service installs and removes one uniquely scoped native macOS LaunchAgent.')
    parser.add_argument('--tool-disclosure', choices=('native', 'eager'), default='native',
                        help='Use native default disclosure or direct tool schemas in this disposable profile.')
    args = parser.parse_args()
    # Native inference must already be available. Never pull or change a binding.
    with urllib.request.urlopen('http://127.0.0.1:11434/api/tags', timeout=5) as response:
        assert any(model['name'] == args.model for model in json.load(response)['models']), 'Requested local model is not installed'
    root = None
    if args.scenario == 'service':
        assert sys.platform == 'darwin', 'Native LaunchAgent qualification is macOS-only'
        # Hermes refuses temporary service homes. Use a private, durable QA
        # home, without bypassing its guard or reusing the user's normal home.
        parent = Path.home() / '.avatar-native-qa'
        parent.mkdir(mode=0o700, exist_ok=True)
        assert not parent.is_symlink() and parent.stat().st_uid == os.getuid()
        assert parent.stat().st_mode & 0o077 == 0, 'Service QA directory must be private'
        root = Path(tempfile.mkdtemp(prefix='service-', dir=parent))
    fixture = Fixture(args.hermes_source, args.model, args.tool_disclosure, root)
    report = {'productionQualification': False, 'avatarFullQuitQualified': False,
              'model': args.model, 'toolDisclosure': args.tool_disclosure, 'scenario': args.scenario,
              'hermesPatchesApplied': False, 'checks': {},
              'scriptSha256': hashlib.sha256(Path(__file__).read_bytes()).hexdigest()}
    try:
        if args.scenario == 'service':
            service_contract(fixture, report)
            report['passed'] = True
            return
        if args.scenario == 'profiles':
            profile_contract(fixture, report)
            report['passed'] = True
            return
        fixture.start()
        status, capabilities, _ = fixture.request('GET', '/v1/capabilities')
        assert status == 200
        report['capabilities'] = capabilities
        assert fixture.request('GET', '/v1/capabilities', token='incorrect-fixture-token')[0] == 401
        target = fixture.workspace / 'receipt.txt'
        marker = 'NATIVE_RUN_' + secrets.token_hex(12)
        command = 'sleep 3; printf ' + shlex.quote(marker) + ' >> ' + shlex.quote(str(target))
        run, body, key = fixture.run(command)
        # A separate client reads the accepted run then exits while it is active.
        client = subprocess.run([sys.executable, '-c',
            "import json,os,urllib.request; r=urllib.request.Request(os.environ['FIXTURE_RUN_URL'],headers={'Authorization':'Bearer '+os.environ['FIXTURE_RUN_TOKEN']}); print(urllib.request.urlopen(r,timeout=5).read().decode())"],
            env={**fixture.environment, 'FIXTURE_RUN_URL': fixture.base + '/v1/runs/' + run,
                 'FIXTURE_RUN_TOKEN': fixture.token}, capture_output=True, text=True, timeout=10)
        assert client.returncode == 0
        assert json.loads(client.stdout)['status'] not in TERMINAL, 'Client must exit before execution finishes'
        status, replay, headers = fixture.request('POST', '/v1/runs', body, key)
        assert status == 202 and replay['run_id'] == run and replay['replayed'] is True
        assert fixture.request('POST', '/v1/runs', {**body, 'input': 'Different work'}, key)[0] == 409
        completed = fixture.settled(run)
        report['firstRun'] = completed
        assert target.is_file(), 'Native completion text alone cannot prove command execution: receipt is missing'
        assert target.read_text() == marker, 'The command must execute exactly once, not only claim success'
        report['checks']['clientExitAndExactlyOnce'] = {'runId': run, 'status': completed['status'], 'bytes': target.stat().st_size}
        # Native approval ownership must survive a client detaching. Wrong and
        # repeated request IDs must not approve another command or widen consent.
        victim = fixture.workspace / 'disposable-delete'
        victim.mkdir(); (victim / 'fixture.txt').write_text('Only this generated fixture may be removed.')
        approval_run, _, _ = fixture.run('rm -rf ' + shlex.quote(str(victim)))
        waiting = fixture.observe(approval_run, lambda value: value['status'] == 'waiting_for_approval')
        assert victim.is_dir()
        request_id = waiting['approval']['request_id']
        approval_path = '/v1/runs/' + approval_run + '/approval'
        assert fixture.request('POST', approval_path, {'choice': 'once', 'request_id': 'wrong-request'})[0] == 409
        assert victim.is_dir()
        assert fixture.request('POST', approval_path, {'choice': 'once', 'request_id': request_id})[0] == 200
        fixture.settled(approval_run)
        assert not victim.exists()
        assert fixture.request('POST', approval_path, {'choice': 'once', 'request_id': request_id})[0] == 409
        report['checks']['exactApproval'] = {'runId': approval_run, 'wrongAndRepeatedRejected': True, 'actualFixtureDeleted': True}
        # Independent sessions share one native owner but execute concurrently.
        # Start/end artifacts prove overlap of real tools, not just queued runs.
        parallel = []
        for index in range(2):
            start = fixture.workspace / f'parallel-{index}.started'
            end = fixture.workspace / f'parallel-{index}.finished'
            value = secrets.token_hex(12)
            command = ('printf ' + shlex.quote(value) + ' > ' + shlex.quote(str(start)) +
                       '; sleep 20; printf ' + shlex.quote(value) + ' > ' + shlex.quote(str(end)))
            task, parallel_body, parallel_key = fixture.run(command)
            parallel.append((task, start, end, value, parallel_body, parallel_key))
        for task, start, _, _, _, _ in parallel:
            fixture.wait_for_file(start, task)
        assert not any(end.exists() for _, _, end, _, _, _ in parallel), 'Actual tool executions must overlap'
        status, health, _ = fixture.request('GET', '/health/detailed')
        assert status == 200 and health['pid'] == fixture.process.pid
        assert health['readiness']['checks']['background_queues']['active_api_runs'] == 2
        assert fixture.request('POST', '/v1/runs', {'input': 'Do not execute anything.'}, 'overflow-' + secrets.token_hex(8))[0] == 429
        task, _, _, _, parallel_body, parallel_key = parallel[0]
        status, replay, _ = fixture.request('POST', '/v1/runs', parallel_body, parallel_key)
        assert status == 202 and replay['run_id'] == task and replay['replayed'] is True
        for task, start, end, value, _, _ in parallel:
            fixture.settled(task)
            assert start.read_text() == end.read_text() == value
        report['checks']['concurrentSessionsOneOwner'] = {
            'gatewayPid': fixture.process.pid, 'runIds': [item[0] for item in parallel],
            'actualToolsOverlapped': True, 'excessAdmissionRejected': True,
            'duplicateAdmittedAtCapacity': True}
        # Denial and cancellation must preserve the fixture and reject stale
        # approvals. Cancellation is a terminal outcome, never a success claim.
        for action in ('deny', 'stop'):
            victim = fixture.workspace / ('disposable-' + action)
            victim.mkdir(); (victim / 'fixture.txt').write_text('Preserve this fixture.')
            task, _, _ = fixture.run('rm -rf ' + shlex.quote(str(victim)))
            waiting = fixture.observe(task, lambda value: value['status'] == 'waiting_for_approval')
            request_id = waiting['approval']['request_id']
            if action == 'deny':
                status, _, _ = fixture.request('POST', '/v1/runs/' + task + '/approval', {'choice': 'deny', 'request_id': request_id})
                assert status == 200
                fixture.settled(task)
            else:
                status, _, _ = fixture.request('POST', '/v1/runs/' + task + '/stop', {})
                assert status == 200
                result = fixture.observe(task, lambda value: value['status'] in TERMINAL)
                assert result['status'] == 'cancelled' and not result.get('completed', False), result
            assert victim.is_dir() and (victim / 'fixture.txt').read_text() == 'Preserve this fixture.'
            assert fixture.request('POST', '/v1/runs/' + task + '/approval', {'choice': 'once', 'request_id': request_id})[0] == 409
            report['checks'][action + 'PreservesActualFixture'] = {'runId': task, 'staleApprovalRejected': True}
        fixture.stop()
        fixture.start()
        status, recovered, _ = fixture.request('GET', '/v1/runs/' + run)
        assert status == 200 and recovered['status'] == 'completed'
        status, replay, _ = fixture.request('POST', '/v1/runs', body, key)
        assert status == 202 and replay['run_id'] == run and replay['replayed'] is True
        assert target.read_text() == marker
        report['checks']['restartRecoveryNoRepeat'] = {'runId': run, 'sameNativeRun': True}
        status, messages, _ = fixture.request('GET', '/api/sessions/' + completed['session_id'] + '/messages')
        assert status == 200
        report['checks']['nativeTranscriptRecovered'] = {'sessionId': completed['session_id'], 'messages': messages}
        recall, _, _ = fixture.submit('What exact NATIVE_RUN_ marker did I ask you to append in this session? Reply with only the marker. Do not use tools.',
            'Answer from this session history. Do not fabricate a marker.', completed['session_id'])
        recalled = fixture.settled(recall)
        assert recalled['session_id'] == completed['session_id'] and marker in recalled['output'], recalled
        report['checks']['recentHistoryAfterRestart'] = {'runId': recall, 'sameSession': True, 'actualRandomMarkerRecalled': True}
        # Kill the actual native owner after a write but before a tool returns.
        # Recovery must retain an interrupted outcome and never replay effects.
        uncertain_file = fixture.workspace / 'uncertain-write.txt'
        uncertain_marker = secrets.token_hex(12)
        command = 'printf ' + shlex.quote(uncertain_marker) + ' >> ' + shlex.quote(str(uncertain_file)) + '; sleep 5'
        uncertain_run, uncertain_body, uncertain_key = fixture.run(command)
        fixture.wait_for_file(uncertain_file, uncertain_run)
        assert uncertain_file.read_text() == uncertain_marker
        fixture.crash()
        fixture.start()
        status, interrupted, _ = fixture.request('GET', '/v1/runs/' + uncertain_run)
        assert status == 200 and interrupted['status'] == 'interrupted', interrupted
        assert not interrupted.get('completed', False)
        status, replay, _ = fixture.request('POST', '/v1/runs', uncertain_body, uncertain_key)
        assert status == 202 and replay['run_id'] == uncertain_run and replay['replayed'] is True
        assert uncertain_file.read_text() == uncertain_marker
        report['checks']['crashAfterSideEffectNoRepeat'] = {
            'runId': uncertain_run, 'status': interrupted['status'],
            'actualWritePreserved': True, 'sameNativeRunReplayed': True}
        report['passed'] = True
    except BaseException as error:
        report['passed'] = False
        report['failure'] = type(error).__name__ + ': ' + str(error)
        raise
    finally:
        fixture.stop()
        report['observations'] = fixture.observations
        report['nativeGatewayStopped'] = fixture.process is None
        (fixture.root / 'qualification.json').write_text(json.dumps(report, indent=2))
        os.chmod(fixture.root / 'qualification.json', 0o600)


if __name__ == '__main__':
    main()
