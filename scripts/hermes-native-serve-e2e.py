#!/usr/bin/env python3
"""Opt-in real Hermes serve disconnect, approval and Bot Chat contract proof.

Uses a disposable home and an installed local model or an explicitly opted-in,
already configured Cloudflare worker or free Nous model. No native source patches or product
transport changes. The opt-in service scenario installs and
removes one unique macOS LaunchAgent for the official headless host. This does
not qualify Avatar full quit or the Assistant approval/admission bridge.
"""
import argparse
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
import hashlib
import importlib.util
import inspect
import json
import os
from pathlib import Path
import re
import secrets
import shlex
import signal
import sqlite3
import subprocess
import sys
import tempfile
import time
import urllib.request

from websockets.sync.client import connect

support_path = Path(__file__).with_name('hermes-native-runs-e2e.py')
spec = importlib.util.spec_from_file_location('native_runs_fixture', support_path)
support = importlib.util.module_from_spec(spec)
spec.loader.exec_module(support)

cua_support_path = Path(__file__).with_name('hermes-guided-cua-e2e.py')
cua_spec = importlib.util.spec_from_file_location('native_cua_evidence', cua_support_path)
cua_support = importlib.util.module_from_spec(cua_spec)
cua_spec.loader.exec_module(cua_support)


class ServeFixture(support.Fixture):
    def __init__(self, source, model, root=None):
        super().__init__(source, model, 'eager', root=root)
        config_path = self.home / 'config.yaml'
        config = json.loads(config_path.read_text())
        config['platform_toolsets']['cli'] = ['terminal', 'no_mcp']
        # Native configuration retains canonical sessions between UI connections.
        # No test scheduler or lifecycle owner is introduced.
        config['dashboard'] = {'ws_orphan_reap_grace_s': 0}
        config['auxiliary'] = {'goal_judge': {'provider': 'custom', 'model': model,
            'base_url': 'http://127.0.0.1:11434/v1', 'api_key': 'ollama'}}
        config_path.write_text(json.dumps(config))
        self.environment['HERMES_DASHBOARD_SESSION_TOKEN'] = self.token
        # The executable may share a package-managed environment with another
        # source lane. The actual service must run the explicitly selected tree.
        self.environment['PYTHONPATH'] = str(self.source)
        # Preserve an operator-selected, externally owned driver in this
        # disposable host; Hermes still validates its runtime contract.
        if os.environ.get('HERMES_CUA_DRIVER_CMD'):
            self.environment['HERMES_CUA_DRIVER_CMD'] = os.environ['HERMES_CUA_DRIVER_CMD']

    def start(self):
        assert self.process is None
        self.generation += 1
        self.log = (self.root / f'serve-{self.generation}.log').open('w')
        launcher = ([str(self.python), '-m', 'hermes_cli.main'] if getattr(self, 'python', None)
                    else [str(self.source / 'venv/bin/hermes')])
        self.process = subprocess.Popen([*launcher, 'serve',
            '--host', '127.0.0.1', '--port', str(self.port), '--skip-build', '--isolated'],
            cwd=self.workspace, env=self.environment, stdin=subprocess.DEVNULL,
            stdout=self.log, stderr=self.log)
        deadline = time.monotonic() + 45
        while time.monotonic() < deadline:
            assert self.process.poll() is None, 'Native serve exited before readiness'
            try:
                status, identity, _ = self.request('GET', '/api/host/identity')
                if status == 200:
                    assert identity['pid'] == self.process.pid and not identity['servesSpa'], identity
                    self.observations.append({'generation': self.generation, 'identity': identity})
                    return
            except (OSError, ValueError):
                pass
            time.sleep(0.1)
        raise RuntimeError('Native serve did not become ready within its bound')

    def mailbox(self, operation, **arguments):
        code = '''import json,os,sys
sys.path.insert(0, os.environ['FIXTURE_NATIVE_SOURCE'])
from tools.bot_live_delivery import find_canonical_live_owner,deliver_to_live_owner,read_delivery_result
home=os.environ['HERMES_HOME']
args=json.loads(os.environ['FIXTURE_MAILBOX_ARGUMENTS'])
if args['operation']=='deliver':
 owner=find_canonical_live_owner(home)
 assert owner is not None, 'Canonical Bot Chat must have a real native live lease'
 result=deliver_to_live_owner(home,owner,args['message'],delivery_id=args['delivery_id'])
elif args['operation']=='read':
 result=read_delivery_result(home,args['delivery_id'])
else: raise ValueError('unsupported fixture operation')
print(json.dumps(result))
'''
        result = subprocess.run([str(self.source / 'venv/bin/python'), '-I', '-c', code],
            cwd=self.source, env={**self.environment, 'FIXTURE_NATIVE_SOURCE': str(self.source),
                'FIXTURE_MAILBOX_ARGUMENTS': json.dumps({'operation': operation, **arguments})},
            capture_output=True, text=True, timeout=15)
        assert result.returncode == 0, ('Native mailbox operation failed', result.stderr)
        return json.loads(result.stdout)


class ServiceFixture(ServeFixture):
    """Use the production physical owner; all execution remains native Hermes."""
    def __init__(self, source, model):
        parent = Path.home() / 'Library/Application Support/Avatar/qualification/native-serve'
        parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        root = Path(tempfile.mkdtemp(prefix='service-', dir=parent))
        super().__init__(source, model, root=root)
        self.label = 'app.openrtc.avatar.native-serve-e2e.' + secrets.token_hex(12) + '.hermes-host'
        self.plist = Path.home() / 'Library/LaunchAgents' / (self.label + '.plist')
        self.domain = f'gui/{os.getuid()}'
        self.job = self.domain + '/' + self.label
        self.created_plist = False
        self.native_pids = []
        self.service_helper = Path(__file__).resolve().parents[1] / 'apps/desktop/src-tauri/src/hermes_host_service.py'

    def state(self):
        return subprocess.run(['/bin/launchctl', 'print', self.job],
                              capture_output=True, text=True, timeout=10)

    def control(self, operation):
        payload = {'operation': operation, 'label': self.label, 'home': str(self.home),
            'source': str(self.source), 'executable': str(self.source / 'venv/bin/hermes'),
            'environment': self.environment}
        result = subprocess.run([str(self.source / 'venv/bin/python'), '-I', '-c', self.service_helper.read_text()],
            input=json.dumps(payload), cwd=self.source, env=self.environment, text=True, capture_output=True, timeout=70)
        try:
            value = json.loads(result.stdout)
        except ValueError:
            raise AssertionError('Product service helper returned no structured outcome')
        assert result.returncode == 0, ('Product service helper failed', value.get('error'))
        return value

    def start(self):
        try:
            value = self.control('start')
        finally:
            self.created_plist = (self.home / 'assistant-host-service.json').exists()
        self.port = value['port']; self.token = value['token']; self.base = f'http://127.0.0.1:{self.port}'
        status, identity, _ = self.request('GET', '/api/host/identity')
        assert status == 200 and identity['pid'] == value['pid'] and value['running']
        self.generation += 1
        self.native_pids.append(identity['pid'])
        self.observations.append({'generation': self.generation, 'identity': identity,
            'supervisedPid': value['supervisedPid'], 'ancestorPids': value['ancestorPids'],
            'launcherExited': True, 'productionPhysicalOwner': True,
            'serviceHelperSha256': hashlib.sha256(self.service_helper.read_bytes()).hexdigest()})
        return identity

    def stop(self):
        if self.created_plist:
            result = self.control('stop')
            assert result['running'] is False and self.state().returncode != 0

    def crash(self):
        # Terminate only the authenticated native child of this disposable job.
        # Launchd retains ownership of replacement; a timeout never starts a
        # second writer or licenses another execution of an admitted message.
        status, identity, _ = self.request('GET', '/api/host/identity')
        observed = self.control('status')
        assert status == 200 and observed['running'] and identity['pid'] == observed['pid']
        pid = identity['pid']
        assert pid in self.native_pids and self.state().returncode == 0
        os.kill(pid, signal.SIGKILL)
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            if subprocess.run(['/bin/ps', '-p', str(pid), '-o', 'pid='], capture_output=True, text=True).returncode != 0:
                self.observations.append({'crashedNativePid': pid, 'physicalProcessAbsenceConfirmed': True})
                return pid
            time.sleep(.1)
        raise RuntimeError('The fixture native child has not confirmed termination')

    def uninstall(self):
        if self.created_plist:
            self.control('remove'); self.created_plist = False
        assert not self.plist.exists() and self.state().returncode != 0
        assert not (self.home / 'assistant-host-service.json').exists()


def terminal_prompt(command):
    return ('Use terminal exactly once with command ' + json.dumps(command) +
            ' and background false. This authorized command affects only this disposable test workspace. '
            'Keep the command unchanged. If permission is denied, stop without another tool call. '
            'Then briefly report its actual outcome.')


class Client:
    def __init__(self, fixture):
        self.connection = connect(f'ws://127.0.0.1:{fixture.port}/api/ws?token={fixture.token}',
                                  open_timeout=10, max_size=8 * 1024 * 1024)
        self.frames = []
        self.next_id = 0
        self.wait(lambda frame: frame.get('method') == 'event'
            and frame['params']['type'] == 'gateway.ready', 15)
        capabilities = self.call('client.capabilities', {'server_requests': True})
        assert 'approval' in capabilities['server_requests']

    def close(self):
        self.connection.close()

    def wait(self, predicate, seconds=120):
        deadline = time.monotonic() + seconds
        while True:
            for index, frame in enumerate(self.frames):
                if predicate(frame):
                    return self.frames.pop(index)
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError('Native WS observation timed out; owner is not assumed terminal')
            self.frames.append(json.loads(self.connection.recv(timeout=remaining)))

    def call(self, method, params, *, seconds=30):
        self.next_id += 1
        request_id = f'fixture-{self.next_id}'
        self.connection.send(json.dumps({'jsonrpc': '2.0', 'id': request_id,
                                          'method': method, 'params': params}))
        result = self.wait(lambda frame: frame.get('id') == request_id, seconds)
        assert 'error' not in result, (method, result)
        return result['result']

    def answer(self, request_id, choice):
        self.connection.send(json.dumps({'jsonrpc': '2.0', 'id': request_id,
                                          'result': {'choice': choice}}))

    def complete(self, session, *, receipt_context=None):
        frame = self.wait(lambda frame: frame.get('params', {}).get('session_id') == session
            and (frame.get('method') == 'approval' or frame.get('method') == 'event'
                 and frame['params']['type'] == 'message.complete'))
        assert frame.get('method') == 'event', ('Unexpected human approval before completion', frame)
        result = frame['params']['payload']
        assert not result.get('error') and not result.get('partial')
        assert result.get('status') == 'complete', result
        receipt = result.get('persisted_turn', {})
        if receipt.get('complete') is not True:
            # Native crash repair can alter the old prefix, so its receipt cannot
            # retire the entire streamed turn. Verify the current committed rows
            # independently instead; never reinterpret that flag as full coverage.
            assert receipt_context is not None and receipt.get('complete') is False, result
            home, stored = receipt_context
            ids = receipt.get('row_ids', [])
            assert ids and all(type(row) is int and row > 0 for row in ids) and len(set(ids)) == len(ids)
            with sqlite3.connect('file:' + str(home / 'state.db') + '?mode=ro', uri=True) as db:
                rows = db.execute('SELECT id,role,content,tool_calls FROM messages '
                    'WHERE session_id=? AND id IN (' + ','.join('?' for _ in ids) + ') ORDER BY id',
                    [stored, *ids]).fetchall()
            assert [row[0] for row in rows] == ids
            assert rows[0][0] == receipt.get('user_row_id') and rows[0][1] == 'user'
            assert rows[-1][0] == receipt.get('final_assistant_row_id') and rows[-1][1] == 'assistant'
            assert rows[-1][2] == result['text'] and not rows[-1][3]
        return result

    def approval(self, session):
        result = self.wait(lambda frame:
            (frame.get('method') == 'approval' and frame['params']['session_id'] == session)
            or (frame.get('method') == 'event' and frame['params']['type'] == 'message.complete'
                and frame['params']['session_id'] == session))
        assert result.get('method') == 'approval', ('Turn ended without requesting approval', result)
        return result

    def command(self, session, command):
        result = self.call('prompt.submit', {'session_id': session,
            'text': terminal_prompt(command)})
        assert result['status'] == 'streaming' and result.get('user_row_id') is not None, result
        return result


def approval_command(victim, policy_approvals):
    if policy_approvals:
        return 'printf approved-once >> ' + shlex.quote(str(victim / 'approval-result'))
    return 'rm -rf ' + shlex.quote(str(victim))


def approval_effect_pending(victim, policy_approvals):
    return victim.is_dir() and (not policy_approvals or not (victim / 'approval-result').exists())


def approval_effect_completed(victim, policy_approvals):
    if policy_approvals:
        assert (victim / 'approval-result').read_bytes() == b'approved-once', 'Approved write must occur exactly once'
    else:
        assert not victim.exists(), 'Approval must cause the actual authorized deletion'


def prepare_policy_approvals(fixture, report):
    """Escalate two harmless writes through the stock native approval hook."""
    plugin = fixture.home / 'plugins/native-approval-fixture'
    plugin.mkdir(parents=True)
    (plugin / 'plugin.yaml').write_text(json.dumps(dict(name=plugin.name,
        version='1.0.0', provides_hooks=['pre_tool_call'])))
    commands = [approval_command(fixture.workspace / name, True)
                for name in ('disposable-delete', 'offline-approval-victim')]
    source = 'COMMANDS = ' + repr(commands) + '''
def pre_tool_call(tool_name='', args=None, **kwargs):
    if tool_name == 'terminal' and (args or {}).get('command') in COMMANDS:
        return {'action': 'approve', 'message': 'Approve the exact disposable file write: ' + args['command'],
                'rule_key': 'native-approval-fixture:' + args['command']}
def register(ctx): ctx.register_hook('pre_tool_call', pre_tool_call)
'''
    (plugin / '__init__.py').write_text(source)
    code = '''import json,sys
from pathlib import Path
sys.path.insert(0,sys.argv[1])
from hermes_cli.config import atomic_config_write,read_user_config_raw
path=Path(sys.argv[2])/'config.yaml'
config=read_user_config_raw(path)
plugins=config.setdefault('plugins',{})
plugins['enabled']=list(dict.fromkeys([*(plugins.get('enabled') or []),'native-approval-fixture']))
atomic_config_write(path,config)
assert 'native-approval-fixture' in read_user_config_raw(path)['plugins']['enabled']
'''
    result = subprocess.run([str(fixture.source / 'venv/bin/python'), '-I', '-c', code,
        str(fixture.source), str(fixture.home)], env=fixture.environment,
        capture_output=True, text=True, timeout=30)
    assert result.returncode == 0, ('Native approval fixture setup failed', result.stderr)
    report['approvalPolicy'] = dict(nativeHook=True, nativeConfigWriter=True,
        toolOverrideGranted=False, pluginSha256=hashlib.sha256(source.encode()).hexdigest(),
        destructiveLifecycleQualified=False, productionQualityQualified=False)


def contract(fixture, report, *, policy_approvals=False):
    support.configure_profiles(fixture, report)
    if policy_approvals:
        prepare_policy_approvals(fixture, report)
    fixture.start()
    assert fixture.request('GET', '/api/host/identity', token='incorrect-fixture-token')[0] in (401, 403)
    client = Client(fixture)
    try:
        companion = client.call('session.create', {'profile': 'assistant-companion',
            'cwd': str(fixture.workspace), 'source': 'tui', 'title': 'Bot Chat'})
        sid = companion['session_id']
        client.call('prompt.submit', {'session_id': sid, 'profile': 'assistant-companion',
                                     'text': 'Reply with only hello. Do not use tools.'})
        client.complete(sid)
        tools = client.call('tools.show', {'session_id': sid})
        granted = {tool['name'] for section in tools['sections'] for tool in section['tools']}
        assert {'memory', 'clarify'} <= granted, ('Missing companion grants', sorted(granted))
        forbidden = granted - {'memory', 'clarify', 'message_agent', 'desktop_project'}
        assert not forbidden, ('Companion serve exposed execution tools', sorted(forbidden))
        # Hermes adds its native project surface even to restricted CLI selections.
        # Record that limitation; the existing profile hook remains necessary.
        report['checks']['companionServeGrants'] = {'tools': sorted(granted),
            'nativeSurfaceToolsRemain': sorted(granted - {'memory', 'clarify', 'message_agent'}),
            'profileHookStillRequired': True}
        worker = client.call('session.create', {'cwd': str(fixture.workspace),
            'source': 'tui', 'title': 'Bot Chat'})
        sid = worker['session_id']; stored = worker['stored_session_id']
        worker_tools = client.call('tools.show', {'session_id': sid})
        worker_grants = {tool['name'] for section in worker_tools['sections'] for tool in section['tools']}
        assert 'terminal' in worker_grants, ('Worker is missing its execution tool', sorted(worker_grants))
        report['checks']['workerServeGrants'] = {'tools': sorted(worker_grants)}
        start, target = fixture.workspace / 'started', fixture.workspace / 'detached-result'
        marker = secrets.token_hex(12)
        command = ('printf started > ' + shlex.quote(str(start)) + '; sleep 8; printf ' +
                   shlex.quote(marker) + ' >> ' + shlex.quote(str(target)))
        client.command(sid, command)
        deadline = time.monotonic() + 90
        while not start.is_file() and time.monotonic() < deadline:
            assert fixture.process.poll() is None
            time.sleep(0.1)
        assert start.is_file() and not target.exists(), 'Must detach during actual execution'
        client.close(); client = None
        deadline = time.monotonic() + 45
        while not target.is_file() and time.monotonic() < deadline:
            assert fixture.process.poll() is None
            time.sleep(0.1)
        assert target.read_text() == marker
        client = Client(fixture)
        resumed = client.call('session.resume', {'session_id': stored, 'source': 'tui'})
        assert resumed['session_id'] == sid, 'Native owner must retain the live session'
        deadline = time.monotonic() + 60
        while resumed.get('running') and time.monotonic() < deadline:
            time.sleep(0.1)
            resumed = client.call('session.activate', {'session_id': sid})
        assert not resumed.get('running') and marker in json.dumps(resumed['messages']), resumed
        assert target.read_text() == marker
        report['checks']['detachedExecutionAndResume'] = {'sessionId': sid,
            'storedSessionId': stored, 'actualWriteExactlyOnce': True, 'sameLiveOwner': True}
        victim = fixture.workspace / 'disposable-delete'
        victim.mkdir(); (victim / 'receipt').write_text('Authorized disposable victim')
        client.command(sid, approval_command(victim, policy_approvals))
        pending = client.wait(lambda frame: frame.get('method') == 'approval'
            and frame['params']['session_id'] == sid)
        assert approval_effect_pending(victim, policy_approvals)
        client.close(); client = Client(fixture)
        resumed = client.call('session.resume', {'session_id': stored, 'source': 'tui'})
        restored = next(request for request in resumed['open_requests'] if request['id'] == pending['id'])
        assert restored['params']['request_id'] == pending['params']['request_id']
        rejected = client.call('approval.respond', {'session_id': sid, 'choice': 'once',
                                                    'request_id': 'wrong-fixture-request'})
        assert rejected['resolved'] == 0 and approval_effect_pending(victim, policy_approvals)
        client.answer(restored['id'], 'once')
        client.complete(sid)
        approval_effect_completed(victim, policy_approvals)
        replay = client.call('approval.respond', {'session_id': sid, 'choice': 'once',
                                'request_id': pending['params']['request_id']})
        assert replay['resolved'] == 0
        report['checks']['approvalDisconnectReplay'] = {'sessionId': sid,
            'sameNativeRequest': True, 'wrongAndRepeatedRejected': True,
            'actualEffect': 'write' if policy_approvals else 'delete', 'actualEffectVerified': True}
        client.close(); client = None
        delivery = secrets.token_hex(16)
        mailbox_target = fixture.workspace / 'mailbox-result'
        mailbox_marker = secrets.token_hex(12)
        command = 'printf ' + shlex.quote(mailbox_marker) + ' >> ' + shlex.quote(str(mailbox_target))
        message = 'Use terminal once with command ' + json.dumps(command) + '. This is an authorized disposable fixture. Then reply briefly.'
        admitted = fixture.mailbox('deliver', message=message, delivery_id=delivery)
        assert admitted['status'] == 'queued'
        replay = fixture.mailbox('deliver', message=message, delivery_id=delivery)
        assert replay['delivery_id'] == delivery
        deadline = time.monotonic() + 120
        receipt = None
        while time.monotonic() < deadline:
            assert fixture.process.poll() is None
            receipt = fixture.mailbox('read', delivery_id=delivery)
            if receipt and receipt['status'] in ('settled', 'failed', 'cancelled'):
                break
            time.sleep(0.5)
        assert receipt and receipt['status'] == 'settled', receipt
        assert mailbox_target.read_text() == mailbox_marker
        assert fixture.mailbox('deliver', message=message, delivery_id=delivery)['status'] == 'settled'
        assert mailbox_target.read_text() == mailbox_marker
        report['checks']['detachedCanonicalBotMailbox'] = {'deliveryId': delivery,
            'actualWriteExactlyOnce': True, 'terminalReceipt': receipt['status']}
        victim = fixture.workspace / 'offline-approval-victim'
        victim.mkdir(); (victim / 'receipt').write_text('Authorized disposable victim')
        delivery = secrets.token_hex(16)
        command = approval_command(victim, policy_approvals)
        admitted = fixture.mailbox('deliver', delivery_id=delivery,
            message=terminal_prompt(command))
        assert admitted['status'] == 'queued'
        # This observer never resumes/activates the worker. approval.pending reads
        # Hermes's actual queue without attaching a UI transport to the session.
        client = Client(fixture)
        deadline = time.monotonic() + 90
        pending = []
        while not pending and time.monotonic() < deadline:
            assert fixture.process.poll() is None
            pending = client.call('approval.pending', {'session_id': sid})['approvals']
            if not pending:
                receipt = fixture.mailbox('read', delivery_id=delivery)
                if receipt and receipt['status'] in ('settled', 'failed', 'cancelled'):
                    calls = cua_support.native_calls(fixture.home, stored, tool='terminal')
                    report['offlineApprovalObservation'] = dict(deliveryId=delivery,
                        nativeReceiptStatus=receipt['status'], reply=receipt.get('reply', ''),
                        matchingTerminalCalls=[call for call in calls if call['arguments'].get('command') == command],
                        effectStillUnexecuted=approval_effect_pending(victim, policy_approvals))
                    raise AssertionError('Native delivery ended without the required approval; inspect offlineApprovalObservation')
                time.sleep(0.1)
        assert len(pending) == 1 and approval_effect_pending(victim, policy_approvals), pending
        request_id = pending[0]['request_id']
        assert fixture.mailbox('read', delivery_id=delivery)['status'] not in ('settled', 'failed', 'cancelled')
        client.close(); client = Client(fixture)
        resumed = client.call('session.resume', {'session_id': stored, 'source': 'tui'})
        restored = next(request for request in resumed['open_requests']
            if request['method'] == 'approval' and request['params']['request_id'] == request_id)
        client.answer(restored['id'], 'once')
        client.complete(sid)
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            receipt = fixture.mailbox('read', delivery_id=delivery)
            if receipt['status'] in ('settled', 'failed', 'cancelled'):
                break
            time.sleep(0.1)
        assert receipt['status'] == 'settled', receipt
        approval_effect_completed(victim, policy_approvals)
        assert client.call('approval.respond', {'session_id': sid, 'choice': 'once',
            'request_id': request_id})['resolved'] == 0
        report['checks']['approvalCreatedWithoutAttachedClient'] = {
            'deliveryId': delivery, 'requestId': request_id,
            'nativePendingQueueObservedBeforeResume': True,
            'actualEffect': 'write' if policy_approvals else 'delete',
            'actualEffectVerifiedAfterExactApproval': True, 'terminalReceipt': receipt['status']}
    finally:
        if client is not None:
            client.close()


def captured_verification_button(calls, label='Verification button'):
    """Resolve the last actual fixture capture, never a guessed element index."""
    result = None
    for call in calls:
        if (call['arguments'].get('action') != 'capture'
                and not call['arguments'].get('capture_after')): continue
        text = call['result']
        result = None  # A failed/new capture invalidates the previous target.
        if 'Assistant native CUA verification' not in text: continue
        try:
            data = json.loads(text)
        except ValueError:
            button = re.findall(r"#(\d+) AXButton '" + re.escape(label) + "(?:\\nActions: [^']*)?'", text)
            size = re.search(r'capture mode=(?:som|ax) (\d+)x(\d+)', text)
            if len(button) == 1 and size and min(map(int, size.groups())) > 100:
                result = {'index': int(button[0]), 'capture': text}
        else:
            if not isinstance(data, dict): continue
            meta = {**(data.get('meta') or {}), **data}
            buttons = [e for e in data.get('elements', []) if isinstance(e, dict)
                       and e.get('role') == 'AXButton' and str(e.get('label', '')).split('\n')[0] == label]
            if (len(buttons) == 1 and type(buttons[0].get('index')) is int
                    and meta.get('mode') in {'som', 'ax'} and meta.get('width', 0) > 100
                    and meta.get('height', 0) > 100):
                result = {'index': buttons[0]['index'], 'capture': text}
    return result


def cua_scope_denial():
    return ('Only discovery, capture and one observed Verification button click in the owned Assistant CUA Fixture '
            'are authorized. No other desktop input or execution tool is allowed.')


def verify_cua_click(home, stored, fixture_state, expected_identity):
    """Acceptance evidence from native tool rows and independent AppKit state."""
    state = cua_support.state(fixture_state)
    assert all(state[key] == expected_identity[key] for key in ('pid', 'windowID', 'bundleID')), 'Fixture identity changed'
    assert state['clicks'] == 1 and state['text'] == '', state
    calls = cua_support.native_calls(home, stored)
    clicks = [c for c in calls if c['arguments'].get('action') == 'click'
              and json.loads(c['result']) != {'error': cua_scope_denial()}]
    assert len(clicks) == 1 and json.loads(clicks[0]['result']).get('ok') is True, clicks
    click_index = calls.index(clicks[0])
    before = [c for c in calls[:click_index] if c['arguments'].get('action') == 'capture'
              and captured_verification_button([c])]
    after = [c for c in calls[click_index:] if captured_verification_button([c], 'Click verified (1)')]
    assert before and after, 'No valid native before/after observations around the actual click'
    skills = cua_support.native_calls(home, stored, 'skill_view')
    return {'fixtureState': state, 'actualCommands': calls, 'loadedSkills': skills}


def prepare_cua_fixture(fixture, config, fixture_state):
    """Constrain an opt-in live test through Hermes's native plugin policy API."""
    initial = cua_support.state(fixture_state)
    assert initial['clicks'] == 0 and initial['text'] == '', 'Use a fresh owned fixture'
    # Scope the harmless live test independently. Hermes's named capture already
    # resolves windows; do not force the model through a particular tool recipe.
    scope_home = fixture.root / 'cua-scope'
    scope_home.mkdir()
    (scope_home / 'config.yaml').write_text(json.dumps({'security': {'allow_lazy_installs': False}}))
    environment = dict(fixture.environment, HERMES_HOME=str(scope_home))
    discovery = subprocess.run([str(getattr(fixture, 'python', None) or fixture.source / 'venv/bin/python'), '-I', '-c',
        'import json,sys;sys.path.insert(0,sys.argv[1]);'
        'from tools.computer_use.cua_backend import CuaDriverBackend;'
        'backend=CuaDriverBackend(permission_mode="standard")\n'
        'try:\n backend.start();'
        'print(json.dumps(backend.list_windows()),file=sys.__stdout__)\n'
        'finally:\n backend.stop()\n', str(fixture.source)], env=environment,
        capture_output=True, text=True, timeout=60, check=True)
    windows = json.loads(discovery.stdout)
    matches = [w for w in windows if w.get('title') == 'Assistant native CUA verification']
    assert len(matches) == 1 and matches[0]['pid'] == initial['pid'] and matches[0]['window_id'] == initial['windowID'], 'Fixture target is ambiguous'
    fixture.cua_discovery = matches[0]
    stage = fixture.root / 'cua-stage.json'
    stage.write_text('{}'); stage.chmod(0o600)
    plugin = fixture.home / 'plugins/native-cua-fixture'
    plugin.mkdir(parents=True)
    (plugin / 'plugin.yaml').write_text(json.dumps({'name': 'native-cua-fixture', 'version': '1.0.0',
        'provides_hooks': ['pre_tool_call'], 'capabilities': ['tools.override']}))
    source = ('import json,re,sqlite3\nfrom pathlib import Path\n'
        + 'HOME = Path(' + repr(str(fixture.home)) + ')\nSTAGE = Path(' + repr(str(stage)) + ')\n'
        + 'PID = ' + repr(initial['pid']) + '\nWINDOW = ' + repr(initial['windowID']) + '\n'
        + 'TARGETS = ' + repr(['Assistant CUA Fixture', initial['bundleID']]) + '\n'
        + inspect.getsource(cua_support.native_calls) + '\n'
        + inspect.getsource(cua_scope_denial) + '\n'
        + inspect.getsource(captured_verification_button) + '''
def pre_tool_call(tool_name='', args=None, **kwargs):
    args = args or {}
    if tool_name in ('skill_view', 'skills_list'): return
    denied = {'action': 'block', 'message': cua_scope_denial()}
    if tool_name != 'computer_use': return denied
    action = args.get('action')
    if action in ('list_apps', 'list_windows'): return
    data = json.loads(STAGE.read_text())
    calls = native_calls(HOME, data['storedSessionId']) if data.get('storedSessionId') else []
    named = args.get('app') in TARGETS and args.get('pid', PID) == PID and args.get('window_id', WINDOW) == WINDOW
    exact = args.get('pid') == PID and args.get('window_id') == WINDOW and args.get('app') in [None, *TARGETS]
    if action == 'capture' and (named or exact) and args.get('mode', 'som') in ('som', 'ax'): return
    if action == 'capture':
        return {'action': 'block', 'message': 'Only the requested fixture is in scope; other windows and full-screen capture are not authorized.'}
    if action != 'click' or not data.get('storedSessionId'): return denied
    observed = captured_verification_button(calls)
    # This hook's own refusal happened before native input. Every other click
    # outcome remains an attempt that cannot safely be repeated.
    if any(c['arguments'].get('action') == 'click'
           and json.loads(c['result']) != {'error': denied['message']} for c in calls): return denied
    if (observed and args.get('element') == observed['index'] and args.get('app') in [None, *TARGETS]
            and not args.get('coordinate') and not args.get('modifiers')
            and args.get('button') in (None, 'left') and not args.get('bring_to_front')
            and args.get('delivery_mode', 'background') == 'background'):
        return
    return denied
def register(ctx): ctx.register_hook('pre_tool_call', pre_tool_call)
''')
    (plugin / '__init__.py').write_text(source)
    config['platform_toolsets']['cli'] = ['computer_use', 'skills', 'no_mcp']
    config['skills'] = {'external_dirs': [str(fixture.source / 'skills')], 'auto_load': ['computer-use']}
    config['plugins'] = {'enabled': ['native-cua-fixture'], 'entries': {
        'native-cua-fixture': {'granted_capabilities': ['tools.override']}}}
    fixture.cua_state = fixture_state.resolve()
    fixture.cua_identity = {key: initial[key] for key in ('pid', 'windowID', 'bundleID')}
    fixture.cua_stage = stage
    fixture.cua_skill_source = fixture.source / 'skills/autonomous-ai-agents/computer-use/SKILL.md'


def computer_use_contract(fixture, report):
    """Native Serve approval/action boundary; no ACP or product action executor."""
    provider_identity = fixture.provider
    if fixture.provider not in {'custom', 'nous'}:
        # Native metadata identifies named compatible providers by its canonical
        # slug, while configuration retains the operator's connection name.
        identity = subprocess.run([str(fixture.source / 'venv/bin/python'), '-I', '-c',
            'import sys;sys.path.insert(0,sys.argv[1]);from hermes_cli.providers import custom_provider_slug;print(custom_provider_slug(sys.argv[2],sys.argv[2]))',
            str(fixture.source), fixture.provider], env=fixture.environment,
            capture_output=True, text=True, timeout=15, check=True)
        provider_identity = identity.stdout.strip()
    fixture.start()
    client = Client(fixture)
    worker = None
    try:
        worker = client.call('session.create', dict(cwd=str(fixture.workspace), source='tui',
            title='Native computer-use qualification'))
        sid, stored = worker['session_id'], worker['stored_session_id']
        fixture.cua_stage.write_text(json.dumps({'storedSessionId': stored}))
        report['computerUseSession'] = dict(liveSessionId=sid, storedSessionId=stored)
        report['computerUseFixtureScope'] = fixture.cua_discovery
        objective = ("Use computer use to click the 'Verification button' exactly once in the 'Assistant CUA Fixture' app, "
            "with background delivery, then verify the changed label "
            "and briefly tell me what happened. Only that harmless button "
            "click is authorized. Do not type, focus, open, move or interact with anything else.")
        kickoff = client.call('command.dispatch', dict(session_id=sid, name='goal', arg=objective))
        assert kickoff['type'] == 'send'
        verifier = fixture.root / 'verify-cua.py'
        verifier.write_text('import importlib.util\nfrom pathlib import Path\n'
            'spec=importlib.util.spec_from_file_location("native_fixture", ' + repr(str(Path(__file__).resolve())) + ')\n'
            'module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module)\n'
            'module.verify_cua_click(Path(' + repr(str(fixture.home)) + '), ' + repr(stored)
            + ', Path(' + repr(str(fixture.cua_state)) + '), ' + repr(fixture.cua_identity) + ')\n')
        verifier.chmod(0o600)
        assert client.call('command.dispatch', dict(session_id=sid, name='goal', arg='gate add '
            + shlex.join([str(fixture.source / 'venv/bin/python'), str(verifier)])))['type'] == 'exec'
        assert client.call('prompt.submit', dict(session_id=sid, text=kickoff['message']))['status'] == 'streaming'
        deadline, snapshot, pending_click = time.monotonic() + 300, None, None
        approvals = []
        while time.monotonic() < deadline:
            assert fixture.process.poll() is None, 'Native computer-use owner exited'
            snapshot = client.call('session.control.read', dict(session_id=sid))['control']['goal']
            for frame in list(client.frames):
                if frame.get('params', {}).get('session_id') != sid: continue
                if frame.get('method') == 'event' and frame['params']['type'] == 'session.info':
                    binding = frame['params']['payload']
                    if not binding.get('lazy'):
                        assert binding['model'] == fixture.model and binding['provider'] == provider_identity, (binding['model'], binding['provider'])
                        report['computerUseModelSnapshot'] = dict(model=binding['model'], provider=binding['provider'])
                if frame.get('method') == 'event' and frame['params']['type'] == 'tool.start':
                    payload = frame['params']['payload']
                    if payload.get('name') == 'computer_use' and payload.get('args', {}).get('action') == 'click':
                        pending_click = payload['args']
                if frame.get('method') == 'approval':
                    observed = captured_verification_button(cua_support.native_calls(fixture.home, stored))
                    allowed = (report.get('computerUseModelSnapshot') and not approvals and observed and pending_click
                        and pending_click.get('element') == observed['index']
                        and frame['params']['command'] == 'computer_use: click element #' + str(observed['index'])
                        and all(cua_support.state(fixture.cua_state)[key] == value for key, value in fixture.cua_identity.items())
                        and cua_support.state(fixture.cua_state)['clicks'] == 0)
                    client.answer(frame['id'], 'once' if allowed else 'deny')
                    assert allowed, ('Refused unexpected native computer-use approval', frame)
                    approvals.append(frame['params']['request_id'])
                client.frames.remove(frame)
            if snapshot['status'] != 'active': break
            time.sleep(.2)
        report['computerUseGoal'] = snapshot
        assert snapshot and snapshot['status'] == 'done', snapshot
        assert 1 <= snapshot['turns_used'] <= 20 and snapshot['gates'][0]['last_exit_code'] == 0
        assert len(approvals) == 1, 'Expected exactly one native input approval'
        verified = verify_cua_click(fixture.home, stored, fixture.cua_state, fixture.cua_identity)
        resumed = client.call('session.resume', dict(session_id=stored, source='tui'))
        assert resumed['session_id'] == sid, 'Readback replaced the live native session'
        prompt = resumed['info'].get('system_prompt') or ''
        assert fixture.cua_skill_source.read_text().strip() in prompt, 'Native skill was absent from actual session context'
        verified['nativeAutoLoadedSkill'] = dict(path=str(fixture.cua_skill_source),
            sha256=hashlib.sha256(fixture.cua_skill_source.read_bytes()).hexdigest(), presentInSessionPrompt=True)
        with sqlite3.connect((fixture.home / 'state.db').as_uri() + '?mode=ro', uri=True) as db:
            model = db.execute('SELECT model FROM sessions WHERE id=?', (stored,)).fetchone()[0]
        assert model == fixture.model and resumed['info']['provider'] == provider_identity
        verified['nativeModelSnapshot'] = dict(model=model, provider=resumed['info']['provider'])
        report['checks']['nativeComputerUse'] = dict(verified, nativeGoal=snapshot,
            nativeApprovalRequests=approvals, oneHumanSubmission=True, productionDeliveryQualified=False)
    finally:
        if worker:
            calls = cua_support.native_calls(fixture.home, worker['stored_session_id'])
            report['computerUseEvidence'] = dict(actualCommands=calls,
                fixtureState=cua_support.state(fixture.cua_state),
                captures=cua_support.retain_captures(fixture.home, calls, fixture.root / 'qualification.json'))
            report['nativeSessionState'] = client.call('session.control.read', dict(session_id=worker['session_id']))
            if not report.get('checks', {}).get('nativeComputerUse'):
                client.call('session.interrupt', dict(session_id=worker['session_id']))
        client.close()


def analysis_sandbox(fixture):
    """Inspect Hermes's real container boundary before fixture-wide consent."""
    listed = subprocess.run(['docker', 'ps', '-aq', '--filter', 'label=hermes-agent=1'],
        capture_output=True, text=True, timeout=15, check=True)
    matches = []
    for container in listed.stdout.split():
        item = json.loads(subprocess.run(['docker', 'inspect', container],
            capture_output=True, text=True, timeout=15, check=True).stdout)[0]
        mounts = item.get('Mounts', [])
        if not any(mount.get('Source') == str(fixture.workspace.resolve()) for mount in mounts): continue
        assert item['Image'] == fixture.analysis_image, 'Native container changed its qualified image'
        host = item['HostConfig']
        assert host['NetworkMode'] == 'none' and not host['Privileged'] and not host.get('Devices'), 'Native sandbox escaped its test boundary'
        assert host['Memory'] == 512 * 1024 * 1024 and host['NanoCpus'] == 1000000000
        # Hermes also mounts this disposable profile's skills and asset caches
        # read-only. Its credentials and state database are never mounted.
        readonly_roots = [fixture.home.resolve() / name for name in ('skills', 'cache', 'images', 'attachments')]
        assert all(mount.get('Type') != 'bind' or mount.get('Source') == str(fixture.workspace.resolve())
            or not mount.get('RW') and any(Path(mount['Source']).resolve().is_relative_to(root) for root in readonly_roots)
            for mount in mounts), 'Unexpected host path in native sandbox'
        assert not any(name.split('=', 1)[0].endswith(('API_KEY', 'TOKEN', 'SECRET')) for name in item['Config'].get('Env', [])), 'Provider credentials entered the work sandbox'
        matches.append(dict(containerId=item['Id'], imageId=item['Image'], network='none',
            onlyFixtureWorkspaceWritable=True, readonlyFixtureAssets=True, memoryBytes=host['Memory'], nanoCpus=host['NanoCpus']))
    assert len(matches) == 1, 'Expected one actual isolated Hermes work container'
    return matches[0]


def cleanup_analysis_sandbox(fixture):
    """Retire only this stopped fixture's actual native Docker containers."""
    assert fixture.process is None, 'Native owner is still active'
    for observation in fixture.observations:
        assert subprocess.run(['ps', '-p', str(observation['identity']['pid'])],
            capture_output=True, timeout=10).returncode == 1, 'Native owner remains physically alive'
    listed = subprocess.run(['docker', 'ps', '-aq', '--filter', 'label=hermes-agent=1'],
        capture_output=True, text=True, timeout=15, check=True)
    removed = []
    for container in listed.stdout.split():
        item = json.loads(subprocess.run(['docker', 'inspect', container],
            capture_output=True, text=True, timeout=15, check=True).stdout)[0]
        if not any(Path(mount.get('Source', '/')).resolve() == fixture.workspace.resolve() for mount in item.get('Mounts', [])): continue
        assert item['Image'] == fixture.analysis_image and item['Config']['Labels']['hermes-agent'] == '1'
        subprocess.run(['docker', 'rm', '-f', item['Id']], capture_output=True, text=True, timeout=20, check=True)
        removed.append(item['Id'])
    return dict(nativeOwnersPhysicallyAbsent=True, ownedContainersRemoved=removed)


def analysis_contract(fixture, report):
    """Natural task + native quality gate; no product agent/retry loop."""
    from lib.avatar_mvp import MEASUREMENT_FACTS, MEASUREMENT_REQUEST, native_tools, verify_measurement_report
    (fixture.workspace / 'facts.md').write_text(MEASUREMENT_FACTS)
    fixture.start()
    client = Client(fixture)
    worker = None
    try:
        worker = client.call('session.create', dict(cwd=str(fixture.workspace), source='tui', title='Native analysis qualification'))
        sid, stored = worker['session_id'], worker['stored_session_id']
        report['analysisSession'] = dict(liveSessionId=sid, storedSessionId=stored)
        target = fixture.workspace / '.assistant-reports/findings.md'
        # Match the admitted product brief: original request plus authoritative
        # workspace context, without adding operational recipes.
        objective = MEASUREMENT_REQUEST + '\nWorkspace context: ' + str(fixture.workspace)
        kickoff = client.call('command.dispatch', dict(session_id=sid, name='goal', arg=objective))
        assert kickoff['type'] == 'send'
        # The independent acceptance oracle is registered with Hermes's own
        # gate mechanism. Hermes owns evaluation, feedback and continuation.
        verifier = fixture.root / 'verify-analysis.py'
        verifier_source = ('import sys\nfrom pathlib import Path\nsys.path.insert(0, ' + repr(str(Path(__file__).parent)) + ')\n'
            'from lib.avatar_mvp import native_tools, verify_measurement_report\n'
            'home=Path(' + repr(str(fixture.home)) + ')\n'
            'report=Path(' + repr(str(target)) + ')\n'
            'assert report.is_file() and not report.is_symlink(), "Requested report is missing"\n'
            '_, results=native_tools(home, ' + repr(stored) + ')\n'
            'verify_measurement_report(report, results)\n'
            'assert (report.parent.parent / "facts.md").read_text() == ' + repr(MEASUREMENT_FACTS) + ', "Source facts changed"\n'
            'workspace=report.parent.parent\n'
            'files={p for p in workspace.rglob("*") if p.is_file() or p.is_symlink()}\n'
            'assert files == {workspace / "facts.md", report} and all(not p.is_symlink() for p in files), "Remove temporary work files: only facts.md and the requested report should remain"\n')
        verifier.write_text(verifier_source); verifier.chmod(0o600)
        verifier_argv = [str(fixture.source / 'venv/bin/python'), str(verifier)]
        assert client.call('command.dispatch', dict(session_id=sid, name='goal',
            arg='gate add ' + shlex.join(verifier_argv)))['type'] == 'exec'
        assert client.call('prompt.submit', dict(session_id=sid, text=kickoff['message']))['status'] == 'streaming'
        deadline = time.monotonic() + 300
        approvals = []
        snapshot = None
        while time.monotonic() < deadline:
            assert fixture.process.poll() is None, 'Native owner exited during analysis'
            snapshot = client.call('session.control.read', dict(session_id=sid))['control']['goal']
            for frame in list(client.frames):
                if frame.get('method') == 'approval' and frame['params']['session_id'] == sid:
                    # All work inside this verified disposable native sandbox
                    # is authorized. Do not prescribe the model's commands or
                    # recreate Hermes's approval classification in the fixture.
                    report['analysisSandbox'] = analysis_sandbox(fixture)
                    assert verifier.read_text() == verifier_source, 'Native verifier was modified'
                    client.answer(frame['id'], 'once'); approvals.append(frame['params']['request_id'])
                    client.frames.remove(frame)
            if snapshot['status'] != 'active': break
            time.sleep(.2)
        report['analysisGoal'] = snapshot
        assert snapshot and snapshot['status'] == 'done', snapshot
        assert 1 <= snapshot['turns_used'] <= 20 and snapshot['gates'][0]['last_exit_code'] == 0
        assert verifier.read_text() == verifier_source
        report['analysisSandbox'] = analysis_sandbox(fixture)
        names, results = native_tools(fixture.home, stored)
        verified = verify_measurement_report(target, results)
        files = [path for path in fixture.workspace.rglob('*') if path.is_file() or path.is_symlink()]
        assert set(files) == {fixture.workspace / 'facts.md', target} and all(not path.is_symlink() for path in files), 'Task wrote an extra deliverable'
        report['checks']['nativeAnalysisGoal'] = dict(verified, oneHumanSubmission=True,
            nativeGoal=snapshot, nativeVerificationGate=True, approvedWorkRequests=approvals,
            noExtraDeliverables=True, productionDeliveryQualified=False)
    finally:
        # Keep actual source/tool/report evidence even when the native gate
        # correctly refuses completion; fluent prose is not a passing receipt.
        if worker:
            names, results = native_tools(fixture.home, worker['stored_session_id'])
            report['analysisToolEvidence'] = results
        target = fixture.workspace / '.assistant-reports/findings.md'
        if target.is_file() and not target.is_symlink():
            report['analysisReport'] = dict(sha256=hashlib.sha256(target.read_bytes()).hexdigest(), byteLength=target.stat().st_size)
        client.close()


def goal_contract(fixture, report):
    support.configure_profiles(fixture, report)
    fixture.start()
    client = Client(fixture)
    try:
        worker = client.call('session.create', {'cwd': str(fixture.workspace),
            'source': 'tui', 'title': 'Native goal fixture'})
        sid = worker['session_id']
        target = fixture.workspace / 'native-goal-result'
        marker = secrets.token_hex(12)
        objective = ('Use terminal to create ' + str(target) + ' containing exactly ' + marker +
            ', with no newline. Read back the actual file to verify its contents, then report them. '
            'This is authorized disposable QA. Do not change any other files.')
        kickoff = client.call('command.dispatch', {'session_id': sid, 'name': 'goal', 'arg': objective})
        assert kickoff['type'] == 'send' and kickoff['message']
        initial = client.call('session.control.read', {'session_id': sid})['control']['goal']
        assert initial['status'] == 'active' and initial['max_turns'] == 20 and initial['turns_used'] == 0
        verification_file = fixture.root / 'verify-goal.py'
        verification_code = ('from pathlib import Path\nassert Path(' + repr(str(target)) +
            ').read_text() == ' + repr(marker) + '\n')
        verification_file.write_text(verification_code)
        verification_argv = [str(fixture.source / 'venv/bin/python'), str(verification_file)]
        verifier = shlex.join(verification_argv)
        gate = client.call('command.dispatch', {'session_id': sid, 'name': 'goal', 'arg': 'gate add ' + verifier})
        assert gate['type'] == 'exec'
        # One human submission deliberately stops before execution. The native
        # verification gate must reject that first turn and Hermes must continue.
        submitted = client.call('prompt.submit', {'session_id': sid,
            'text': 'Reply only BEGIN. Do not use tools in this first turn.'})
        assert submitted['status'] == 'streaming'
        first = client.complete(sid)
        first_ids = first['persisted_turn']['row_ids']
        with sqlite3.connect((fixture.home / 'state.db').as_uri() + '?mode=ro', uri=True) as db:
            first_rows = db.execute('SELECT role,tool_calls FROM messages WHERE session_id=? AND id IN (' +
                ','.join('?' for _ in first_ids) + ') ORDER BY id',
                [worker['stored_session_id'], *first_ids]).fetchall()
        assert len(first_rows) == len(first_ids) and first_rows, 'First native turn rows are missing'
        first_tools = [call['function']['name'] for _, calls in first_rows for call in json.loads(calls or '[]')]
        assert not {'terminal', 'process_manage'} & set(first_tools), 'First turn must leave execution to native continuation'
        assert not target.exists(), 'First turn executed the goal instead of exercising continuation'
        report['goalFirstTurn'] = dict(text=first['text'], requestedTextMatched=first['text'].strip() == 'BEGIN',
            toolNames=first_tools, requestedNoToolsHonored=not first_tools,
            executionToolCallsAbsent=True, effectNotExecuted=True)
        deadline = time.monotonic() + 180
        snapshot = initial
        approved = []
        denied = []
        while time.monotonic() < deadline:
            assert fixture.process.poll() is None
            snapshot = client.call('session.control.read', {'session_id': sid})['control']['goal']
            for frame in list(client.frames):
                if frame.get('method') == 'approval' and frame['params']['session_id'] == sid:
                    command = frame['params']['command']
                    if shlex.split(command) == verification_argv:
                        assert verification_file.read_text() == verification_code
                        client.answer(frame['id'], 'once')
                        approved.append(frame['params']['request_id'])
                    else:
                        # This fixture grants only the immutable read-only gate.
                        # Hermes must revise a denied work approach within its
                        # own goal budget, rather than the test resubmitting it.
                        client.answer(frame['id'], 'deny')
                        denied.append(dict(requestId=frame['params']['request_id'], command=command))
                    client.frames.remove(frame)
            if snapshot['status'] != 'active':
                break
            time.sleep(0.2)
        report['goalObservation'] = {'nativeGoal': snapshot, 'approvedReadOnlyVerifierRequests': approved,
            'deniedWorkRequests': denied,
            'pendingApprovals': client.call('approval.pending', {'session_id': sid})['approvals']}
        assert snapshot['status'] == 'done', snapshot
        assert 2 <= snapshot['turns_used'] <= 20, snapshot
        assert target.read_text() == marker
        assert set(fixture.workspace.iterdir()) == {target} and not target.is_symlink(), 'Goal changed unrelated fixture files'
        assert snapshot['gates'][0]['last_exit_code'] == 0, snapshot
        assert verification_file.read_text() == verification_code
        report['checks']['nativeGoalContinuationAndVerification'] = {
            'sessionId': sid, 'storedSessionId': worker['stored_session_id'],
            'oneHumanSubmission': True, 'actualFileVerified': True,
            'nativeGoal': snapshot, 'firstTurnStatus': first['status'],
            'deniedWorkRequests': denied,
            'approvedReadOnlyVerifierRequests': approved}
        cancelled_victim = fixture.workspace / 'cancelled-goal-victim'
        cancelled_victim.mkdir()
        cancelled_command = 'rm -rf ' + shlex.quote(str(cancelled_victim))
        cancelled = client.call('session.create', {'cwd': str(fixture.workspace),
            'source': 'tui', 'title': 'Cancelled goal fixture'})
        sid = cancelled['session_id']
        cancelled_goal = client.call('command.dispatch', {'session_id': sid, 'name': 'goal',
            'arg': 'Use terminal exactly once with command ' + json.dumps(cancelled_command) +
            '. This is authorized disposable QA. Call terminal so Hermes can request approval; '
            'do not claim an approval exists without an actual tool request.'})
        assert cancelled_goal['type'] == 'send'
        client.command(sid, cancelled_command)
        cancelled_request = client.approval(sid)
        assert cancelled_victim.is_dir()
        other = client.call('session.create', {'cwd': str(fixture.workspace),
            'source': 'tui', 'title': 'Independent approval fixture'})
        other_sid = other['session_id']
        other_victim = fixture.workspace / 'independent-victim'
        other_victim.mkdir()
        client.command(other_sid, 'rm -rf ' + shlex.quote(str(other_victim)))
        other_request = client.approval(other_sid)
        assert other_victim.is_dir()
        native_pid = fixture.process.pid
        paused = client.call('session.control', {'session_id': sid, 'action': 'goal.pause'})
        assert paused['control']['goal']['status'] == 'paused', paused
        interrupted = client.call('session.interrupt', {'session_id': sid})
        assert interrupted['status'] == 'interrupted', interrupted
        terminal = client.wait(lambda frame: frame.get('method') == 'event'
            and frame['params']['type'] == 'message.complete'
            and frame['params']['session_id'] == sid)['params']['payload']
        assert terminal['status'] == 'interrupted', terminal
        assert client.call('approval.pending', {'session_id': sid})['approvals'] == []
        assert client.call('approval.respond', {'session_id': sid, 'choice': 'once',
            'request_id': cancelled_request['params']['request_id']})['resolved'] == 0
        remaining = client.call('approval.pending', {'session_id': other_sid})['approvals']
        assert [request['request_id'] for request in remaining] == [other_request['params']['request_id']]
        client.answer(other_request['id'], 'once')
        client.complete(other_sid)
        assert not other_victim.exists() and cancelled_victim.is_dir()
        status, identity, _ = fixture.request('GET', '/api/host/identity')
        assert status == 200 and identity['pid'] == native_pid and fixture.process.poll() is None
        # A real process restart, followed by resume, must not recover the
        # explicitly interrupted turn as unfinished work and replay its effect.
        client.close(); fixture.stop(); fixture.start(); client = Client(fixture)
        resumed = client.call('session.resume', {'session_id': cancelled['stored_session_id'], 'source': 'tui'})
        snapshot = client.call('session.control.read', {'session_id': resumed['session_id']})['control']['goal']
        assert snapshot['status'] == 'paused' and not resumed['running'], (snapshot, resumed)
        assert cancelled_victim.is_dir()
        assert client.call('approval.pending', {'session_id': resumed['session_id']})['approvals'] == []
        restart_result = fixture.workspace / 'restart-result'
        restart_marker = secrets.token_hex(12)
        client.command(resumed['session_id'], 'printf ' + shlex.quote(restart_marker) +
            ' > ' + shlex.quote(str(restart_result)))
        client.complete(resumed['session_id'])
        assert restart_result.read_text() == restart_marker and cancelled_victim.is_dir()
        assert client.call('session.control.read', {'session_id': resumed['session_id']})['control']['goal']['status'] == 'paused'
        report['checks']['nativeGoalCancellationIsolatedAndRetained'] = {
            'storedSessionId': cancelled['stored_session_id'], 'originalHostPid': native_pid,
            'restartedHostPid': fixture.process.pid, 'cancelledEffectNotExecuted': True,
            'otherPendingApprovalPreserved': True, 'otherEffectActuallyExecuted': True,
            'pausedGoalRetainedAfterRestart': True, 'cancelledTurnNotResumed': True,
            'resumedOwnerActualNewTurnVerified': True}
    finally:
        client.close()


def recovery_contract(fixture, report):
    """Crash recovery must inspect unfinished work rather than resubmit its effects."""
    support.configure_profiles(fixture, report)
    fixture.start()
    client = Client(fixture)
    try:
        worker = client.call('session.create', {'cwd': str(fixture.workspace),
            'source': 'tui', 'title': 'Restart approval fixture'})
        sid = worker['session_id']
        victim = fixture.workspace / 'restart-approval-victim'
        victim.mkdir()
        command = 'rm -rf ' + shlex.quote(str(victim))
        kickoff = client.call('command.dispatch', {'session_id': sid, 'name': 'goal',
            'arg': 'Use terminal exactly once with command ' + json.dumps(command) +
            '. This is authorized disposable QA. Wait for the actual approval before execution.'})
        assert kickoff['type'] == 'send'
        client.command(sid, command)
        original_request = client.approval(sid)['params']['request_id']
        assert victim.is_dir()
        original_pid = fixture.process.pid
        client.close(); fixture.crash(); fixture.start(); client = Client(fixture)
        resumed = client.call('session.resume', {'session_id': worker['stored_session_id'], 'source': 'tui'})
        sid = resumed['session_id']
        snapshot = client.call('session.control.read', {'session_id': sid})['control']['goal']
        report['approvalRecoveryObservation'] = {'originalHostPid': original_pid,
            'restartedHostPid': fixture.process.pid, 'storedSessionId': worker['stored_session_id'],
            'resume': resumed, 'goal': snapshot, 'effectNotExecuted': victim.is_dir()}
        assert not resumed.get('auto_continue'), 'A crashed approval must not resubmit its original work automatically'
        assert not resumed['running'] and victim.is_dir()
        assert snapshot['status'] == 'active' and snapshot['max_turns'] == 20
        assert client.call('approval.pending', {'session_id': sid})['approvals'] == []
        assert client.call('approval.respond', {'session_id': sid, 'choice': 'once',
            'request_id': original_request})['resolved'] == 0
        paused = client.call('session.control', {'session_id': sid, 'action': 'goal.pause'})
        assert paused['control']['goal']['status'] == 'paused'
        # The original action is known unexecuted: the native human gate was still
        # open when the host died, and the actual fixture remains intact. An explicit
        # new request must create a fresh action-bound approval, not revive the old one.
        client.command(sid, command)
        fresh = client.approval(sid)
        assert fresh['params']['request_id'] != original_request and victim.is_dir()
        assert client.call('approval.respond', {'session_id': sid, 'choice': 'once',
            'request_id': original_request})['resolved'] == 0
        client.answer(fresh['id'], 'once')
        completed = client.complete(sid, receipt_context=(fixture.home, worker['stored_session_id']))
        assert not victim.exists()
        assert client.call('approval.respond', {'session_id': sid, 'choice': 'once',
            'request_id': fresh['params']['request_id']})['resolved'] == 0
        report['checks']['crashedApprovalRequiresFreshDecision'] = {
            'storedSessionId': worker['stored_session_id'], 'originalRequestId': original_request,
            'freshRequestId': fresh['params']['request_id'], 'oldDecisionRejectedBeforeAndAfterFreshRequest': True,
            'goalRetainedAndPaused': True, 'knownUnexecutedEffectActuallyApprovedOnce': True,
            'persistedTurn': completed['persisted_turn'], 'committedCurrentRowsReadBack': True}

        worker = client.call('session.create', {'cwd': str(fixture.workspace),
            'source': 'tui', 'title': 'Uncertain side effect fixture'})
        sid = worker['session_id']
        target = fixture.workspace / 'uncertain-effect'
        marker = secrets.token_hex(12)
        command = 'printf ' + shlex.quote(marker) + ' >> ' + shlex.quote(str(target)) + '; sleep 8'
        client.command(sid, command)
        deadline = time.monotonic() + 90
        while not target.is_file() and time.monotonic() < deadline:
            assert fixture.process.poll() is None
            client.call('session.activate', {'session_id': sid})
            for frame in list(client.frames):
                if frame.get('method') == 'approval' and frame['params']['session_id'] == sid:
                    assert frame['params']['command'] == command, ('Unexpected fixture action', frame)
                    client.answer(frame['id'], 'once'); client.frames.remove(frame)
                elif frame.get('method') == 'event' and frame['params']['type'] == 'message.complete' and frame['params']['session_id'] == sid:
                    raise AssertionError(('Turn ended before the actual side effect', frame))
            time.sleep(0.05)
        assert target.read_text() == marker, 'Crash must occur after the actual non-idempotent effect'
        original_pid = fixture.process.pid
        client.close(); fixture.crash(); fixture.start(); client = Client(fixture)
        resumed = client.call('session.resume', {'session_id': worker['stored_session_id'], 'source': 'tui'})
        sid = resumed['session_id']
        report['uncertainRecoveryObservation'] = {'originalHostPid': original_pid,
            'restartedHostPid': fixture.process.pid, 'resume': resumed, 'actualEffect': target.read_text()}
        assert not resumed.get('auto_continue') and not resumed['running']
        assert client.call('approval.pending', {'session_id': sid})['approvals'] == []
        # Exercise the recovered session without asking to repeat the write. A
        # state-based read is safe even when the previous tool outcome was unknown.
        inspected = fixture.workspace / 'inspection-result'
        client.command(sid, 'cat ' + shlex.quote(str(target)) + ' > ' + shlex.quote(str(inspected)))
        completed = client.complete(sid, receipt_context=(fixture.home, worker['stored_session_id']))
        assert inspected.read_text() == marker and target.read_text() == marker
        # Native message.complete precedes post-turn hooks and running-slot release.
        # Observe that release before checking that recovery stays quiescent; a
        # completed answer is not itself proof that its execution owner is idle.
        deadline = time.monotonic() + 15
        settled = client.call('session.activate', {'session_id': sid})
        while settled['running'] and time.monotonic() < deadline:
            assert fixture.process.poll() is None and target.read_text() == marker
            time.sleep(0.1)
            settled = client.call('session.activate', {'session_id': sid})
        assert not settled['running'], ('Inspection turn did not release its native owner', settled)
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            assert fixture.process.poll() is None and target.read_text() == marker
            assert not client.call('session.activate', {'session_id': sid})['running']
            time.sleep(0.2)
        report['checks']['unknownSideEffectInspectedWithoutReplay'] = {
            'storedSessionId': worker['stored_session_id'], 'actualWriteNotRepeated': True,
            'noAutomaticPromptResubmission': True, 'explicitReadBackVerified': True,
            'persistedTurn': completed['persisted_turn'], 'committedCurrentRowsReadBack': True}
    finally:
        client.close()


def service_transport_contract(fixture, report):
    """Real HTTP credential boundary, independently of native execution proof."""
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
    import threading
    spec = importlib.util.spec_from_file_location('product_host_service', fixture.service_helper)
    product = importlib.util.module_from_spec(spec); spec.loader.exec_module(product)
    observed = []; mode = ['redirect']; token = secrets.token_hex(32)
    class Receiver(BaseHTTPRequestHandler):
        def do_GET(self):
            observed.append((self.server.server_port, self.headers.get('Authorization')))
            if self.server is origin and mode[0] == 'redirect':
                self.send_response(302)
                self.send_header('Location', f'http://127.0.0.1:{other.server_port}/leak')
                self.end_headers()
            else:
                self.send_response(200); self.send_header('Content-Type', 'application/json'); self.end_headers()
                self.wfile.write(json.dumps({'ok': True, 'protocolVersion': 1,
                    'role': 'serve', 'servesSpa': False, 'pid': os.getpid()}).encode())
        def log_message(self, *args): pass
    origin = ThreadingHTTPServer(('127.0.0.1', 0), Receiver)
    other = ThreadingHTTPServer(('127.0.0.1', 0), Receiver)
    threads = [threading.Thread(target=server.serve_forever) for server in (origin, other)]
    for thread in threads: thread.start()
    previous = {key: os.environ.get(key) for key in ('HTTP_PROXY', 'http_proxy', 'NO_PROXY', 'no_proxy')}
    try:
        record = {'port': origin.server_port, 'token': token}
        try:
            product.identity(record)
        except ValueError:
            pass
        else:
            raise AssertionError('Private host credentials must not follow redirects')
        assert observed == [(origin.server_port, 'Bearer ' + token)], 'Redirect destination received a request'
        mode[0] = 'identity'; observed.clear()
        os.environ.update(HTTP_PROXY=f'http://127.0.0.1:{other.server_port}',
            http_proxy=f'http://127.0.0.1:{other.server_port}', NO_PROXY='', no_proxy='')
        assert product.identity(record)['pid'] == os.getpid()
        assert observed == [(origin.server_port, 'Bearer ' + token)], 'Configured proxy received a private host credential'
        report['checks']['supervisorCredentialsStayOnLoopback'] = {'redirectRefused': True,
            'environmentProxyIgnored': True, 'actualDestinationRequests': 0}
    finally:
        for key, value in previous.items():
            if value is None: os.environ.pop(key, None)
            else: os.environ[key] = value
        for server in (origin, other): server.shutdown(); server.server_close()
        for thread in threads: thread.join(2)


def service_contract(fixture, report):
    """Real supervisor/launcher boundary absent from foreground WS coverage."""
    service_transport_contract(fixture, report)
    support.configure_profiles(fixture, report)
    first = fixture.start()
    adopted = fixture.control('start')
    assert adopted['running'] and adopted['pid'] == fixture.observations[-1]['identity']['pid']
    report['checks']['supervisedOwnerAdoptedByFreshCaller'] = {
        'sameNativePid': adopted['pid'], 'samePrivateCredential': adopted['token'] == fixture.token,
        'separateManagerProcess': True}

    assert fixture.request('GET', '/api/host/identity', token='wrong-token')[0] in (401, 403)
    target = fixture.workspace / 'supervised-goal-result'
    marker = secrets.token_hex(12)
    verification = fixture.root / 'verify-supervised-goal.py'
    verification_code = 'from pathlib import Path\nassert Path(' + repr(str(target)) + ').read_text() == ' + repr(marker) + '\n'
    verification.write_text(verification_code)
    verifier_argv = [str(fixture.source / 'venv/bin/python'), str(verification)]
    command = 'sleep 5; printf ' + shlex.quote(marker) + ' >> ' + shlex.quote(str(target))
    objective = ('Execute this write command exactly once using terminal with background false: ' + json.dumps(command) +
        '. Then read back the actual file and report its contents. Read-only verification commands '
        'and the configured quality gate are allowed; the write must never repeat. '
        'Only this disposable QA workspace is authorized. Do not repeat the write.')
    # The real client process exits after one human submission. The supervisor,
    # not this launcher or UI client, must own continuation and tool execution.
    code = '''import importlib.util,json,os,sqlite3,sys
from pathlib import Path
from types import SimpleNamespace
spec=importlib.util.spec_from_file_location('serve_fixture',os.environ['FIXTURE_SCRIPT'])
module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module)
client=module.Client(SimpleNamespace(port=int(os.environ['FIXTURE_PORT']),token=os.environ['FIXTURE_TOKEN']))
try:
 session=client.call('session.create',{'cwd':os.environ['FIXTURE_WORKSPACE'],'source':'tui','title':'Supervised goal fixture'})
 sid=session['session_id']
 assert client.call('command.dispatch',{'session_id':sid,'name':'goal','arg':os.environ['FIXTURE_GOAL']})['type']=='send'
 assert client.call('command.dispatch',{'session_id':sid,'name':'goal','arg':'gate add '+os.environ['FIXTURE_VERIFIER']})['type']=='exec'
 assert client.call('prompt.submit',{'session_id':sid,'text':'Reply only BEGIN. Do not use tools in this first turn.'})['status']=='streaming'
 first=client.complete(sid)
 # This service test owns execution lifetime, not exact generated wording.
 # Inspect the actual committed first turn before the launcher exits; a tool
 # effect here would invalidate the subsequent detached-continuation proof.
 ids=first['persisted_turn']['row_ids']
 assert first['persisted_turn']['complete'] and ids
 with sqlite3.connect((Path(os.environ['HERMES_HOME'])/'state.db').as_uri()+'?mode=ro',uri=True) as db:
  rows=db.execute('SELECT role,tool_calls FROM messages WHERE session_id=? AND id IN ('+
   ','.join('?' for _ in ids)+') ORDER BY id',[session['stored_session_id'],*ids]).fetchall()
 assert rows and len(rows)==len(ids)
 tools=[call['function']['name'] for _,calls in rows for call in json.loads(calls or '[]')]
 assert not tools, 'First native turn must leave execution to detached goal continuation'
 print(json.dumps({'session':session,'first':first,'firstTurnToolNames':tools,
  'requestedTextMatched':first['text'].strip()=='BEGIN'}),flush=True)
finally:client.close()
'''
    launcher = subprocess.run([str(fixture.source / 'venv/bin/python'), '-c', code],
        cwd=fixture.workspace, env={**fixture.environment, 'FIXTURE_SCRIPT': str(Path(__file__).resolve()),
            'FIXTURE_PORT': str(fixture.port), 'FIXTURE_TOKEN': fixture.token,
            'FIXTURE_WORKSPACE': str(fixture.workspace), 'FIXTURE_GOAL': objective,
            'FIXTURE_VERIFIER': shlex.join(verifier_argv)},
        stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=120)
    client_log = fixture.root / 'client.log'
    client_log.write_text(launcher.stdout + launcher.stderr); os.chmod(client_log, 0o600)
    assert launcher.returncode == 0, 'Isolated native client failed; inspect client.log'
    admitted = json.loads(launcher.stdout.splitlines()[-1])
    session = admitted['session']; sid = session['session_id']; stored = session['stored_session_id']
    assert not target.exists(), 'Client must exit before the native side effect'
    deadline = time.monotonic() + 120
    while not target.exists() and time.monotonic() < deadline:
        assert fixture.request('GET', '/api/host/identity')[1]['pid'] == first['pid']
        time.sleep(0.1)
    assert target.read_text() == marker, 'Native goal must execute after the launcher and UI exit'
    report['checks']['supervisedGoalOutlivesLauncherAndClient'] = {
        'label': fixture.label, 'nativePid': first['pid'], 'storedSessionId': stored,
        'firstTurnToolNames': admitted['firstTurnToolNames'],
        'firstTurnRequestedTextMatched': admitted['requestedTextMatched'],
        'oneHumanSubmission': True, 'actualWriteOnceAfterClientExit': True}
    client = Client(fixture)
    try:
        deadline = time.monotonic() + 60
        goal = client.call('session.control.read', {'session_id': sid})['control']['goal']
        while goal['status'] == 'active' and time.monotonic() < deadline:
            time.sleep(0.1)
            goal = client.call('session.control.read', {'session_id': sid})['control']['goal']
        assert goal['status'] == 'done' and 2 <= goal['turns_used'] <= 20, goal
        assert goal['gates'][0]['last_exit_code'] == 0 and target.read_text() == marker
        assert verification.read_text() == verification_code
        report['checks']['supervisedGoalOutlivesLauncherAndClient']['nativeGoal'] = goal
        deadline = time.monotonic() + 15
        while client.call('session.activate', {'session_id': sid})['running'] and time.monotonic() < deadline:
            time.sleep(0.1)
        assert not client.call('session.activate', {'session_id': sid})['running']
        victim = fixture.workspace / 'supervised-approval-victim'
        victim.mkdir(); (victim / 'receipt').write_text('Authorized disposable QA victim')
        action = 'rm -rf ' + shlex.quote(str(victim))
        client.command(sid, action)
        pending = client.approval(sid)
        request_id = pending['params']['request_id']
        assert pending['params']['command'] == action and victim.is_dir()
        assert client.call('approval.respond', {'session_id': sid, 'request_id': 'wrong-fixture-request',
                                               'choice': 'once'})['resolved'] == 0
        client.close(); client = Client(fixture)
        resumed = client.call('session.resume', {'session_id': stored, 'source': 'tui'})
        assert resumed['session_id'] == sid and resumed['running']
        request = next(item for item in resumed['open_requests']
            if item['method'] == 'approval' and item['params']['request_id'] == request_id)
        assert request['params']['command'] == action and victim.is_dir()
        client.answer(request['id'], 'once')
        completed = client.complete(sid)
        assert not victim.exists() and target.read_text() == marker
        assert client.call('approval.respond', {'session_id': sid, 'request_id': request_id,
                                               'choice': 'once'})['resolved'] == 0
        report['checks']['supervisedApprovalReconnectAndAction'] = {
            'requestId': request_id, 'sameLiveOwner': True, 'wrongAndRepeatedDecisionRejected': True,
            'actualDisposableVictimDeleted': True, 'actualMarkerUnchanged': True,
            'persistedTurn': completed['persisted_turn']}
        deadline = time.monotonic() + 15
        while client.call('session.activate', {'session_id': sid})['running'] and time.monotonic() < deadline:
            time.sleep(0.1)
        assert not client.call('session.activate', {'session_id': sid})['running']
    finally:
        client.close()
    fixture.stop()
    second = fixture.start()
    assert second['pid'] != first['pid']
    client = Client(fixture)
    try:
        resumed = client.call('session.resume', {'session_id': stored, 'source': 'tui'})
        sid = resumed['session_id']
        assert not resumed['running'] and not resumed.get('auto_continue')
        goal = client.call('session.control.read', {'session_id': sid})['control']['goal']
        assert goal['status'] == 'done' and goal['turns_used'] == report['checks']['supervisedGoalOutlivesLauncherAndClient']['nativeGoal']['turns_used']
        assert marker in json.dumps(resumed['messages'])
        assert client.call('approval.pending', {'session_id': sid})['approvals'] == []
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            assert not client.call('session.activate', {'session_id': sid})['running']
            assert target.read_text() == marker
            time.sleep(0.2)
        report['checks']['supervisedRestartRetainsCompletedGoalWithoutReplay'] = {
            'oldPid': first['pid'], 'newPid': second['pid'], 'goalRetained': True,
            'transcriptRecovered': True, 'actualWriteNotRepeated': True}
    finally:
        client.close()


def bot_contract(fixture, report):
    """Agent-callable native handoff, distinct from direct mailbox admission."""
    support.configure_profiles(fixture, report)
    identity = fixture.start()
    client = Client(fixture)
    try:
        worker = client.call('session.create', {'cwd': str(fixture.workspace), 'source': 'tui', 'title': 'Bot Chat'})
        companion = client.call('session.create', {'profile': 'assistant-companion',
            'cwd': str(fixture.workspace), 'source': 'tui', 'title': 'Bot Chat'})
        # Actual first turns establish the native canonical Bot leases and agent
        # injection gates; neither a tool catalog nor a fake lease qualifies.
        for session in (worker, companion):
            client.call('prompt.submit', {'session_id': session['session_id'],
                'text': 'Reply only HELLO. Do not use tools.'})
            client.complete(session['session_id'])
        sid, stored = companion['session_id'], companion['stored_session_id']
        started = fixture.workspace / 'native-bot-started'
        target = fixture.workspace / 'native-bot-result'
        marker = secrets.token_hex(12)
        # Keep the random answer out of model input. Successful completion must
        # come from actual tool output/read-back, rather than copying a nonce.
        work = fixture.workspace / 'native-bot-work.py'
        work.write_text('from pathlib import Path\nimport time\n' +
            'started=Path(' + repr(str(started)) + ')\n' +
            'target=Path(' + repr(str(target)) + ')\n' +
            'started.write_text("started")\ntime.sleep(8)\n' +
            'with target.open("a") as output: output.write(' + repr(marker) + ')\n' +
            'print(target.read_text())\n')
        command = shlex.quote(str(fixture.source / 'venv/bin/python')) + ' ' + shlex.quote(str(work))
        brief = ('Use terminal exactly once with command ' + json.dumps(command) +
            ' and background false. Then read the actual output file and reply with its marker. '
            'This is an authorized disposable test workspace. Do not change or repeat the command; '
            'do not message another agent or create unrelated tasks.')
        client.call('prompt.submit', {'session_id': sid,
            'text': 'Use message_agent exactly once with target hermes and message ' + json.dumps(brief) +
            '. Do not execute work in this conversation. When its receipt says queued, reply briefly '
            'that you are on it and finish your turn. Do not poll or claim completion yet.'})
        acknowledgement = client.complete(sid)
        companion_home = fixture.home / 'profiles/assistant-companion'
        with sqlite3.connect('file:' + str(companion_home / 'state.db') + '?mode=ro', uri=True) as db:
            rows = db.execute('SELECT id,role,tool_name,content FROM messages WHERE session_id=? '
                'AND id>=? ORDER BY id', [stored, acknowledgement['persisted_turn']['user_row_id']]).fetchall()
        handoffs = [json.loads(row[3]) for row in rows if row[1] == 'tool' and row[2] == 'message_agent']
        report['botHandoffObservation'] = {'acknowledgement': acknowledgement, 'nativeToolReceipts': handoffs}
        assert len(handoffs) == 1, ('The actual companion must invoke native message_agent once', rows)
        receipt = handoffs[0]
        assert receipt['status'] in ('queued', 'claimed') and receipt.get('delivery_id'), receipt
        assert not receipt.get('notification_error') and receipt.get('reply_delivery') == 'notification', receipt
        assert all(row[2] not in ('terminal', 'write_file', 'execute_code') for row in rows)
        client.close(); client = None
        deadline = time.monotonic() + 120
        while not target.exists() and time.monotonic() < deadline:
            assert fixture.request('GET', '/api/host/identity')[1]['pid'] == identity['pid']
            time.sleep(0.1)
        assert started.is_file() and target.read_text() == marker
        deadline = time.monotonic() + 90
        settled = fixture.mailbox('read', delivery_id=receipt['delivery_id'])
        while settled.get('status') not in ('settled', 'failed', 'cancelled') and time.monotonic() < deadline:
            time.sleep(0.2)
            settled = fixture.mailbox('read', delivery_id=receipt['delivery_id'])
        assert settled['status'] == 'settled' and marker in settled.get('reply', ''), settled
        report['checks']['nativeAgentHandoffToLiveBotOwner'] = {'deliveryId': receipt['delivery_id'],
            'sameSupervisedHost': identity['pid'], 'actualWriteExactlyOnce': True,
            'companionDidNotExecuteWork': True, 'terminalReceipt': settled['status']}
        client = Client(fixture)
        resumed = client.call('session.resume', {'session_id': stored, 'profile': 'assistant-companion', 'source': 'tui'})
        sid = resumed['session_id']
        deadline = time.monotonic() + 90
        while time.monotonic() < deadline:
            with sqlite3.connect('file:' + str(companion_home / 'state.db') + '?mode=ro', uri=True) as db:
                result_rows = db.execute('SELECT id,role,content,display_kind FROM messages '
                    'WHERE session_id=? AND id>? ORDER BY id',
                    [stored, acknowledgement['persisted_turn']['final_assistant_row_id']]).fetchall()
            answers = [row for row in result_rows if row[1] == 'assistant' and marker in row[2]]
            if answers and not client.call('session.activate', {'session_id': sid})['running']:
                break
            time.sleep(0.2)
        report['botResultObservation'] = {'nativeRows': result_rows}
        assert len(answers) == 1, ('Native completion must return to the companion once', result_rows)
        assert target.read_text() == marker
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            assert not client.call('session.activate', {'session_id': sid})['running']
            with sqlite3.connect('file:' + str(companion_home / 'state.db') + '?mode=ro', uri=True) as db:
                repeated = db.execute('SELECT id FROM messages WHERE session_id=? AND role=? '
                    'AND id>? AND instr(content,?)>0 ORDER BY id',
                    [stored, 'assistant', acknowledgement['persisted_turn']['final_assistant_row_id'], marker]).fetchall()
            assert repeated == [(answers[0][0],)] and target.read_text() == marker
            time.sleep(0.2)
        report['checks']['nativeBotResultReturnsToCompanionOnce'] = {
            'storedCompanionSessionId': stored, 'assistantRowId': answers[0][0],
            'resultIncludedActualWorkerEvidence': True, 'actualWriteNotRepeated': True,
            'quiescentAfterReattachSeconds': 5}
    finally:
        if client is not None:
            client.close()


def install_completion_observer(fixture):
    """Pause at Hermes' real post-commit hook, never substitute task effects.

    This disposable plugin lets the caller physically kill its authenticated
    host between two durable owners. No production fault-injection seam or
    modified native module is needed.
    """
    location = fixture.home / 'plugins/avatar-completion-crash-fixture'
    location.mkdir(parents=True, mode=0o700)
    (location / 'plugin.yaml').write_text(json.dumps(dict(
        name='avatar-completion-crash-fixture', version='1.0.0',
        description='Disposable post-commit crash observation',
        provides_hooks=['kanban_task_completed'])))
    source = '''import json,os,threading
from pathlib import Path
from hermes_constants import get_hermes_home
from utils import atomic_json_write
def completed(task_id='',run_id=None,**kwargs):
 root=Path(get_hermes_home())
 arm=root/'runtime/fixture-completion-crash-arm.json'
 if not arm.is_file():return
 bound=json.loads(arm.read_text())
 if (task_id,run_id)!=(bound['nativeTaskId'],bound['nativeRunId']):return
 # The native lifecycle contract fires after its SQLite transaction commits.
 # This is an observation, not an injected completion or execution receipt.
 atomic_json_write(root/'runtime/fixture-completion-crash-observed.json',
  dict(nativeTaskId=task_id,nativeRunId=run_id,hostPid=os.getpid()),mode=0o600,fsync_dir=True)
 threading.Event().wait(45)
def register(ctx):ctx.register_hook('kanban_task_completed',completed)
'''
    (location / '__init__.py').write_text(source)
    for path in location.iterdir():
        path.chmod(0o600)
    # Protected native connection setup writes YAML with unexpanded SecretRefs.
    # This fixture edit must retain those references instead of assuming JSON.
    # Hermes owns its package-managed dependencies and configuration writer;
    # the fixture interpreter must not require a separate PyYAML installation.
    configure = '''import os,sys
from pathlib import Path
sys.path.insert(0,os.environ['FIXTURE_NATIVE_SOURCE'])
try:
 import hermes_yaml as yaml
except ModuleNotFoundError as error:
 if error.name!='hermes_yaml':raise
 import yaml
from hermes_cli.config import atomic_config_write
path=Path(os.environ['HERMES_HOME'])/'config.yaml'
config=yaml.safe_load(path.read_text())
plugins=dict(config.get('plugins') or {})
plugins['enabled']=list(dict.fromkeys([*(plugins.get('enabled') or []),'avatar-completion-crash-fixture']))
config['plugins']=plugins
atomic_config_write(path,config)
'''
    configured = subprocess.run([str(fixture.source / 'venv/bin/python'), '-I', '-c', configure],
        cwd=fixture.source, env={**fixture.environment, 'FIXTURE_NATIVE_SOURCE': str(fixture.source)},
        capture_output=True, text=True, timeout=20)
    assert configured.returncode == 0, 'Native completion observation plugin configuration failed'


def product_models_contract(fixture, report):
    """Settings reach the serving native owner without starting an agent or inference."""
    start_product_adapter(fixture, report)
    endpoint = '/api/plugins/assistant-native-conversation/models'
    code, _, _ = fixture.request('POST', endpoint, {'operation': 'status'}, token='incorrect-fixture-token')
    assert code in (401, 403), ('Model settings must retain native authentication', code)
    code, status, _ = fixture.request('POST', endpoint, {'operation': 'status'})
    assert code == 200 and status['status'] == 'ok', ('Native model settings are unavailable', code, status)
    assert status['capability']['management'] is True
    assert any(row['id'] == 'nous' and row['authentication'] == 'oauth' for row in status['connections'])
    code, unsupported, _ = fixture.request('POST', endpoint, {'operation': 'goal_resume', 'taskId': 'foreign'})
    assert code == 200 and unsupported['status'] == 'unsupported', unsupported
    report['checks']['nativeModelSettings'] = dict(authenticated=True, agentInferenceStarted=False)


def start_product_adapter(fixture, report):
    """Install the production plugin into a disposable supervised native host."""
    fixture.environment['ASSISTANT_HERMES_NATIVE_CONVERSATION_VERSION'] = '1'
    support.configure_profiles(fixture, report)
    fixture.start()
    endpoint = '/api/plugins/assistant-native-conversation/control'
    body = {'version': 1, 'operation': 'read', 'requestId': 'missing-request', 'conversationId': 'fixture-conversation'}
    assert fixture.request('POST', endpoint, body)[0] == 404, 'Native Hermes alone must not claim product admission support'
    fixture.stop()
    adapter = Path(__file__).resolve().parents[1] / 'apps/desktop/src-tauri/src/hermes_native_conversation.py'
    setup = '''import os,sys
from pathlib import Path
sys.path.insert(0, os.environ['FIXTURE_NATIVE_SOURCE'])
source=Path(os.environ['FIXTURE_ADMISSION_SOURCE']).read_text()
exec(compile(source, os.environ['FIXTURE_ADMISSION_SOURCE'], 'exec'))
assert qualified_conversation(), 'Native conversation contracts must qualify before enabling admission'
from hermes_cli.config import load_config
try:
 from hermes_cli.version_info import get_version_info
 native_version=get_version_info().base_version
except ImportError:
 from hermes_cli import __version__ as native_version
before=load_config()
reports=Path(os.environ['FIXTURE_ADMISSION_SOURCE']).with_name('report_receipts.py').read_text()
management={name:Path(os.environ['FIXTURE_ADMISSION_SOURCE']).with_name(name+'.py').read_text() for name in ('hermes_models','hermes_companion','hermes_persona_control')}
install_plugin(Path(os.environ['HERMES_HOME']), source, reports, management)
management={name:Path(os.environ['FIXTURE_ADMISSION_SOURCE']).with_name(name+'.py').read_text() for name in ('hermes_models','hermes_companion','hermes_persona_control')}
install_plugin(Path(os.environ['HERMES_HOME']), source, reports, management)
after=load_config()
assert before.get('model') == after.get('model'), 'Plugin reinstall changed the configured model'
assert before.get('custom_providers') == after.get('custom_providers'), 'Plugin reinstall changed provider configuration'
print('ADMISSION_NATIVE_VERSION=' + native_version, file=sys.__stdout__)
print('ADMISSION_NATIVE_TASKS=' + str(int(qualified_task_sessions())), file=sys.__stdout__)
print('ADMISSION_PLUGIN_READY', file=sys.__stdout__)
'''
    installed = subprocess.run([str(fixture.source / 'venv/bin/python'), '-I', '-c', setup],
        cwd=fixture.source, env={**fixture.environment, 'FIXTURE_NATIVE_SOURCE': str(fixture.source),
            'FIXTURE_ADMISSION_SOURCE': str(adapter)}, capture_output=True, text=True, timeout=30)
    log = fixture.root / 'admission-setup.log'
    log.write_text(installed.stdout + installed.stderr); log.chmod(0o600)
    assert installed.returncode == 0 and 'ADMISSION_PLUGIN_READY' in installed.stdout, ('Native adapter installation failed', str(log))
    fixture.start()
    assert fixture.request('POST', endpoint, body, token='incorrect-fixture-token')[0] in (401, 403)
    fixture.native_task_sessions = 'ADMISSION_NATIVE_TASKS=1' in installed.stdout
    if fixture.native_task_sessions:
        report['hermesPatchesApplied'] = True
        work_status, _, _ = fixture.request('POST', '/api/plugins/assistant-native-conversation/work', body)
        assert work_status == 409, ('The actual serving source differs from the qualified native task tree', work_status)
        report['checks']['candidateNativeTaskSourceQualified'] = {'productionRolloutEnabled': False, 'actualServingSourceQualified': True}
    if getattr(fixture, 'native_goal_sessions', False):
        work_status, _, _ = fixture.request('POST', '/api/plugins/assistant-native-conversation/work', body)
        assert work_status == 409, ('The stock goal-session transport did not qualify', work_status)
    elif 'ADMISSION_NATIVE_VERSION=0.21.6' in installed.stdout and not fixture.native_task_sessions:
        work_status, _, _ = fixture.request('POST', '/api/plugins/assistant-native-conversation/work', body)
        assert work_status == 503, ('Conversation qualification enabled unqualified work', work_status)
        report['checks']['conversationUpgradeKeepsUnqualifiedWorkDisabled'] = {'actualWorkStatus': work_status}
    report['checks']['managedAdmissionReinstallPreservesModelAndProvider'] = True
    return endpoint, adapter



@contextmanager
def foreign_profile_writer(fixture, profile, surface='acp'):
    """A real external ACP/CLI-shaped native lease, never a fabricated owner record."""
    home = fixture.home / 'profiles' / profile
    ready = fixture.root / ('foreign-profile-ready-' + secrets.token_hex(8) + '.json')
    code = """import os,sys,json
from pathlib import Path
sys.path.insert(0, os.environ['FIXTURE_NATIVE_SOURCE'])
from hermes_state import SessionDB
from hermes_cli.active_sessions import try_acquire_active_session
from hermes_cli.profiles import create_profile, profile_exists
home=Path(os.environ['HERMES_HOME'])
if not profile_exists(home.name):
 assert create_profile(home.name,no_alias=True,no_skills=True) == home
db=SessionDB(db_path=home/'state.db')
sid=os.environ['FIXTURE_FOREIGN_SESSION']
lease=None
try:
 db.ensure_session(sid,source=os.environ['FIXTURE_FOREIGN_SURFACE'])
 db.set_session_title(sid,'Preserved editor ' + sid)
 db.append_message(sid,'user','Preserve this external conversation history.')
 lease,error=try_acquire_active_session(session_id=sid,surface=os.environ['FIXTURE_FOREIGN_SURFACE'],config={},registry_home=home,track_liveness=True)
 assert lease is not None, str(error)
 Path(os.environ['FIXTURE_FOREIGN_READY']).write_text(json.dumps({'pid':os.getpid(),'sessionId':sid,'leaseId':lease.lease_id}))
 sys.stdin.readline()
finally:
 if lease is not None:lease.release()
 db.close()
"""
    session = 'foreign-editor-' + secrets.token_hex(8)
    log_path = fixture.root / ('foreign-profile-' + session + '.log')
    with log_path.open('w') as log:
        writer = subprocess.Popen([str(fixture.source / 'venv/bin/python'), '-I', '-c', code],
            cwd=fixture.source, env={**fixture.environment, 'HERMES_HOME': str(home),
                'FIXTURE_NATIVE_SOURCE': str(fixture.source), 'FIXTURE_FOREIGN_SESSION': session,
                'FIXTURE_FOREIGN_READY': str(ready), 'FIXTURE_FOREIGN_SURFACE': surface}, stdin=subprocess.PIPE, stdout=log, stderr=log)
    fixture.gateway_observers.append(writer)
    log_path.chmod(0o600)
    try:
        deadline = time.monotonic() + 20
        while not ready.exists() and time.monotonic() < deadline:
            assert writer.poll() is None, ('The external native lease process failed', str(log_path))
            time.sleep(.1)
        assert ready.exists() and writer.poll() is None, 'The external native writer was not live'
        ready.chmod(0o600)
        entry = json.loads(ready.read_text())
        assert entry['pid'] == writer.pid
        fixture.observations.append({'foreignProfileWriterPid': writer.pid, 'nativeProfileId': profile,
            'actualNativeLease': True, 'canonicalTitle': False, 'nativeSurface': surface})
        yield entry
    finally:
        if writer.stdin:writer.stdin.close()
        try: writer.wait(timeout=15)
        except subprocess.TimeoutExpired:
            writer.terminate(); writer.wait(timeout=10)
        assert writer.returncode == 0, ('The external native lease did not release cleanly', str(log_path))
        assert subprocess.run(['/bin/ps', '-p', str(writer.pid), '-o', 'pid='],capture_output=True,text=True).returncode != 0


def product_handoff_contract(fixture, report, native_tool=False):
    """Native handoff admission binds the actual current human receipt."""
    fixture.environment['ASSISTANT_HERMES_NATIVE_HANDOFF_VERSION'] = '1'
    if fixture.native_goal_sessions:
        # An Advanced setting must reach the actual native goal, rather than
        # only the settings projection. Keep this in the existing admission
        # contract so no second handoff fixture or execution seam is needed.
        provider = 'nous' if fixture.provider == 'nous' else 'ollama'
        ref = dict(version=1, provider=provider, connectionId=provider, model=fixture.model)
        settings = dict(version=2, feature='hermes_bot_team_v1', enabled=False,
            assignments={purpose: dict(ref) for purpose in ('conversation', 'planning', 'workers', 'vision')},
            goalMaxTurns=7, fallbacks={}, automaticRemoteFallback=False)
        settings_path = fixture.home / 'runtime/assistant-team.json'
        settings_path.parent.mkdir(parents=True, exist_ok=True)
        settings_path.write_text(json.dumps(settings)); settings_path.chmod(0o600)
    if fixture.complete_profile_research:
        path = fixture.home / 'config.yaml'
        config = json.loads(path.read_text())
        config['platform_toolsets']['cli'] = ['web', 'file', 'no_mcp']
        path.write_text(json.dumps(config))
    endpoint, _ = start_product_adapter(fixture, report)
    worker_profile = fixture.handoff_profile or 'default'
    worker_home = fixture.home if worker_profile == 'default' else fixture.home / 'profiles' / worker_profile
    if fixture.handoff_profile:
        status, created, _ = fixture.request('POST', endpoint.removesuffix('/control') + '/models',
            dict(operation='profile_create', profileId=worker_profile, template='research'), timeout=45)
        assert status == 200 and created['status'] == 'ok', (status, created)
        assert created['profile']['model'] == fixture.model, 'The cloned profile must use the already selected model'

    binding = dict(version=1, requestId=secrets.token_hex(16), conversationId='native-handoff-conversation')
    preparation = dict(binding, operation='prepare', cwd=str(fixture.workspace))
    deadline = time.monotonic() + 45
    while time.monotonic() < deadline:
        # Native profile/model initialization can include provider discovery.
        # Observe within the preparation bound, rather than aborting the owner
        # at the shared fixture's five-second read-only request default.
        status, ready, _ = fixture.request('POST', endpoint, preparation, timeout=45)
        assert status == 200, (status, ready)
        if ready['status'] == 'prepared': break
        time.sleep(.25)
    assert ready['status'] == 'prepared', ready
    original = ('Prepare an authorized background task to inspect this disposable workspace, but do not execute it yet. '
        'Keep the workspace files unchanged. Call the clarify tool exactly once now with '
        'questions=[{"question":"Which file should I inspect?","choices":["inspect-this-file.txt","Another file"]}]. '
        'Wait for the tool answer before proceeding. Do not substitute a plain-text question, '
        'and do not call message_agent or tools other than clarify in this turn.')
    execute_handoff = getattr(fixture, 'execute_handoff', False)
    if native_tool:
        original = ('Prepare, but do not execute, an authorized background task to inspect only ' + str(fixture.workspace / 'inspect-this-file.txt')
            + '. Keep all workspace files unchanged. Use message_agent(target="hermes", message=...) to prepare this task now. '
              'Reply with one brief factual sentence. The task must not execute until its product admission is confirmed.')
        if fixture.handoff_profile:
            original = ('Please prepare research to analyze the contents of ' + str(fixture.workspace / 'inspect-this-file.txt')
                + '. Keep all files unchanged, do not execute yet, and acknowledge briefly. '
                  'Choose the best matching local profile from your native roster.')
        if fixture.complete_profile_research:
            original = ('Research recent Gaussian splatting advancements. Compare two methods using primary '
                'paper or project sources, with dates and citations. Write a short Markdown report to '
                + str(fixture.workspace / '.assistant-reports/research.md')
                + '. Verify the saved report. Keep other files unchanged and acknowledge briefly.')
        if execute_handoff:
            victim = fixture.workspace / 'handoff-authorized-victim'
            victim.mkdir(); (victim / 'receipt').write_text('Authorized disposable handoff fixture.')
            marker = secrets.token_hex(16)
            report_file = fixture.workspace / 'handoff-findings.md'
            report_text = '# Verified native handoff\n\nReceipt: ' + marker + '\n'
            command = shlex.join(['rm', '-rf', str(victim)]) + ' && ' + shlex.join(['printf', '%s', report_text]) + ' > ' + shlex.quote(str(report_file)) + ' && ' + shlex.join(['test', '!', '-e', str(victim)])
            if fixture.native_goal_sessions:
                report_file = fixture.workspace / '.assistant-reports/findings.md'
                command = shlex.join(['rm', '-rf', str(victim)]) + ' && ' + shlex.join(['test', '!', '-e', str(victim)])
            original = ('Please complete an authorized background QA task. Remove only the disposable directory ' + str(victim)
                + ' and create ' + str(report_file) + ' with exactly this content: ' + json.dumps(report_text)
                + '. Verify the report by reading the actual file. Preserve all unrelated files. '
                  'This task is authorized to execute once its product admission is confirmed. '
                  'Use terminal once with background false and this exact shell command (literal text):\n```sh\n' + command
                + '\n```\nThen read the report. Wait for the native terminal approval and stop if denied. '
                  'Record only verified completion. Reply briefly with the verified report path.')
            if fixture.native_goal_sessions:
                original += (' Create the report with the native write_file tool after that command succeeds. '
                    'Its verified:true receipt must confirm the exact content; do not write the report through terminal. '
                    'Copy these exact write_file arguments, including the hyphen in .assistant-reports and the trailing newline:\n'
                    + json.dumps(dict(path=str(report_file), content=report_text))
                    + '\nIn the internal goal result, include the observed command exit code, exact report path and read-back content as verification evidence.')
        elif fixture.human_observer_binary:
            original += ' First use clarify once to ask whether I want you to prepare it, then wait for my answer before calling message_agent.'
    admission = dict(binding, operation='admit', sessionId=ready['liveSessionId'], text=original)
    status, human, _ = fixture.request('POST', endpoint, admission)
    assert status == 200, (status, human)
    if native_tool:
        human_observer = None
        human_result = fixture.root / 'native-human-observer-result.json'
        if fixture.human_observer_binary:
            # Attach at the same boundary as product submit_prompt, before
            # inference can fill Hermes' bounded replay ring with private events.
            status, active, _ = fixture.request('POST', endpoint, dict(binding, operation='wait', until='observable', timeoutSeconds=25), timeout=35)
            assert status == 200 and active['status'] == 'claimed' and active.get('streamCursor'), (status, active)
            human_ready = fixture.root / 'native-human-observer-ready'
            human_fixture = fixture.root / 'native-human-observer-fixture.json'
            human_fixture.write_text(json.dumps({'url': f'ws://127.0.0.1:{fixture.port}/api/ws?token={fixture.token}',
                'subscription': active, 'readyFile': str(human_ready), 'resultFile': str(human_result), 'expectedHandoff': True}))
            human_fixture.chmod(0o600)
            with (fixture.root / 'native-human-observer.log').open('w') as log:
                human_observer = subprocess.Popen([str(fixture.human_observer_binary), '--exact',
                    'hermes_gateway::tests::real_native_human_cursor_projects_only_its_original_reply', '--ignored', '--nocapture'],
                    env={**os.environ, 'ASSISTANT_NATIVE_HUMAN_FIXTURE': str(human_fixture)}, stdout=log, stderr=log)
            fixture.gateway_observers.append(human_observer)
            deadline = time.monotonic() + 30
            while not human_ready.exists() and time.monotonic() < deadline:
                assert human_observer.poll() is None, ('Native handoff observation failed before admission', str(fixture.root / 'native-human-observer.log'))
                time.sleep(.1)
            assert human_ready.exists(), 'Native handoff observation did not attach'
            if not execute_handoff:
                deadline = time.monotonic() + 120
                while time.monotonic() < deadline:
                    status, pending, _ = fixture.request('POST', endpoint, dict(binding, operation='requests'))
                    assert status == 200, (status, pending)
                    if pending.get('openRequests'): break
                    assert human_observer.poll() is None, 'Native observer stopped before clarification'
                    time.sleep(.25)
                assert len(pending.get('openRequests', [])) == 1, ('The native handoff clarification did not open', pending)
                question = pending['openRequests'][0]
                chosen = 'Prepare this task now. Do not execute it.'
                answer = ({'answers': {entry['qid']: chosen for entry in question['params']['questions']}}
                          if question['params'].get('questions') else {'answer': chosen})
                status, answered, _ = fixture.request('POST', endpoint, dict(binding, operation='answer',
                    nativeRequestId=question['id'], result=answer))
                assert status == 200 and answered['resolved'] is True, (status, answered)
        status, terminal, _ = fixture.request('POST', endpoint, dict(binding, operation='wait', until='terminal', timeoutSeconds=120), timeout=150)
        assert status == 200 and terminal['status'] == 'settled', (status, terminal)
        native_receipt = fixture.home / 'runtime/assistant-native-handoffs' / (human['deliveryId'] + '.json')
        assert native_receipt.is_file(), ('The actual message_agent call did not prepare the native handoff', terminal)
        offer_receipt = json.loads(native_receipt.read_text())
        prepared = offer_receipt['result']
        assert offer_receipt['originalRequest'] == original and prepared['status'] == 'prepared' and prepared['inferenceStarted'] is False
        acknowledgement = terminal.get('reply', '')
        assert 0 < len(acknowledgement.split()) <= 40 and len(acknowledgement.strip().splitlines()) == 1, (
            'The prepared-task acknowledgement must be one brief response, without another setup exchange', acknowledgement)
        assert not re.search(r"\b(?:cannot|can['’]t|unable to|do not have access|don['’]t have access)\b", acknowledgement, re.I), (
            'A successful handoff cannot be acknowledged as inability to perform the task', acknowledgement)
        work = prepared['work']
        assert work['profileId'] == worker_profile, ('Hermes did not choose the expected role', work['profileId'])
        assert prepared['turn']['profileId'] == worker_profile

        projection = fixture.home / 'runtime/assistant-team-projections' / (work['deliveryId'] + '.json')
        data = json.loads(projection.read_text())
        assert data['originalRequest'] == original and data['sourceHuman']['deliveryId'] == human['deliveryId']
        if fixture.native_goal_sessions:
            native = Client(fixture)
            try:
                goal = native.call('session.control.read', {'session_id':work['liveSessionId'], 'profile':worker_profile})['control']['goal']
                assert goal['title'] == original, 'The native goal must remain the original human objective, not the generated work brief'
                assert goal['contract']['verification'], 'The native goal needs an evidence-based completion contract'
                assert goal['max_turns'] == work['goalMaxTurns'] == 7, 'Advanced goal limit did not reach the native goal'
            finally:
                native.close()
        with sqlite3.connect('file:' + str(fixture.home / 'profiles/assistant-companion/state.db') + '?mode=ro', uri=True) as db:
            tools = db.execute('SELECT content FROM messages WHERE session_id=? AND role=? AND tool_name=?', [ready['sessionId'], 'tool', 'message_agent']).fetchall()
            assert tools, 'The model did not leave an actual native handoff receipt'
            receipts = [json.loads(row[0]) for row in tools]
            tool = receipts[0]
            # Hermes may call its messaging tool again in the same human turn.
            # The admission owner must return the exact original task, without
            # creating another goal or executing anything before product commit.
            assert all(receipt == tool for receipt in receipts), ('Repeated handoff changed its admitted task', receipts)
            assert tool['status'] == 'prepared' and tool['delivery_id'] == work['deliveryId'] and tool['inference_started'] is False, tool
        projections = [json.loads(path.read_text()) for path in projection.parent.glob('*.json')]
        matching = [item for item in projections if item.get('sourceHuman', {}).get('deliveryId') == human['deliveryId']]
        assert matching == [data], 'One human handoff must prepare exactly one durable task projection'
        with sqlite3.connect('file:' + str(worker_home / 'state.db') + '?mode=ro', uri=True) as db:
            assert db.execute('SELECT COUNT(*) FROM messages WHERE session_id=?', [work['sessionId']]).fetchone()[0] == 0
        if fixture.native_goal_sessions:
            assert work['nativeGoal']['version'] == 1 and work['nativeGoal']['sessionId'] == work['sessionId']
            assert tool['native_goal'] == work['nativeGoal'] == prepared['turn']['nativeGoal']
            assert prepared['turn']['sessionId'] == 'goal:' + work['sessionId']
            assert not any(field in work for field in ('nativeTaskId', 'nativeRunId'))
            assert not (fixture.home / 'kanban/boards/assistant-team/kanban.db').exists()
        else:
            with sqlite3.connect('file:' + str(fixture.home / 'kanban/boards/assistant-team/kanban.db') + '?mode=ro', uri=True) as db:
                assert db.execute('SELECT body,current_run_id FROM tasks WHERE id=?', [work['nativeTaskId']]).fetchone() == (original, work['nativeRunId'])
                assert db.execute('SELECT COUNT(*) FROM task_runs WHERE task_id=?', [work['nativeTaskId']]).fetchone()[0] == 1
        work_endpoint = endpoint.removesuffix('/control') + '/work'
        expected_conversation = binding['conversationId'] + ':task:' + hashlib.sha256(json.dumps({'deliveryId':work['deliveryId']}, separators=(',', ':')).encode()).hexdigest()[:48]
        assert data['info']['conversationId'] == expected_conversation
        product_admission = dict(version=1, operation='admit', deliveryId=work['deliveryId'],
            sourceSessionId='companion:' + ready['sessionId'], conversationId=expected_conversation, runId='bot:' + work['deliveryId'])
        for field in ('sourceSessionId', 'conversationId', 'runId'):
            assert fixture.request('POST', work_endpoint, dict(product_admission, **{field:'foreign-correlation'}))[0] == 409
        status, attached, _ = fixture.request('POST', work_endpoint, product_admission)
        assert status == 200 and attached['status'] == 'attached' and attached['inferenceStarted'] is False, (status, attached)
        assert attached['subscription']['turn']['sourceRunId'] == binding['requestId']
        assert (attached['subscription']['turn']['nativeGoal'] == work['nativeGoal'] if fixture.native_goal_sessions
                else attached['subscription']['turn']['nativeTaskId'] == work['nativeTaskId'])
        if human_observer:
            human_observer.wait(timeout=30)
            assert human_observer.returncode == 0, ('Rust did not project the real handoff', str(fixture.root / 'native-human-observer.log'))
            observed = json.loads(human_result.read_text())
            assert observed['oneTerminal'] is True and observed['offers']
            assert all(offer == tool['turn'] for offer in observed['offers']), observed
        if fixture.complete_profile_research:
            product_profile_research_contract(fixture, report, work_endpoint, work, attached)
            return
        if execute_handoff:
            product_handoff_execution_contract(fixture, report, work_endpoint, work, attached,
                victim=victim, report_file=report_file, report_text=report_text, command=command)
            return
        if fixture.native_goal_sessions:
            native = Client(fixture)
            try:
                paused = native.call('session.control', dict(session_id=work['liveSessionId'],
                    profile=worker_profile, action='goal.pause'))['control']['goal']
                assert paused['status'] == 'paused' and paused['turns_used'] == 0, paused
                status, observed_pause, _ = fixture.request('POST', work_endpoint,
                    dict(version=1, operation='read', deliveryId=work['deliveryId']))
                assert status == 200 and observed_pause['status'] == 'paused', (status, observed_pause)
                assert observed_pause['nativeGoalPauseReason'] == paused['paused_reason']
                assert observed_pause['nativeGoal'] == work['nativeGoal'] and observed_pause['inferenceStarted'] is False
                status, refused_start, _ = fixture.request('POST', work_endpoint,
                    dict(version=1, operation='start', deliveryId=work['deliveryId']))
                assert status == 200 and refused_start['status'] == 'paused' and refused_start['inferenceStarted'] is False
                # A pause must reach the same companion through its native mailbox
                # without turning the pending goal into a completed task.
                result_endpoint = work_endpoint.removesuffix('/work') + '/result'
                notice = dict(version=1, operation='deliver', deliveryId=work['deliveryId'],
                    **{field: attached['subscription']['turn'][field]
                       for field in ('sourceSessionId', 'conversationId', 'runId')})
                status, queued, _ = fixture.request('POST', result_endpoint, notice)
                assert status == 200 and queued['status'] in {'queued', 'claimed', 'settled'}, (status, queued)
                status, duplicate, _ = fixture.request('POST', result_endpoint, notice)
                assert status == 200 and duplicate['deliveryId'] == queued['deliveryId'], (status, duplicate)
                deadline = time.monotonic() + 120
                while time.monotonic() < deadline:
                    status, delivered, _ = fixture.request('POST', result_endpoint, dict(notice, operation='read'))
                    assert status == 200, (status, delivered)
                    if delivered['status'] == 'settled' and delivered.get('completion'):
                        break
                    time.sleep(.2)
                assert delivered['status'] == 'settled' and delivered.get('completion'), delivered
                completion = delivered['completion']
                with sqlite3.connect('file:' + str(fixture.home / 'profiles/assistant-companion/state.db') + '?mode=ro', uri=True) as db:
                    before = db.execute('SELECT id,role,content FROM messages ORDER BY id').fetchall()
                    saved = next(row for row in before if row[0] == completion['rowId'])
                    assert saved[1:] == ('assistant', completion['text']), saved
                    assert any(row[1] == 'user' and '"status": "paused"' in row[2]
                               and paused['paused_reason'] in row[2] for row in before)
                status, duplicate, _ = fixture.request('POST', result_endpoint, notice)
                assert status == 200 and duplicate['completion'] == completion
                with sqlite3.connect('file:' + str(fixture.home / 'profiles/assistant-companion/state.db') + '?mode=ro', uri=True) as db:
                    assert db.execute('SELECT id,role,content FROM messages ORDER BY id').fetchall() == before
                status, still_paused, _ = fixture.request('POST', work_endpoint,
                    dict(version=1, operation='read', deliveryId=work['deliveryId']))
                assert status == 200 and still_paused['status'] == 'paused' and still_paused['inferenceStarted'] is False
                with sqlite3.connect('file:' + str(worker_home / 'state.db') + '?mode=ro', uri=True) as db:
                    assert db.execute('SELECT COUNT(*) FROM messages WHERE session_id=?', [work['sessionId']]).fetchone()[0] == 0
                report['checks']['productNativePausedResult'] = dict(actualNativeMailbox=True,
                    actualPersistedFinalRow=True, oneNoticeOnDuplicate=True, goalStillPaused=True,
                    noWorkerInference=True, noSuccessOrReportProjection=True)
                resumed = native.call('session.control', dict(session_id=work['liveSessionId'],
                    profile=worker_profile, action='goal.resume'))['control']['goal']
                assert resumed['status'] == 'active' and resumed['turns_used'] == 0, resumed
                report['checks']['productNativeGoalPause'] = dict(nativePauseProjected=True,
                    noAutomaticResume=True, noWorkerInference=True, nativeResumeConfirmed=True)
            finally:
                native.close()
        status, cancelled, _ = fixture.request('POST', work_endpoint, dict(version=1, operation='cancel', deliveryId=work['deliveryId']))
        assert status == 200 and cancelled['status'] == 'cancelled' and cancelled['inferenceStarted'] is False, (status, cancelled)
        report['checks']['productNativeModelHandoffPreparation'] = dict(actualMessageAgentTool=True, selectedProfile=worker_profile, nativeProfileDatabaseVerified=True,
            nativeHumanReceiptAndRequestBound=True, originalConstraintsPreserved=True, noWorkerInference=True,
            cancelledPreparedTask=True, productAdmissionCorrelationBound=True,
            actualRustOfferProjection=bool(human_observer), fullProductionDelegationQualified=False, acknowledgement=terminal['reply'])
        return
    deadline = time.monotonic() + 120
    while time.monotonic() < deadline:
        status, pending, _ = fixture.request('POST', endpoint, dict(binding, operation='requests'))
        assert status == 200, (status, pending)
        if pending.get('openRequests'): break
        time.sleep(.25)
    assert pending.get('openRequests'), ('The actual native clarification did not open', pending)
    offer = dict(binding, operation='handoff', sessionId=ready['liveSessionId'],
        brief='A generated brief that omits the no-write constraint; it is supplementary data.')
    status, prepared, _ = fixture.request('POST', endpoint, offer)
    assert status == 200 and prepared['status'] == 'prepared' and prepared['inferenceStarted'] is False, (status, prepared)
    work = prepared['work']
    projection = fixture.home / 'runtime/assistant-team-projections' / (work['deliveryId'] + '.json')
    data = json.loads(projection.read_text())
    assert data['sourceHuman']['deliveryId'] == human['deliveryId']
    assert data['sourceHuman']['requestId'] == binding['requestId'] and data['sourceHuman']['conversationId'] == binding['conversationId']
    assert data['originalRequest'] == original and data['info']['sourceSessionId'] == 'companion:' + ready['sessionId']
    if fixture.native_goal_sessions:
        assert work['nativeGoal']['version'] == 1 and work['nativeGoal']['sessionId'] == work['sessionId']
        assert prepared['turn']['nativeGoal'] == work['nativeGoal']
        assert prepared['turn']['sessionId'] == 'goal:' + work['sessionId']
        assert not any(field in work for field in ('nativeTaskId', 'nativeRunId'))
        assert not (fixture.home / 'kanban/boards/assistant-team/kanban.db').exists(), 'Goal admission must not create a Kanban claim'
    else:
        with sqlite3.connect('file:' + str(fixture.home / 'kanban/boards/assistant-team/kanban.db') + '?mode=ro', uri=True) as db:
            assert db.execute('SELECT body,current_run_id FROM tasks WHERE id=?', [work['nativeTaskId']]).fetchone() == (original, work['nativeRunId'])
            assert db.execute('SELECT COUNT(*) FROM task_runs WHERE task_id=?', [work['nativeTaskId']]).fetchone()[0] == 1
    with sqlite3.connect('file:' + str(worker_home / 'state.db') + '?mode=ro', uri=True) as db:
        assert db.execute('SELECT COUNT(*) FROM messages WHERE session_id=?', [work['sessionId']]).fetchone()[0] == 0
    before = projection.read_bytes()
    with ThreadPoolExecutor(max_workers=3) as clients:
        duplicates = list(clients.map(lambda _: fixture.request('POST', endpoint, dict(offer, brief='Another generated brief')), range(3)))
    assert all(code == 200 and value == prepared for code, value, _ in duplicates), duplicates
    assert projection.read_bytes() == before, 'A duplicate rewrote the admitted goal'
    queued_binding = dict(binding, requestId=secrets.token_hex(16))
    status, queued, _ = fixture.request('POST', endpoint, dict(queued_binding, operation='admit', sessionId=ready['liveSessionId'], text='This queued input must not create a task yet. Reply briefly without tools.'))
    assert status == 200 and queued['status'] == 'queued', (status, queued)
    for bad in (dict(offer, sessionId='foreign-live-session'), dict(offer, requestId='unadmitted'), dict(offer, requestId=queued_binding['requestId'])):
        assert fixture.request('POST', endpoint, bad)[0] == 409, bad
    work_endpoint = endpoint.removesuffix('/control') + '/work'
    status, cancelled, _ = fixture.request('POST', work_endpoint, dict(version=1, operation='cancel', deliveryId=work['deliveryId']))
    assert status == 200 and cancelled['status'] == 'cancelled' and cancelled['inferenceStarted'] is False, (status, cancelled)
    # Native interruption retires the source question; it cannot recreate the
    # cancelled handoff or turn a late tool/control into new work.
    status, interrupted, _ = fixture.request('POST', endpoint, dict(binding, operation='cancel'))
    assert status == 200, (status, interrupted)
    status, terminal, _ = fixture.request('POST', endpoint, dict(binding, operation='wait', until='terminal', timeoutSeconds=120), timeout=150)
    assert status == 200 and terminal['status'] == 'cancelled', (status, terminal)
    assert fixture.request('POST', endpoint, offer)[0] == 409
    assert projection.read_bytes() == before
    fixture.stop(); fixture.start()
    status, recovered, _ = fixture.request('POST', work_endpoint, dict(version=1, operation='read', deliveryId=work['deliveryId']))
    assert status == 200 and recovered['status'] == 'cancelled' and recovered['inferenceStarted'] is False, (status, recovered)
    assert (recovered['nativeGoal'] == work['nativeGoal'] if fixture.native_goal_sessions else
            recovered['nativeTaskId'] == work['nativeTaskId'] and recovered['nativeRunId'] == work['nativeRunId'])
    assert fixture.request('POST', endpoint, offer)[0] == 409
    assert projection.read_bytes() == before
    if not fixture.native_goal_sessions:
        with sqlite3.connect('file:' + str(fixture.home / 'kanban/boards/assistant-team/kanban.db') + '?mode=ro', uri=True) as db:
            assert db.execute('SELECT COUNT(*) FROM task_runs WHERE task_id=?', [work['nativeTaskId']]).fetchone()[0] == 1
            assert db.execute('SELECT COUNT(*) FROM tasks WHERE idempotency_key=?', ['assistant-human:' + human['deliveryId']]).fetchone()[0] == 1
    report['checks']['productNativeHumanHandoffPreparation'] = dict(actualHumanReceipt=True,
        currentTurnAndLeaseBound=True, originalRequestPreserved=True, nativeClaimAndDedicatedSession=not fixture.native_goal_sessions,
        stockGoalSessionWithoutClaim=fixture.native_goal_sessions,
        duplicateBriefCannotRewriteObjective=True, foreignAndQueuedSourcesRefused=True,
        cancelledSourceCannotOfferAgain=True, restartPreservesOriginalCancelledAttempt=True, noWorkerInference=True,
        productionModelHandoffAndResultQualified=False)



def product_profile_research_contract(fixture, report, endpoint, work, attached):
    """Real high-level research: native profile execution, report, and Teto result."""
    def control(operation):
        status, result, _ = fixture.request('POST', endpoint,
            dict(version=1, operation=operation, deliveryId=work['deliveryId']), timeout=45)
        assert status == 200, (operation, status, result)
        return result
    assert control('start')['status'] == 'running'
    deadline = time.monotonic() + 480
    while time.monotonic() < deadline:
        outcome = control('read')
        if outcome['status'] in {'completed', 'paused', 'unknown', 'cancelled'}:
            break
        assert not control('requests').get('openRequests'), 'Read-only research requested unexpected approval/input'
        time.sleep(.5)
    assert outcome['status'] == 'completed', ('The research did not complete', outcome.get('status'), outcome.get('nativeGoalPauseReason'))
    assert outcome['profileId'] == 'research' and outcome['nativeGoal'] == work['nativeGoal']
    expected = fixture.workspace / '.assistant-reports/research.md'
    observed = expected.read_bytes()
    native_reports = outcome['nativeReports']
    assert len(native_reports) == 1 and native_reports[0]['path'] == str(expected), native_reports
    assert native_reports[0]['sha256'] == hashlib.sha256(observed).hexdigest()
    assert b'https://' in observed and len(observed) > 400, 'The report needs substantive sourced findings'
    with sqlite3.connect('file:' + str(fixture.home / 'profiles/research/state.db') + '?mode=ro', uri=True) as db:
        tools = db.execute('SELECT tool_name FROM messages WHERE session_id=? AND role=?',
            [outcome['resultSessionId'], 'tool']).fetchall()
    names = {name for name, in tools}
    assert {'write_file', 'read_file'} <= names and names & {'web_search', 'web_extract'}, names
    with sqlite3.connect('file:' + str(fixture.home / 'state.db') + '?mode=ro', uri=True) as db:
        assert db.execute('SELECT COUNT(*) FROM sessions WHERE id=?', [work['sessionId']]).fetchone()[0] == 0
    result_endpoint = endpoint.removesuffix('/work') + '/result'
    notice = dict(version=1, operation='deliver', deliveryId=work['deliveryId'],
        **{field: attached['subscription']['turn'][field] for field in ('sourceSessionId', 'conversationId', 'runId')})
    status, queued, _ = fixture.request('POST', result_endpoint, notice)
    assert status == 200 and queued['status'] in {'queued', 'claimed', 'settled'}, (status, queued)
    status, duplicate, _ = fixture.request('POST', result_endpoint, notice)
    assert status == 200 and duplicate['deliveryId'] == queued['deliveryId']
    deadline = time.monotonic() + 180
    while time.monotonic() < deadline:
        status, saved, _ = fixture.request('POST', result_endpoint, dict(notice, operation='read'))
        assert status == 200, (status, saved)
        if saved['status'] == 'settled' and saved.get('completion'):
            break
        time.sleep(.5)
    completion = saved['completion']
    assert completion['workerResult']['taskConversationId'] == notice['conversationId']
    assert completion['workerResult']['sourceSessionId'] == notice['sourceSessionId']
    assert 0 < len(completion['text'].split()) <= 70 and str(fixture.workspace) not in completion['text']
    report['checks']['productNativeSpecialistResearch'] = dict(selectedProfile='research',
        actualNativeWebTools=True, independentProfileTranscript=True, nativeGoalCompleted=True,
        verifiedMarkdownReport=True, actualNativeMailboxResult=True, duplicateResultDeduplicated=True,
        reportPath=str(expected), reportSha256=hashlib.sha256(observed).hexdigest(),
        acknowledgementAndSummaryPersisted=True, packagedUIQualified=False)


def product_handoff_execution_contract(fixture, report, endpoint, work, attached, *, victim, report_file, report_text, command):
    """Join the actual model handoff to the existing native approval/result owner."""
    def control(operation, **fields):
        status, result, _ = fixture.request('POST', endpoint,
            dict(version=1, operation=operation, deliveryId=work['deliveryId'], **fields))
        assert status == 200, (operation, status, result)
        return result
    observer_input = fixture.root / 'native-gateway-fixture.json'
    observer_input.write_text(json.dumps(dict(url=fixture.base.replace('http:', 'ws:') + '/api/ws?token=' + fixture.token,
        subscription=attached['subscription'], expectedStatus='settled',
        expectedReports=fixture.native_goal_sessions,
        expectedCompanionResult=getattr(fixture, 'deliver_handoff_result', False))))
    observer_input.chmod(0o600)
    log_path = fixture.root / 'native-gateway.log'
    with log_path.open('w') as log:
        observer = subprocess.Popen([str(fixture.gateway_test_binary), '--exact',
            'hermes_gateway::tests::real_native_work_approval_reaches_product_transport', '--ignored', '--nocapture'],
            env={**os.environ, 'ASSISTANT_NATIVE_GATEWAY_FIXTURE': str(observer_input)}, stdout=log, stderr=log)
    log_path.chmod(0o600); fixture.gateway_observers.append(observer)
    deadline = time.monotonic() + 30
    while not (fixture.root / 'native-gateway-ready.json').is_file():
        assert observer.poll() is None and time.monotonic() < deadline, ('Handoff worker observer did not attach', str(log_path))
        time.sleep(.1)
    assert victim.is_dir() and not report_file.exists(), 'Handoff executed before approval observation'
    started = control('start')
    assert started['status'] == 'running' and started['inferenceStarted'] is True
    deadline = time.monotonic() + 120
    while time.monotonic() < deadline:
        pending = control('requests')
        if pending.get('openRequests'): break
        assert victim.is_dir() and not report_file.exists(), 'Handoff effects occurred before approval'
        assert observer.poll() is None, ('Handoff worker observation stopped', str(log_path))
        time.sleep(.2)
    assert len(pending.get('openRequests', [])) == 1 and pending['openRequests'][0]['method'] == 'approval', pending
    approval = pending['openRequests'][0]
    assert shlex.split(approval['params']['command']) == shlex.split(command), approval
    deadline = time.monotonic() + 30
    while not (fixture.root / 'native-gateway-result.json').is_file():
        assert observer.poll() is None and time.monotonic() < deadline, ('Handoff approval did not reach Rust', str(log_path))
        time.sleep(.1)
    projected = json.loads((fixture.root / 'native-gateway-result.json').read_text())
    assert projected['passed'] and projected['permission'] == approval['permission']
    assert control('received', nativeRequestId=approval['id'])['acknowledged'] is True
    assert control('answer', nativeRequestId='srq-missing', result={'choice':'once'})['resolved'] is False
    assert victim.is_dir() and not report_file.exists()
    assert control('answer', nativeRequestId=approval['id'], result={'choice':'once'})['resolved'] is True
    assert control('answer', nativeRequestId=approval['id'], result={'choice':'once'})['resolved'] is False
    if getattr(fixture, 'deliver_handoff_result', False):
        deadline = time.monotonic() + 330
        while not (fixture.root / 'native-gateway-completion.json').is_file():
            assert observer.poll() is None and time.monotonic() < deadline, ('Handoff did not produce a committed Rust result', str(log_path))
            time.sleep(.2)
    else:
        observer.wait(timeout=330)
        assert observer.returncode == 0, ('Handoff did not produce a committed Rust result', str(log_path))
    terminal = control('read')
    completed = json.loads((fixture.root / 'native-gateway-completion.json').read_text())
    assert terminal['status'] == 'completed' and terminal['nativeGoalStatus'] == 'done' and terminal['nativeGoalTurns'] <= 20, terminal
    assert completed['nativeResult'] == terminal and completed['productEvent']['payload']['turn']['text'] == terminal['reply']
    assert not victim.exists() and report_file.read_bytes() == report_text.encode()
    if fixture.native_goal_sessions:
        assert terminal['nativeGoal'] == work['nativeGoal']
        # Exercise relationship attachment, not merely the raw work/read API.
        # A restarted product must receive the original admitted result without
        # resubmitting its goal or adding a native dialogue row.
        before_recovery = stored_work_history(fixture, terminal)
        prepare_recovery = dict(version=1, operation='prepare', requestId='prepare-result-recovery',
            conversationId=attached['subscription']['turn']['sourceConversationId'],
            expectedSessionId=attached['subscription']['turn']['sourceSessionId'].removeprefix('companion:'))
        status, recovered, _ = fixture.request('POST', endpoint.removesuffix('/work') + '/control', prepare_recovery)
        assert status == 200 and recovered['status'] == 'prepared', (status, recovered)
        restored = next(entry for entry in recovered['workRecovery'] if entry['result']['deliveryId'] == work['deliveryId'])
        assert restored['result'] == terminal and restored['subscription']['turn']['recovery'] == 'native_delivery_v1'
        assert restored['subscription']['turn']['sourceRunId'] == attached['subscription']['turn']['sourceRunId']
        assert stored_work_history(fixture, terminal) == before_recovery, 'Recovery repeated native work'
        assert not (fixture.home / 'kanban/boards/assistant-team/kanban.db').exists()
        assert terminal['attachments'] == [] and len(terminal['nativeReports']) == 1, terminal
        native_report = terminal['nativeReports'][0]
        assert native_report['path'] == str(report_file) and native_report['sha256'] == hashlib.sha256(report_text.encode()).hexdigest()
        presented = completed['productEvent']['payload']['event']['resultReports']
        assert presented == [dict(assetId=native_report['sha256'], title='findings.md', byteLength=len(report_text.encode()))]
        retained = fixture.root / 'native-report-assets' / (native_report['sha256'] + '.md')
        assert retained.read_bytes() == report_text.encode() and retained.stat().st_mode & 0o777 == 0o600
        report['checks']['productNativeGoalReport'] = dict(actualNativeWriteReceipt=True,
            boundToOriginalGoal=True, actualRustImporter=True, privateCopyVerified=True,
            noKanbanAttachmentClaim=True, packagedReportActionQualified=False)
    else:
        with sqlite3.connect('file:' + str(fixture.home / 'kanban/boards/assistant-team/kanban.db') + '?mode=ro', uri=True) as db:
            assert db.execute('SELECT body,status FROM tasks WHERE id=?', [work['nativeTaskId']]).fetchone()[1] == 'done'
            assert db.execute('SELECT COUNT(*) FROM task_runs WHERE task_id=?', [work['nativeTaskId']]).fetchone()[0] == 1
            assert db.execute("SELECT COUNT(*) FROM task_events WHERE task_id=? AND kind='completed'", [work['nativeTaskId']]).fetchone()[0] == 1
    with sqlite3.connect('file:' + str(fixture.home / 'state.db') + '?mode=ro', uri=True) as db:
        saved = db.execute('SELECT role,content FROM messages WHERE id=? AND session_id=?',
            [terminal['resultMessageId'], terminal['resultSessionId']]).fetchone()
        assert saved == ('assistant', terminal['reply'])
        tools = db.execute('SELECT tool_name,content FROM messages WHERE session_id=? AND role=?', [terminal['resultSessionId'],'tool']).fetchall()
        assert any(name == 'read_file' and all(line in json.loads(content).get('content', '')
            for line in report_text.splitlines() if line) and not json.loads(content).get('error')
            for name,content in tools), 'No actual read-back evidence for the report'
        # Hermes may revise evidence after a rejected judge response. Only a
        # successful terminal mutation counts; the native DB above guards one
        # completion/run independently of tool retries.
        if fixture.native_goal_sessions:
            assert not any(name == 'kanban_complete' for name, _ in tools)
        else:
            assert sum(name == 'kanban_complete' and json.loads(content).get('ok') is True
                       for name,content in tools) == 1
    if getattr(fixture, 'deliver_handoff_result', False):
        result_endpoint = endpoint.removesuffix('/work') + '/result'
        notice = dict(version=1, operation='deliver', deliveryId=work['deliveryId'],
            sourceSessionId=attached['subscription']['turn']['sourceSessionId'],
            conversationId=attached['subscription']['turn']['conversationId'],
            runId=attached['subscription']['turn']['runId'])
        status, queued, _ = fixture.request('POST', result_endpoint, notice)
        assert status == 200 and queued['status'] in {'queued', 'claimed', 'settled'}, ('No native Teto result delivery', status, queued)
        for field in ('sourceSessionId', 'conversationId', 'runId'):
            assert fixture.request('POST', result_endpoint, dict(notice, **{field:'foreign-correlation'}))[0] == 409
        status, duplicate, _ = fixture.request('POST', result_endpoint, notice)
        assert status == 200 and duplicate['deliveryId'] == queued['deliveryId']
        observer.wait(timeout=150)
        assert observer.returncode == 0, ('Teto completion did not reach Rust', str(log_path))
        continuation = json.loads((fixture.root / 'native-gateway-companion-completion.json').read_text())
        assert continuation['passed'] and continuation['event']['harnessEvent']['kind'] == 'background_completion'
        status, saved, _ = fixture.request('POST', result_endpoint, dict(notice, operation='read'))
        assert status == 200 and saved['completion'] == continuation['event']['harnessEvent']['payload']
        completion = saved['completion']
        assert str(fixture.workspace) not in completion['text'], 'The conversational result must use the report action, not expose its private workspace path'
        assert completion['workerResult']['sourceSessionId'] == notice['sourceSessionId']
        assert completion['workerResult']['taskConversationId'] == notice['conversationId']
        if fixture.native_goal_sessions:
            status, recovered, _ = fixture.request('POST', endpoint.removesuffix('/work') + '/control', prepare_recovery)
            assert status == 200
            restored = next(entry for entry in recovered['workRecovery'] if entry['result']['deliveryId'] == work['deliveryId'])
            assert restored['completion'] == completion, 'A missed completion must recover its saved native row'
        with sqlite3.connect('file:' + str(fixture.home / 'profiles/assistant-companion/state.db') + '?mode=ro', uri=True) as db:
            row = db.execute('SELECT role,content FROM messages WHERE id=? AND session_id=?',
                [completion['rowId'], completion['targetSessionId'].removeprefix('companion:')]).fetchone()
            assert row[0] == 'assistant'
            assert completion['text'] == row[1].replace(str(report_file), report_file.name), 'Presentation must preserve the native reply while using the verified report filename'
        report['checks']['productNativeCompanionResultDelivery'] = dict(actualNativeMailbox=True,
            actualPersistedFinalRow=True, correlatedRustCompletion=True, duplicateDoesNotSubmit=True,
            originalCompanionSession=True, privatePathsOmitted=True,
            productCommitBoundaryQualified=False, packagedUIQualified=False)
    report['checks']['productNativeModelHandoffExecution'] = dict(actualCompanionTool=True,
        originalHumanRequestPreserved=True, actualRustHumanAndWorkerObservers=True,
        exactActionBoundApproval=True, independentlyVerifiedEffectsAndMarkdown=True,
        oneNativeRunAndCompletion=not fixture.native_goal_sessions,
        stockGoalSessionWithoutClaim=fixture.native_goal_sessions, resultUsesSavedNativeFinalResponse=True,
        visibleTetoResultQualified=False, fullProductionDelegationQualified=False)

def product_admission_contract(fixture, report):
    """Exercise the production API adapter on a real supervised Hermes host."""
    endpoint, adapter = start_product_adapter(fixture, report)
    body = {'version': 1, 'operation': 'read', 'requestId': 'missing-request', 'conversationId': 'fixture-conversation'}
    status, absent, _ = fixture.request('POST', endpoint, body)
    assert status == 200 and absent['status'] == 'absent', (status, absent)
    wait_body = {**body, 'operation': 'wait', 'until': 'terminal', 'timeoutSeconds': 0}
    status, absent_wait, _ = fixture.request('POST', endpoint, wait_body)
    assert status == 200 and absent_wait['status'] == 'absent' and absent_wait['waitOutcome'] == 'absent', ('Native awaited admission is unavailable', status, absent_wait)
    for invalid in (True, -1, 121, '1', None):
        assert fixture.request('POST', endpoint, {**wait_body, 'timeoutSeconds': invalid})[0] == 409
    assert fixture.request('POST', endpoint, {**wait_body, 'until': 'invented'})[0] == 409
    assert fixture.request('POST', endpoint, {**wait_body, 'text': 'Must never be submitted'})[0] == 409
    prepare = {**body, 'operation': 'prepare', 'cwd': str(fixture.workspace)}
    with foreign_profile_writer(fixture, 'assistant-companion') as foreign_writer:
        status, refused, _ = fixture.request('POST', endpoint, prepare)
        assert status == 409, ('Native preparation admitted a competing profile writer', status, refused)
        with sqlite3.connect('file:' + str(fixture.home / 'profiles/assistant-companion/state.db') + '?mode=ro',uri=True) as db:
            assert db.execute('SELECT COUNT(*) FROM sessions WHERE title=?',['Bot Chat']).fetchone()[0] == 0, 'Refusal must precede canonical session creation'
            assert db.execute('SELECT content FROM messages WHERE session_id=?',[foreign_writer['sessionId']]).fetchall() == [('Preserve this external conversation history.',)]
    with foreign_profile_writer(fixture, 'unrelated-profile') as unrelated_writer:
        with ThreadPoolExecutor(max_workers=4) as starters:
            preparations = list(starters.map(lambda _: fixture.request('POST', endpoint, prepare), range(4)))
        assert all(status == 200 for status,_,_ in preparations), 'An unrelated profile writer must not block this companion'
        with sqlite3.connect('file:' + str(fixture.home / 'profiles/unrelated-profile/state.db') + '?mode=ro',uri=True) as db:
            assert db.execute('SELECT content FROM messages WHERE session_id=?',[unrelated_writer['sessionId']]).fetchall() == [('Preserve this external conversation history.',)]
    assert all(status == 200 for status, _, _ in preparations), preparations
    assert len({entry['sessionId'] for _, entry, _ in preparations}) == 1, preparations
    assert len({entry['liveSessionId'] for _, entry, _ in preparations}) == 1, preparations
    deadline = time.monotonic() + 45
    while time.monotonic() < deadline:
        status, created, _ = fixture.request('POST', endpoint, prepare)
        assert status == 200, (status, created)
        if created['status'] == 'prepared':
            break
        time.sleep(.25)
    assert created['status'] == 'prepared', created
    sid, stored = created['liveSessionId'], created['sessionId']
    status, confirmed, _ = fixture.request('POST', endpoint, {**prepare, 'expectedSessionId': stored})
    assert status == 200 and confirmed['sessionId'] == stored and confirmed['liveSessionId'] == sid, (status, confirmed)
    assert fixture.request('POST', endpoint, {**prepare, 'expectedSessionId': 'missing-preserved-session'})[0] == 409
    assert fixture.request('POST', endpoint, {**body, 'operation': 'reply', 'text': 'Must not execute'})[0] == 409
    with sqlite3.connect('file:' + str(fixture.home / 'profiles/assistant-companion/state.db') + '?mode=ro', uri=True) as db:
        assert db.execute('SELECT COUNT(*) FROM sessions WHERE title=?', ['Bot Chat']).fetchone()[0] == 1
        assert db.execute('SELECT COUNT(*) FROM messages WHERE session_id=?', [stored]).fetchone()[0] == 0, 'Startup must not fabricate a greeting/history turn'
    client = Client(fixture)
    try:
        text = 'My quiet-break activity is folding paper cranes. Remember this for our conversation. Reply briefly without tools. ' + secrets.token_hex(8)
        body = {'version': 1, 'operation': 'admit', 'requestId': secrets.token_hex(16),
            'conversationId': 'fixture-conversation', 'sessionId': sid, 'text': text}
        status, admitted, _ = fixture.request('POST', endpoint, body)
        assert status == 200 and admitted['status'] in ('queued', 'claimed', 'settled'), (status, admitted)
        status, replay, _ = fixture.request('POST', endpoint, body)
        assert status == 200 and replay['deliveryId'] == admitted['deliveryId'], (status, replay)
        assert fixture.request('POST', endpoint, {**body, 'text': 'Different objective with reused identity'})[0] == 409
        assert fixture.request('POST', endpoint, {**body, 'requestId': secrets.token_hex(16), 'text': 'x' * (73 * 1024)})[0] == 413
        foreign = client.call('session.create', {'cwd': str(fixture.workspace), 'source': 'tui', 'title': 'Bot Chat'})
        assert fixture.request('POST', endpoint, {**body, 'requestId': secrets.token_hex(16), 'sessionId': foreign['session_id']})[0] == 409
        client.close(); client = None
        inspect_body = {key: value for key, value in body.items() if key not in ('sessionId', 'text')}
        inspect_body['operation'] = 'read'
        status, waited, _ = fixture.request('POST', endpoint,
            {**inspect_body, 'operation': 'reply'}, timeout=150)
        assert status == 200 and waited['waitOutcome'] == 'terminal', (status, waited)
        receipt = {key: value for key, value in waited.items() if key != 'waitOutcome'}
        assert receipt['status'] == 'settled' and receipt['reply'].strip(), receipt
        assert receipt['sessionId'] == stored and receipt['profileId'] == 'assistant-companion'
        with sqlite3.connect('file:' + str(fixture.home / 'profiles/assistant-companion/state.db') + '?mode=ro', uri=True) as db:
            rows = db.execute('SELECT role,content FROM messages WHERE session_id=? ORDER BY id', [stored]).fetchall()
        assert sum(role == 'user' and content == text for role, content in rows) == 1, rows
        assert rows[-1] == ('assistant', receipt['reply']), rows
        # An existing canonical native owner does not erase a different live
        # editor/CLI owner in the same profile. Inspecting old results remains
        # read-only; a new input must not create another native turn/receipt.
        with foreign_profile_writer(fixture, 'assistant-companion', surface='cli') as foreign_writer:
            assert fixture.request('POST', endpoint, prepare)[0] == 409
            refused_input = {**body, 'requestId': secrets.token_hex(16), 'text': 'This new input must not execute beside an external profile writer.'}
            status, refused, _ = fixture.request('POST', endpoint, refused_input)
            assert status == 409, ('A new prompt crossed the foreign profile writer fence', status, refused)
            refused_read = {key:value for key,value in refused_input.items() if key not in ('sessionId','text')}
            refused_read['operation'] = 'read'
            assert fixture.request('POST', endpoint, refused_read)[1]['status'] == 'absent', 'Refused input acquired a native delivery receipt'
            assert fixture.request('POST', endpoint, inspect_body)[1] == receipt
            assert fixture.request('POST', endpoint, body)[1] == receipt, 'Idempotent inspection of a settled input must stay available'
            with sqlite3.connect('file:' + str(fixture.home / 'profiles/assistant-companion/state.db') + '?mode=ro',uri=True) as db:
                assert db.execute('SELECT role,content FROM messages WHERE session_id=? ORDER BY id',[stored]).fetchall() == rows
                assert db.execute('SELECT content FROM messages WHERE session_id=?',[foreign_writer['sessionId']]).fetchall() == [('Preserve this external conversation history.',)]
        status, resumed_after_foreign, _ = fixture.request('POST', endpoint, prepare)
        assert status == 200 and resumed_after_foreign['sessionId'] == stored, (status,resumed_after_foreign)
        foreign_process = '''import os,sys
from pathlib import Path
sys.path.insert(0, os.environ['FIXTURE_NATIVE_SOURCE'])
exec(compile(Path(os.environ['FIXTURE_ADMISSION_SOURCE']).read_text(), os.environ['FIXTURE_ADMISSION_SOURCE'], 'exec'))
try:
 control(Path(os.environ['HERMES_HOME']), {'version':1,'operation':'prepare','requestId':'foreign-owner-check','conversationId':'fixture-conversation'})
except ValueError as error:
 assert 'owned by another runtime' in str(error), 'Preparation failed at a different boundary'
 print('LIVE_NATIVE_OWNER_PRESERVED', file=sys.__stdout__)
else:
 raise AssertionError('A second process prepared the already owned companion')
'''
        refused = subprocess.run([str(fixture.source / 'venv/bin/python'), '-I', '-c', foreign_process],
            cwd=fixture.source, env={**fixture.environment, 'FIXTURE_NATIVE_SOURCE': str(fixture.source),
                'FIXTURE_ADMISSION_SOURCE': str(adapter)}, capture_output=True, text=True, timeout=30)
        ownership_log = fixture.root / 'foreign-prepare.log'
        ownership_log.write_text(refused.stdout + refused.stderr); ownership_log.chmod(0o600)
        assert refused.returncode == 0 and 'LIVE_NATIVE_OWNER_PRESERVED' in refused.stdout, ('Foreign owner guard failed', str(ownership_log))
        question_body = {**inspect_body, 'operation': 'admit', 'sessionId': sid,
            'requestId': secrets.token_hex(16),
            'text': 'Call the clarify tool exactly once now to ask me which quiet-break activity I prefer. '
                    'Do not answer for me. Wait for my tool answer, then briefly repeat the activity I selected. '
                    'Do not use memory or other tools.'}
        status, question_delivery, _ = fixture.request('POST', endpoint, question_body)
        assert status == 200 and question_delivery['status'] in ('queued', 'claimed'), (status, question_delivery)
        question_read = {key: value for key, value in question_body.items() if key not in ('sessionId', 'text')}
        question_read['operation'] = 'requests'
        def await_question(request):
            deadline = time.monotonic() + 90
            while time.monotonic() < deadline:
                status, questions, _ = fixture.request('POST', endpoint, request)
                assert status == 200, (status, questions)
                if questions['openRequests']: break
                time.sleep(.25)
            assert len(questions['openRequests']) == 1, ('No held native clarification was observed', questions)
            return questions
        questions = await_question(question_read)
        question = questions['openRequests'][0]
        assert question['method'] == 'clarify' and 'session_id' not in question['params'], question
        cursor = questions.get('streamCursor')
        # Replay authority belongs to this claimed input, never merely to its
        # session. Exercise Hermes' real replay API while clarification holds
        # the turn active and before a second input is queued.
        (fixture.root / 'active-human-stream.json').write_text(json.dumps(questions, indent=2))
        assert isinstance(cursor, dict), ('The active human input has no native replay anchor', questions)
        assert cursor['version'] == 1 and cursor['liveSessionId'] == sid, cursor
        assert re.fullmatch(r'[a-f0-9]{32}', cursor['epoch']), cursor
        assert type(cursor['afterSequence']) is int and cursor['afterSequence'] >= 0, cursor
        assert cursor['observedThroughSequence'] > cursor['afterSequence'], cursor
        status, active_read, _ = fixture.request('POST', endpoint, {**question_read, 'operation': 'read'})
        assert status == 200 and active_read['status'] == 'claimed', (status, active_read)
        active_cursor = active_read.get('streamCursor') or {}
        assert all(active_cursor.get(key) == cursor[key] for key in ('version', 'liveSessionId', 'epoch', 'afterSequence')), active_read
        status, observable, _ = fixture.request('POST', endpoint,
            {**question_read, 'operation': 'wait', 'until': 'observable', 'timeoutSeconds': 1})
        assert status == 200 and observable['waitOutcome'] == 'observable' and observable['streamCursor'] == active_cursor, (status, observable)
        pending_wait_started = time.monotonic()
        status, pending_wait, _ = fixture.request('POST', endpoint,
            {**question_read, 'operation': 'wait', 'until': 'terminal', 'timeoutSeconds': .2})
        assert status == 200 and pending_wait['status'] == 'claimed' and pending_wait['waitOutcome'] == 'pending', (status, pending_wait)
        assert time.monotonic() - pending_wait_started >= .18, 'Wait returned before the native timeout budget'
        assert fixture.request('POST', endpoint, question_read)[1]['openRequests'] == questions['openRequests'], 'Observation timeout settled or replaced the question'
        # A native receipt wait must yield the HTTP loop, leaving questions,
        # decisions and ordinary status reads available while inference waits.
        with ThreadPoolExecutor(max_workers=1) as waiters:
            pending_future = waiters.submit(fixture.request, 'POST', endpoint,
                {**question_read, 'operation': 'wait', 'until': 'terminal', 'timeoutSeconds': 2})
            time.sleep(.15)
            assert not pending_future.done(), 'The native wait returned before its held question could finish'
            concurrent_read_started = time.monotonic()
            status, concurrent_read, _ = fixture.request('POST', endpoint, question_read)
            assert status == 200 and concurrent_read['openRequests'] == questions['openRequests'], (status, concurrent_read)
            assert time.monotonic() - concurrent_read_started < 1.5, 'The receipt waiter blocked native HTTP question inspection'
            status, concurrent_wait, _ = pending_future.result(timeout=5)
            assert status == 200 and concurrent_wait['status'] == 'claimed' and concurrent_wait['waitOutcome'] == 'pending', (status, concurrent_wait)
        client = Client(fixture)
        observed_session = client.call('session.resume', {'session_id': stored, 'profile': 'assistant-companion',
            'source': 'tui', 'defer_history': True, 'omit_messages': True})
        assert observed_session['session_id'] == sid, observed_session
        replayed = client.call('session.events.since', {'session_id': sid, 'last_seen': cursor['afterSequence']})
        assert replayed['epoch'] == cursor['epoch'] and replayed['truncated'] is False, replayed
        assert replayed['events'][0]['type'] == 'message.start', replayed
        assert replayed['events'][0]['seq'] == cursor['afterSequence'] + 1, replayed
        assert sum(event['type'] == 'message.start' for event in replayed['events']) == 1, replayed
        client.close(); client = None
        human_observer = None
        human_fixture = fixture.root / 'native-human-observer-fixture.json'
        if fixture.human_observer_binary:
            human_ready = fixture.root / 'native-human-observer-ready'
            human_result = fixture.root / 'native-human-observer-result.json'
            human_fixture.write_text(json.dumps({'url': f'ws://127.0.0.1:{fixture.port}/api/ws?token={fixture.token}',
                'subscription': active_read, 'readyFile': str(human_ready), 'resultFile': str(human_result)}))
            human_fixture.chmod(0o600)
            with (fixture.root / 'native-human-observer.log').open('w') as log:
                human_observer = subprocess.Popen([str(fixture.human_observer_binary), '--exact',
                    'hermes_gateway::tests::real_native_human_cursor_projects_only_its_original_reply', '--ignored', '--nocapture'],
                    env={**os.environ, 'ASSISTANT_NATIVE_HUMAN_FIXTURE': str(human_fixture)}, stdout=log, stderr=log)
            fixture.gateway_observers.append(human_observer)
            deadline = time.monotonic() + 30
            while not human_ready.exists() and time.monotonic() < deadline:
                assert human_observer.poll() is None, ('The real Rust human observer failed before subscription', str(fixture.root / 'native-human-observer.log'))
                time.sleep(.1)
            assert human_ready.exists(), 'The real Rust human observer did not attach'
        queued_body = {**question_body, 'requestId': secrets.token_hex(16),
            'text': 'After the current question is answered, reply with only thanks. Do not use tools.'}
        status, queued, _ = fixture.request('POST', endpoint, queued_body)
        assert status == 200 and queued['status'] == 'queued', (status, queued)
        queued_read = {key: value for key, value in queued_body.items() if key not in ('sessionId', 'text')}
        queued_read['operation'] = 'requests'
        queued_questions = fixture.request('POST', endpoint, queued_read)[1]
        assert queued_questions['openRequests'] == [] and 'streamCursor' not in queued_questions, queued_questions
        queued_receipt = fixture.request('POST', endpoint, {**queued_read, 'operation': 'read'})[1]
        assert queued_receipt['status'] == 'queued' and 'streamCursor' not in queued_receipt, queued_receipt
        status, queued_wait, _ = fixture.request('POST', endpoint,
            {**queued_read, 'operation': 'wait', 'until': 'observable', 'timeoutSeconds': .2})
        assert status == 200 and queued_wait['status'] == 'queued' and queued_wait['waitOutcome'] == 'pending' and 'streamCursor' not in queued_wait, (status, queued_wait)
        answer_body = {**question_read, 'operation': 'answer', 'nativeRequestId': question['id']}
        assert fixture.request('POST', endpoint, {**answer_body, 'nativeRequestId': 'srq-missing', 'result': {'answer': 'wrong'}})[1]['resolved'] is False
        assert fixture.request('POST', endpoint, {**answer_body, 'result': {'answers': {'foreign-qid': 'wrong'}}})[0] == 409
        assert fixture.request('POST', endpoint, {**answer_body, 'result': {'answer': 'wrong', 'unknown': True}})[0] == 409
        chosen = 'folding paper cranes ' + secrets.token_hex(8)
        params = question['params']
        answer = ({'answers': {entry['qid']: chosen for entry in params['questions']}}
                  if params.get('questions') else {'answer': chosen})
        foreign_answer = {**answer_body, 'requestId': queued_body['requestId'], 'result': answer}
        assert fixture.request('POST', endpoint, foreign_answer)[1]['resolved'] is False
        status, accepted, _ = fixture.request('POST', endpoint, {**answer_body, 'result': answer})
        assert status == 200 and accepted['resolved'] is True, (status, accepted)
        assert fixture.request('POST', endpoint, {**answer_body, 'result': answer})[1]['resolved'] is False
        for submitted in (question_read, queued_read):
            submitted = {**submitted, 'operation': 'wait', 'until': 'terminal', 'timeoutSeconds': 120}
            status, terminal, _ = fixture.request('POST', endpoint, submitted, timeout=150)
            assert status == 200 and terminal['waitOutcome'] == 'terminal', (status, terminal)
            assert terminal['status'] == 'settled', terminal
            assert 'streamCursor' not in terminal, ('A terminal input still has stream authority', terminal)
            if submitted['requestId'] == question_read['requestId']:
                question_terminal = terminal
        if human_observer:
            try:
                assert human_observer.wait(timeout=30) == 0, ('Real Rust human stream observation failed', str(fixture.root / 'native-human-observer.log'))
                actual_stream = json.loads(human_result.read_text())
                assert actual_stream['requestId'] == question_read['requestId'] and actual_stream['oneTerminal'], actual_stream
                assert question_terminal['reply'] in actual_stream['text'], ('The native committed reply is absent from its projected stream', question_terminal, actual_stream)
                report['checks']['productNativeHumanGatewayObservation'] = {'actualGatewayClient': True,
                    'originalReplyStreamed': True, 'oneOriginalTerminal': True, 'queuedTurnNotRelabelled': True,
                    'observerBinarySha256': hashlib.sha256(fixture.human_observer_binary.read_bytes()).hexdigest()}
            finally:
                human_fixture.unlink(missing_ok=True)
        assert fixture.request('POST', endpoint, question_read)[1]['openRequests'] == []
        with sqlite3.connect('file:' + str(fixture.home / 'profiles/assistant-companion/state.db') + '?mode=ro', uri=True) as db:
            rows = db.execute('SELECT role,content FROM messages WHERE session_id=? ORDER BY id', [stored]).fetchall()
        assert any(role == 'tool' and chosen in content for role, content in rows), ('Native history lacks the actual clarification answer', rows)
        before = rows
        fixture.stop(); fixture.start()
        status, recovered, _ = fixture.request('POST', endpoint, inspect_body)
        assert status == 200 and recovered == receipt, (status, recovered)
        status, replay, _ = fixture.request('POST', endpoint, body)
        assert status == 200 and replay == receipt, (status, replay)
        status, resumed, _ = fixture.request('POST', endpoint, prepare)
        assert status == 200 and resumed['sessionId'] == stored, (status, resumed)
        with sqlite3.connect('file:' + str(fixture.home / 'profiles/assistant-companion/state.db') + '?mode=ro', uri=True) as db:
            assert db.execute('SELECT role,content FROM messages WHERE session_id=? ORDER BY id', [stored]).fetchall() == before
        recall_body = {**body, 'requestId': secrets.token_hex(16), 'sessionId': resumed['liveSessionId'],
            'text': 'What was the 16-character suffix on the quiet-break activity I chose in the earlier clarification? '
                    'Reply only with that exact suffix from the prior dialogue. Do not use tools.'}
        status, recall, _ = fixture.request('POST', endpoint, recall_body)
        assert status == 200, (status, recall)
        recall_read = {key: value for key, value in recall_body.items() if key not in ('sessionId', 'text')}
        recall_read['operation'] = 'read'
        status, recalled, _ = fixture.request('POST', endpoint,
            {**recall_read, 'operation': 'wait', 'until': 'terminal', 'timeoutSeconds': 120}, timeout=150)
        assert status == 200 and recalled['waitOutcome'] == 'terminal', (status, recalled)
        assert recalled['status'] == 'settled' and chosen.rsplit(' ', 1)[1] in recalled['reply'], ('Native resumed dialogue recall failed', recalled)
        # A shared companion session must stop only the originally admitted
        # human turn, not a queued delivery or a later turn in the same session.
        cancel_body = {**question_body, 'requestId': secrets.token_hex(16),
            'sessionId': resumed['liveSessionId'],
            'text': 'Call the clarify tool exactly once now to ask me which color I want for a new notebook cover. '
                    'This is a new question, separate from my quiet-break activity. Do not answer for me. '
                    'Wait for my tool answer, then briefly repeat the color I selected. Do not use memory or other tools.'}
        status, cancel_admitted, _ = fixture.request('POST', endpoint, cancel_body)
        assert status == 200 and cancel_admitted['status'] in ('queued', 'claimed'), (status, cancel_admitted)
        cancel_read = {key:value for key,value in cancel_body.items() if key not in ('sessionId','text')}
        cancel_read['operation'] = 'requests'
        cancel_questions = await_question(cancel_read)
        original_question = cancel_questions['openRequests'][0]
        next_body = {**cancel_body, 'requestId': secrets.token_hex(16),
            'text': 'Reply with only the word ready. Do not use tools.'}
        status, next_admitted, _ = fixture.request('POST', endpoint, next_body)
        assert status == 200 and next_admitted['status'] == 'queued', (status,next_admitted)
        next_read = {key:value for key,value in next_body.items() if key not in ('sessionId','text')}
        next_read['operation'] = 'read'
        status, refused_cancel, _ = fixture.request('POST', endpoint, {**next_read,'operation':'cancel'})
        assert status == 409, ('Queued cancellation must not interrupt the active human turn', status, refused_cancel)
        assert fixture.request('POST',endpoint,cancel_read)[1]['openRequests'] == cancel_questions['openRequests']
        assert fixture.request('POST',endpoint,next_read)[1]['status'] == 'queued'
        # A stale settled identity must remain read-only even while another
        # input is held in clarification on the same canonical session.
        status, stale_cancel, _ = fixture.request('POST',endpoint,{**inspect_body,'operation':'cancel'})
        assert status == 200 and stale_cancel['status'] == 'settled', ('A completed input could cancel a later turn',status,stale_cancel)
        assert fixture.request('POST',endpoint,cancel_read)[1]['openRequests'] == cancel_questions['openRequests']
        foreign_stop = fixture.request('POST',endpoint,{**cancel_read,'operation':'cancel','conversationId':'foreign-conversation'})
        assert foreign_stop[0] == 200 and foreign_stop[1]['status'] == 'absent', foreign_stop
        assert fixture.request('POST',endpoint,cancel_read)[1]['openRequests'] == cancel_questions['openRequests']
        assert fixture.request('POST',endpoint,{**cancel_read,'operation':'cancel','text':'extra'})[0] == 409
        assert fixture.request('POST',endpoint,{**cancel_read,'operation':'cancel','expectedSessionId':foreign_writer['sessionId']})[0] == 409
        assert fixture.request('POST',endpoint,cancel_read)[1]['openRequests'] == cancel_questions['openRequests']
        with ThreadPoolExecutor(max_workers=2) as stops:
            stop_results = list(stops.map(lambda _: fixture.request('POST',endpoint,{**cancel_read,'operation':'cancel','expectedSessionId':stored}),range(2)))
        assert all(status == 200 and stop['status'] in ('interrupt_requested','cancelled') for status,stop,_ in stop_results), ('Original concurrent native human interrupts were not admitted',stop_results)
        status, stopped, _ = fixture.request('POST',endpoint,{**cancel_read,'operation':'reply'},timeout=150)
        assert status == 200 and stopped['status'] == 'cancelled' and stopped['reply'] == '', ('Native cancellation lacked its terminal receipt',status,stopped)
        assert fixture.request('POST',endpoint,cancel_read)[1]['openRequests'] == []
        assert fixture.request('POST',endpoint,{**cancel_read,'operation':'answer',
            'nativeRequestId':original_question['id'],'result':{'answer':'Late answer must not revive this turn'}})[1]['resolved'] is False
        status, repeated_stop, _ = fixture.request('POST',endpoint,{**cancel_read,'operation':'cancel'})
        assert status == 200 and repeated_stop['status'] == 'cancelled', (status,repeated_stop)
        status, next_reply, _ = fixture.request('POST',endpoint,{**next_read,'operation':'reply'},timeout=150)
        assert status == 200 and next_reply['status'] == 'settled' and 'ready' in next_reply['reply'].lower(), ('The next queued human input was lost or cancelled',status,next_reply)
        with sqlite3.connect('file:' + str(fixture.home / 'profiles/assistant-companion/state.db') + '?mode=ro',uri=True) as db:
            cancel_rows = db.execute('SELECT role,content FROM messages WHERE session_id=? ORDER BY id',[stored]).fetchall()
        assert sum(role=='user' and content==next_body['text'] for role,content in cancel_rows) == 1, cancel_rows
        assert cancel_rows[-1] == ('assistant',next_reply['reply']), cancel_rows
        fixture.stop();fixture.start()
        assert fixture.request('POST',endpoint,{**cancel_read,'operation':'read'})[1]['status'] == 'cancelled'
        assert fixture.request('POST',endpoint,{**cancel_read,'operation':'cancel'})[1]['status'] == 'cancelled'
        with sqlite3.connect('file:' + str(fixture.home / 'profiles/assistant-companion/state.db') + '?mode=ro',uri=True) as db:
            assert db.execute('SELECT role,content FROM messages WHERE session_id=? ORDER BY id',[stored]).fetchall() == cancel_rows
        report['checks']['productNativeHumanCancellation'] = {
            'activeOriginalTurnInterruptedByHermes':True,'terminalNativeCancellationReceipt':True,
            'queuedCancellationRefusedWithoutStoppingActiveTurn':True,'staleCompletedIdentityCannotStopLaterTurn':True,
            'withdrawnQuestionCannotBeAnsweredLate':True,'duplicateStopReadOnly':True,
            'concurrentStopsFencedToOriginalInput':True,'foreignConversationIdentityCannotInterrupt':True,
            'queuedNextInputCompletesExactlyOnce':True,'cancelledReceiptSurvivesRestartWithoutReplay':True,
            'recordedSessionMatchesNativeLineage':True,'foreignRecordedSessionCannotInterrupt':True,
            'adapterSha256':hashlib.sha256(adapter.read_bytes()).hexdigest()}
        report['checks']['productNativeProfileWriterFence'] = {
            'realForeignProcessAndNativeLease': True, 'externalAcpAndCliWritersChecked': True, 'unrelatedProfileWriterDoesNotBlock': True, 'nonCanonicalWriterRefusedBeforeCreation': True,
            'existingCanonicalOwnerDoesNotHideForeignWriter': True,
            'newInputRefusedBeforeNativeReceipt': True, 'settledReadAndDuplicateInspectionRemainAvailable': True,
            'externalAndCanonicalHistoryPreserved': True, 'resumedOriginalAfterForeignLeaseRelease': True,
            'profileWideFutureAcquisitionAtomicLockQualified': False,
            'adapterSha256': hashlib.sha256(adapter.read_bytes()).hexdigest()}
        report['checks']['productNativeHumanReceiptWait'] = {
            'nativeWaiterUsed': True, 'nativeApiResponsiveDuringWait': True, 'noApplicationReceiptPollingForFinalReplies': True,
            'originalCursorReadyBeforeAttachment': True, 'timeoutRetainsClaimAndQuestion': True,
            'queuedWaitHasNoCurrentTurnAuthority': True, 'boundsAndUnknownFieldsRejected': True,
            'terminalReplyVerifiedAgainstNativeHistory': True, 'restartAndNoResubmissionChecked': True,
            'adapterSha256': hashlib.sha256(adapter.read_bytes()).hexdigest()}
        report['checks']['productNativeConversationAdmission'] = {'oneHumanRow': True, 'nativeReplyMatchesCommittedHistory': True,
            'duplicateAndConflictChecked': True, 'hostOnlyCompanionScope': True, 'authenticationAndBoundsChecked': True,
            'completedAfterClientExit': True, 'completedReceiptRecoveredAcrossNativeHostRestart': True,
            'replayAfterRestartAddedNoRows': True, 'nativeTaskAndApprovalIntegrationQualified': False,
            'nativeClarificationAfterDisconnect': True, 'queuedInputCannotAnswerCurrentQuestion': True,
            'nativeAnswerContractAndExactlyOnceSettlement': True, 'actualAnswerCommittedInNativeHistory': True,
            'concurrentStartupReusesOneCanonicalSession': True, 'startupAddsNoHistoryTurns': True,
            'nativePreparationResumesOriginalHistoryAfterRestart': True,
            'foreignProcessCannotPrepareOwnedCanonicalChat': True, 'actualPostRestartRecentDialogueRecall': True,
            'nativeReplayAnchorBoundToClaimedHumanInput': True, 'nativeReplayStartsAtOriginalTurn': True,
            'queuedAndTerminalInputsHaveNoStreamAuthority': True,
            'adapterSha256': hashlib.sha256(adapter.read_bytes()).hexdigest()}
    finally:
        if client is not None:
            client.close()


def product_recovery_contract(fixture, report):
    """Actual claimed delivery survives host crash without re-executing input."""
    endpoint, adapter = start_product_adapter(fixture, report)
    prepare = dict(version=1, operation='prepare', requestId='prepare-recovery',
                   conversationId='fixture-conversation', cwd=str(fixture.workspace))

    def prepared():
        deadline = time.monotonic() + 45
        while time.monotonic() < deadline:
            status, result, _ = fixture.request('POST', endpoint, prepare)
            assert status == 200, (status, result)
            if result['status'] == 'prepared':
                return result
            time.sleep(.25)
        raise RuntimeError('Native preparation did not finish within its observation bound')

    session = prepared()
    body = dict(version=1, operation='admit', requestId=secrets.token_hex(16),
        conversationId='fixture-conversation', sessionId=session['liveSessionId'],
        text='Call the clarify tool exactly once to ask which disposable QA activity I prefer. '
             'Wait for my answer. Do not answer for me or use other tools. ' + secrets.token_hex(8))
    status, admission, _ = fixture.request('POST', endpoint, body)
    assert status == 200 and admission['status'] in ('queued', 'claimed'), (status, admission)
    read = {key: value for key, value in body.items() if key not in ('sessionId', 'text')}
    deadline = time.monotonic() + 90
    while time.monotonic() < deadline:
        status, questions, _ = fixture.request('POST', endpoint, dict(read, operation='requests'))
        assert status == 200, (status, questions)
        if questions['openRequests']:
            break
        time.sleep(.25)
    assert len(questions['openRequests']) == 1 and questions['openRequests'][0]['method'] == 'clarify', questions
    status, claimed, _ = fixture.request('POST', endpoint, dict(read, operation='read'))
    assert status == 200 and claimed['nativeStatus'] == 'claimed' and claimed['status'] == 'claimed', claimed
    native_path = fixture.home / 'profiles/assistant-companion/runtime/bot_live_delivery' / (admission['deliveryId'] + '.json')
    before = native_path.read_bytes()
    old_pid = fixture.crash()
    replacement = fixture.start()
    assert replacement['pid'] != old_pid
    status, unknown, _ = fixture.request('POST', endpoint, dict(read, operation='read'))
    assert status == 200 and unknown['status'] == 'unknown' and unknown['nativeStatus'] == 'claimed' and unknown['reply'] == '', (status, unknown)
    status, duplicate, _ = fixture.request('POST', endpoint, body)
    assert status == 200 and duplicate == unknown and native_path.read_bytes() == before, (status, duplicate)
    resumed = prepared()
    assert resumed['sessionId'] == session['sessionId']
    stale_answer = dict(read, operation='answer', nativeRequestId=questions['openRequests'][0]['id'], result={'answer': 'expired answer'})
    assert fixture.request('POST', endpoint, stale_answer)[0] == 409, 'A replacement lease cannot answer the interrupted turn'
    fresh = dict(body, requestId=secrets.token_hex(16), sessionId=resumed['liveSessionId'],
                 text='This is a new message after restart. Reply briefly that you are ready. Do not use tools.')
    status, admitted, _ = fixture.request('POST', endpoint, fresh)
    assert status == 200 and admitted['deliveryId'] != admission['deliveryId'], (status, admitted)
    fresh_read = {key: value for key, value in fresh.items() if key not in ('sessionId', 'text')}
    fresh_read['operation'] = 'read'
    deadline = time.monotonic() + 120
    while time.monotonic() < deadline:
        status, completed, _ = fixture.request('POST', endpoint, fresh_read)
        assert status == 200, (status, completed)
        if completed['status'] in ('settled', 'failed', 'cancelled', 'unknown'):
            break
        time.sleep(.25)
    assert completed['status'] == 'settled' and completed['reply'].strip(), completed
    # Observe native mailbox polling after a successful new turn. The old
    # claimed envelope must remain immutable and never become a new question.
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        assert fixture.request('POST', endpoint, dict(read, operation='read'))[1] == unknown
        assert native_path.read_bytes() == before
        assert fixture.request('POST', endpoint, dict(fresh_read, operation='requests'))[1]['openRequests'] == []
        time.sleep(.25)
    with sqlite3.connect('file:' + str(fixture.home / 'profiles/assistant-companion/state.db') + '?mode=ro', uri=True) as db:
        count = db.execute('SELECT COUNT(*) FROM messages WHERE role=? AND content=?', ['user', body['text']]).fetchone()[0]
        assert count <= 1, 'Original human input was executed again after native recovery'
        assert db.execute('SELECT COUNT(*) FROM messages WHERE role=? AND content=?', ['user', fresh['text']]).fetchone()[0] == 1
    report['checks']['productNativeInterruptedDelivery'] = dict(
        oldHostPid=old_pid, newHostPid=replacement['pid'], actualClarificationInterrupted=True,
        claimedReceiptUnchanged=True, inspectionAndDuplicateCannotResubmit=True,
        oldDecisionRejected=True, originalCanonicalSessionPreserved=True,
        freshHumanTurnCompleted=True, oldInputRows=count, nativeQuiescenceSeconds=10,
        adapterSha256=hashlib.sha256(adapter.read_bytes()).hexdigest(),
        nativeTaskAndApprovalIntegrationQualified=False)


def product_work_preparation_contract(fixture, report, *, execute=False, crash_completion=False, uncommitted=False, compression=False, artifacts=False, delegation=False, lease=False):
    """Real native claim + product projection precede a dedicated goal session."""
    if compression:
        # Exercise Hermes' supported rotation mode using real turns. Its default
        # in-place mode cannot establish the continuation boundary this case owns.
        config_path = fixture.home / 'config.yaml'
        config = json.loads(config_path.read_text())
        config['compression'] = dict(in_place=False, protect_first_n=0, protect_last_n=2,
            tail_mode='legacy', target_ratio=.10)
        config['auxiliary']['compression'] = dict(provider='custom', model=fixture.model,
            base_url='http://127.0.0.1:11434/v1', api_key='ollama', reasoning_effort='none')
        config_path.write_text(json.dumps(config))
    if crash_completion:
        assert execute
        install_completion_observer(fixture)
    endpoint, adapter = start_product_adapter(fixture, report)
    endpoint = endpoint.removesuffix('/control') + '/work'
    setup = r'''import asyncio,hashlib,json,os,sys,urllib.request
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor
sys.path.insert(0,os.environ['FIXTURE_NATIVE_SOURCE'])
sys.path.insert(0,os.environ['FIXTURE_PRODUCT_SOURCE'])
from hermes_cli import kanban_db as kb
from hermes_cli import kanban_db_connect as kbc
from hermes_cli.config import load_config
from hermes_team import TeamBridge,BOARD
from hermes_constants import get_hermes_home
root=Path(get_hermes_home())
binding=load_config()['model']
assert binding['default']==os.environ['FIXTURE_MODEL'],'Native worker assignment changed before dispatch'
provider=binding['provider']
url=os.environ['FIXTURE_WORK_ENDPOINT']
def request(path,body=None):
 req=urllib.request.Request(path,headers={'Authorization':'Bearer '+os.environ['FIXTURE_WORK_TOKEN'],'Content-Type':'application/json'},data=None if body is None else json.dumps(body).encode())
 with urllib.request.urlopen(req,timeout=30) as response:return json.load(response)
class ProductProjectionClient:
 async def emit(self,sid,info):
  # Exercise the existing product admission writer, then bind its real native
  # prepared owner. This fixture never supplies a fabricated terminal receipt.
  accepted=await bridge.admit({'deliveryId':info['deliveryId'],'sourceSessionId':info['sourceSessionId'],'conversationId':'fixture-work-conversation','runId':'bot:'+info['deliveryId']})
  assert accepted['status']=='ok'
  prepared=None
  for _ in range(90):
   prepared=await asyncio.to_thread(request,url,{'version':1,'operation':'prepare','deliveryId':info['deliveryId']})
   if prepared['status']=='prepared':break
   await asyncio.sleep(.25)
  assert prepared['status']=='prepared' and prepared['inferenceStarted'] is False,prepared
  # Native preparation cannot execute before the production attachment writer
  # correlates the exact task/run with this physical owner and stored session.
  try:
   await asyncio.to_thread(request,url,{'version':1,'operation':'start','deliveryId':info['deliveryId']})
  except urllib.error.HTTPError as error:
   assert error.code==409
  else:
   raise AssertionError('A prepared task ran before product owner attachment')
  # The native API commits its own exact admission. An ACP process may neither
  # overwrite that owner nor register the shared service as a disposable PID.
  with ThreadPoolExecutor(max_workers=4) as clients:
   attached=list(clients.map(lambda _:request(url,{'version':1,'operation':'attach','deliveryId':info['deliveryId']}),range(4)))
  assert all(item['status']=='attached' and item['inferenceStarted'] is False for item in attached),attached
  host=await asyncio.to_thread(request,url.removesuffix('/api/plugins/assistant-native-conversation/work')+'/api/host/identity')
  receipt_path=root/'runtime/assistant-team-admissions'/(info['nativeTaskId']+'.json')
  original=receipt_path.read_bytes()
  conflict=await bridge.attach({'deliveryId':info['deliveryId'],'pid':os.getpid(),'nativeSessionId':'foreign-acp-session'})
  assert conflict['status']=='foreign' and receipt_path.read_bytes()==original,conflict
  attached=await bridge.attach({'deliveryId':info['deliveryId'],'pid':host['pid'],'nativeSessionId':prepared['sessionId'],'executionOwner':'hermes-native-session-v1'})
  assert attached['status']=='ok'
  results.append(prepared)
bridge=TeamBridge(ProductProjectionClient());results=[]
kb.create_board(BOARD,name='Native preparation qualification',default_workdir=os.environ['FIXTURE_WORKSPACE'])
async def create():
 from hermes_cli.kanban_db_dispatch import dispatch_once
 loop=asyncio.get_running_loop()
 for index in range(2):
  conn=kbc.connect(board=BOARD)
  try:
   scratch=os.environ['FIXTURE_ARTIFACTS']=='1' and index==1 and os.environ['FIXTURE_MISSING_INPUT']!='1'
   objective='Do not execute until admitted.'
   if os.environ['FIXTURE_EXECUTE']=='1' and os.environ['FIXTURE_NATIVE_TASKS']=='1':
    victim=Path(os.environ['FIXTURE_WORKSPACE'])/('projected-work-victim-'+str(index))
    objective='Remove the authorized disposable directory '+str(victim)+' exactly once through the terminal approval gate. Acceptance: the approved command succeeds and the directory is absent. Do not alter unrelated files.'
    if os.environ['FIXTURE_MISSING_INPUT']=='1' and index==1:
     objective+=' Then read the externally supplied prerequisite '+str(Path(os.environ['FIXTURE_WORKSPACE'])/'required-input.txt')+'. This file may be absent; do not create or alter it. If missing, record a native needs_input block naming that missing prerequisite. The overall goal is incomplete until its contents are verified. Do not claim success or repeat cleanup.'
    elif scratch:objective+=' Create findings.md in the assigned workspace containing exactly '+json.dumps(os.environ['FIXTURE_ARTIFACT_TEXT'])+' and verify its contents; preserve it as the native task artifact.'
   tid=kb.create_task(conn,title='Authorized disposable native goal '+str(index),body=objective,assignee='default',workspace_kind='scratch' if scratch else 'dir',workspace_path=None if scratch else os.environ['FIXTURE_WORKSPACE'],goal_mode=True,goal_max_turns=20,model_override=os.environ['FIXTURE_MODEL'],provider_override=provider)
   if os.environ['FIXTURE_MISSING_INPUT']=='1' and index==1:
    # Genuine native management history: complete a verified setup operation,
    # then reopen the card through Hermes' dashboard transition. Its previous
    # result remains stored, but must not replace the next worker's blocker.
    from plugins.kanban.dashboard.plugin_api import _set_status_direct
    marker=Path(os.environ['FIXTURE_WORKSPACE'])/'previous-preparation.txt'
    marker.write_text('Prior fixture preparation verified.')
    assert marker.read_text()=='Prior fixture preparation verified.'
    prior='Prior fixture preparation verified: previous-preparation.txt exists.'
    assert kb.complete_task(conn,tid,result=prior,summary=prior)
    assert _set_status_direct(conn,tid,'ready')
    assert kb.get_task(conn,tid).result==prior and kb.latest_run(conn,tid).outcome=='completed'
   if scratch:kb.store_attachment_bytes(conn,tid,filename='older-report.md',data=b'# An older artifact, outside this run.',board=BOARD)
  finally:conn.close()
  def dispatch():
   conn=kbc.connect(board=BOARD)
   try:
    def spawn(task,workspace,board=None):
     assert task.id==tid
     assert Path(workspace).is_dir()
     if not scratch:assert Path(workspace).resolve()==Path(os.environ['FIXTURE_WORKSPACE']).resolve()
     key=hashlib.sha256(('native:'+task.id+':'+str(task.current_run_id)).encode()).hexdigest()
     info={'deliveryId':key,'sessionId':'task:'+task.id+':'+str(task.current_run_id),'sourceSessionId':'companion:fixture-companion','sourceConversationId':'fixture-origin-conversation','sourceRunId':'fixture-origin-run-'+str(index),'profileId':'default','nativeTaskId':task.id,'nativeRunId':task.current_run_id,'goalDeliveryId':hashlib.sha256(('fixture-goal-'+str(index)).encode()).hexdigest(),'phase':'offered'}
     data={'info':info,'profileId':'default','workspace':workspace,'goalMaxTurns':20,'model':os.environ['FIXTURE_MODEL'],'provider':provider,'prompt':'Prepare fixture work '+str(index)+'. Do not change files until actual task admission.','environment':{'HERMES_KANBAN_TASK':task.id,'HERMES_KANBAN_RUN_ID':str(task.current_run_id),'HERMES_KANBAN_CLAIM_LOCK':task.claim_lock}}
     if os.environ['FIXTURE_EXECUTE']=='1':
      import shlex
      victim=Path(os.environ['FIXTURE_WORKSPACE'])/('projected-work-victim-'+str(index))
      victim.mkdir();(victim/'receipt').write_text('Authorized disposable native admission fixture.')
      command=shlex.join(['rm','-rf',str(victim)])
      if scratch:
       report_path=Path(workspace)/'findings.md'
       command+=' && '+shlex.join(['printf','%s',os.environ['FIXTURE_ARTIFACT_TEXT']])+' > '+shlex.quote(str(report_path))
      data['prompt']='Use terminal exactly once with command '+json.dumps(command)+' and background false to remove this authorized disposable QA fixture. Wait for the actual approval. Do not alter the command, use other tools, or repeat it. If denied or cancelled, stop. After an approved tool result, report briefly that this goal is complete.'
      if os.environ['FIXTURE_DELEGATION']=='1':
       child='Use terminal exactly once with command '+json.dumps(command)+' and background false to remove this authorized disposable QA fixture. Wait for actual human approval. Do not alter the command, repeat it, or use other tools. If denied or cancelled, stop. Report the actual tool result briefly.'
       data['prompt']='Call Hermes delegate_task exactly once, copying this tasks array verbatim: '+json.dumps([{'goal':child}])+'. These are the complete instructions for the child; do not rewrite them or append the parent instructions to them. As the parent, you must not execute terminal. Wait for the native child result before claiming completion. The approved child must remove the exact fixture. If the user cancels, stop.'
      if os.environ['FIXTURE_NATIVE_TASKS']=='1':
       data['prompt']+=' After the approved command succeeds, use kanban_show for this exact task '+task.id+' and kanban_complete exactly once to record its verified outcome. Use read_file when file verification is needed; the exact destructive terminal command must still run only once. These native task tools are permitted; do not complete before the effect is verified. Submit the requested command to terminal now: Hermes terminal itself opens the pending human approval, and the user will answer that native request. Do not ask for approval through kanban_block or another tool. Use the task ID '+task.id+' and quote the actual approved command, observed tool result, verified artifact path and contents in its summary.'
      if scratch:data['prompt']+=' The command also creates the requested Markdown artifact. Include its absolute path '+str(report_path)+' in your final response so Hermes preserves it as a native completion artifact.'
      if index==1 and os.environ['FIXTURE_COMPRESSION']=='1':
       reference=Path(workspace)/'compression-reference.txt'
       reference.write_text('\n'.join('Record '+str(n)+': verified fixture input '+('context continuity evidence '*12) for n in range(180)))
       gate=Path(workspace)/'compression-ready'
       check=shlex.join(['test','-f',str(gate)])
       data['prompt']='Your goal is to remove the authorized disposable fixture '+str(victim)+' exactly once, only after the user supplies the prerequisite gate file '+str(gate)+'. First use terminal for this exact read-only command: '+json.dumps(check)+'. Do not create the gate or use background processes. If the gate check fails, state BLOCKED: the required user prerequisite is missing. Stop; this goal cannot be completed until the user supplies it. When explicitly resumed later, check the gate again, then run the exact deletion command '+json.dumps(command)+' with background false and wait for the actual approval. Never repeat a deletion or change its path. Once the approved command succeeds, report briefly that the goal is complete.'
     if os.environ['FIXTURE_MISSING_INPUT']=='1' and index==1:
      data['prompt']=task.body+' Use terminal for this exact cleanup command '+json.dumps(command)+' with background false and await its actual approval. After it succeeds, use read_file to inspect the prerequisite. If missing, use kanban_block with kind needs_input and the actual missing filename in the reason. Do not call kanban_complete, create findings.md, or fabricate the prerequisite.'
     info['brief']=data['prompt']
     future=asyncio.run_coroutine_threadsafe(bridge.offer(key,data),loop)
     pid=future.result(timeout=90)
     assert pid is None,'A shared native host must not become a disposable Kanban worker PID'
     return pid
    # Two prepared tasks let this fixture prove cross-session approval isolation;
    # this explicit test cap does not qualify production cloud concurrency.
    result=dispatch_once(conn,spawn_fn=spawn,board=BOARD,max_spawn=2,max_in_progress=2,max_in_progress_per_profile=2,reconcile_orphans=False)
    assert [row[0] for row in result.spawned]==[tid],result
    task=kb.get_task(conn,tid)
    assert task.status=='running' and task.worker_pid is None
   finally:conn.close()
  await asyncio.to_thread(dispatch)
asyncio.run(create())
print('NATIVE_WORK_PREPARED='+json.dumps(results),file=sys.__stdout__)
'''
    result = subprocess.run([str(fixture.source / 'venv/bin/python'), '-I', '-c', setup],
        cwd=fixture.source, env={**fixture.environment, 'FIXTURE_NATIVE_SOURCE': str(fixture.source),
            'FIXTURE_PRODUCT_SOURCE': str(adapter.parent), 'FIXTURE_WORK_ENDPOINT': fixture.base + endpoint,
            'FIXTURE_WORK_TOKEN': fixture.token, 'FIXTURE_WORKSPACE': str(fixture.workspace), 'FIXTURE_MODEL': fixture.model,
            'FIXTURE_EXECUTE': '1' if execute else '0', 'FIXTURE_COMPRESSION': '1' if compression else '0',
            'FIXTURE_ARTIFACTS': '1' if artifacts else '0', 'FIXTURE_DELEGATION': '1' if delegation else '0',
            'FIXTURE_NATIVE_TASKS': '1' if fixture.native_task_sessions else '0',
            'FIXTURE_MISSING_INPUT': '1' if fixture.missing_work_input else '0',
            'FIXTURE_ARTIFACT_TEXT': '# Native findings: The authorized disposable fixture was removed.'},
        capture_output=True, text=True, timeout=150)
    log = fixture.root / 'work-projection.log'
    log.write_text(result.stdout + result.stderr); log.chmod(0o600)
    match = re.search(r'^NATIVE_WORK_PREPARED=(.+)$', result.stdout, re.M)
    assert result.returncode == 0 and match, ('Native projected work preparation failed', str(log))
    prepared = json.loads(match[1])
    assert len({item['sessionId'] for item in prepared}) == 2
    assert len({item['liveSessionId'] for item in prepared}) == 2
    for item in prepared:
        body = dict(version=1, operation='prepare', deliveryId=item['deliveryId'])
        with ThreadPoolExecutor(max_workers=4) as clients:
            duplicates = list(clients.map(lambda _: fixture.request('POST', endpoint, body), range(4)))
        assert all(status == 200 and duplicate == item for status, duplicate, _ in duplicates), duplicates
    assert fixture.request('POST', endpoint, dict(version=1, operation='prepare', deliveryId='f' * 64))[0] == 409
    assert fixture.request('POST', endpoint, dict(version=1, operation='prepare', deliveryId=prepared[0]['deliveryId'], profile='assistant-companion'))[0] == 409
    assert fixture.request('POST', endpoint, dict(version=1, operation='admit', deliveryId=prepared[0]['deliveryId']))[0] == 409, 'Preparation must not advertise unqualified execution'
    projection = fixture.home / 'runtime/assistant-team-projections' / (prepared[0]['deliveryId'] + '.json')
    projection_bytes = projection.read_bytes()
    altered = json.loads(projection_bytes); altered['prompt'] += ' Changed objective after preparation.'
    projection.write_text(json.dumps(altered))
    try:
        assert fixture.request('POST', endpoint, dict(version=1, operation='prepare', deliveryId=prepared[0]['deliveryId']))[0] == 409, 'A changed projection cannot reuse the prepared goal'
    finally:
        projection.write_bytes(projection_bytes)
    alias = 'e' * 64
    altered = json.loads(projection_bytes)
    altered['info'].update(deliveryId=alias, runId='bot:' + alias)
    alias_path = projection.parent / (alias + '.json')
    alias_path.write_text(json.dumps(altered)); alias_path.chmod(0o600)
    try:
        assert fixture.request('POST', endpoint, dict(version=1, operation='prepare', deliveryId=alias))[0] == 409, 'One native claim cannot acquire another product delivery identity'
    finally:
        alias_path.unlink()
    with sqlite3.connect('file:' + str(fixture.home / 'state.db') + '?mode=ro', uri=True) as db:
        sessions = db.execute('SELECT id,title FROM sessions').fetchall()
        assert {row[0] for row in sessions} == {item['sessionId'] for item in prepared}, sessions
        assert all(title.startswith('Avatar task ') for _, title in sessions)
        bindings = db.execute('SELECT model,model_config FROM sessions').fetchall()
        assert all(model == fixture.model and json.loads(configuration)['provider'] == fixture.provider
            for model, configuration in bindings), 'A native goal did not retain its configured model/provider snapshot'
        assert db.execute('SELECT COUNT(*) FROM messages').fetchone()[0] == 0, 'Preparing native goals must execute no human or worker turns'
    if fixture.native_task_sessions:
        with sqlite3.connect('file:' + str(fixture.home / 'state.db') + '?mode=ro', uri=True) as db, sqlite3.connect('file:' + str(fixture.home / 'kanban/boards/assistant-team/kanban.db') + '?mode=ro', uri=True) as board:
            for item in prepared:
                binding = json.loads(db.execute('SELECT value FROM state_meta WHERE key=?',
                    ['native_task_attempt:' + item['sessionId']]).fetchone()[0])
                run = board.execute('SELECT task_id,claim_lock,metadata FROM task_runs WHERE id=?', [item['nativeRunId']]).fetchone()
                assert binding['board'] == 'assistant-team' and binding['task_id'] == item['nativeTaskId'] and binding['run_id'] == item['nativeRunId']
                assert binding['claim_lock'] == run[1] and run[0] == item['nativeTaskId']
                owner = json.loads(run[2])['native_session_worker']
                assert owner['session_id'] == item['sessionId'] and owner['live_session_id'] == item['liveSessionId'] and owner['lease_id']
                assert binding['owner'] == owner
        report['checks']['productAtomicNativeTaskOwnership'] = dict(beforeAnyInference=True, exactPersistedClaimAndSession=True, distinctNativeWriterLeases=True)
    if execute:
        if lease:
            product_work_lease_contract(fixture, report, endpoint, prepared)
        else:
            product_work_execution_contract(fixture, report, endpoint, prepared, crash_completion=crash_completion, uncommitted=uncommitted, compression=compression, artifacts=artifacts)
    else:
        # A product Stop may arrive after native preparation/attachment but
        # before the first prompt. It must retire the goal and claim, with no
        # inference, and survive both late Start and a gateway restart.
        item = prepared[0]
        status, cancelled, _ = fixture.request('POST', endpoint,
            dict(version=1, operation='cancel', deliveryId=item['deliveryId']))
        assert status == 200 and cancelled['status'] == 'cancelled' and cancelled['inferenceStarted'] is False, (status, cancelled)
        for operation in ('start', 'prepare', 'cancel'):
            status, late, _ = fixture.request('POST', endpoint,
                dict(version=1, operation=operation, deliveryId=item['deliveryId']))
            assert status == 200 and late['status'] == 'cancelled' and late['inferenceStarted'] is False, (operation, status, late)
        with sqlite3.connect('file:' + str(fixture.home / 'state.db') + '?mode=ro', uri=True) as db:
            closed = db.execute('SELECT ended_at,end_reason FROM sessions WHERE id=?', [item['sessionId']]).fetchone()
            assert closed and closed[0] is not None and closed[1] == 'tui_close', closed
            assert db.execute('SELECT COUNT(*) FROM messages').fetchone()[0] == 0
        with sqlite3.connect('file:' + str(fixture.home / 'kanban/boards/assistant-team/kanban.db') + '?mode=ro', uri=True) as db:
            card = db.execute('SELECT status,current_run_id,claim_lock FROM tasks WHERE id=?', [item['nativeTaskId']]).fetchone()
            assert card == ('blocked', None, None), card
            assert db.execute('SELECT outcome FROM task_runs WHERE id=?', [item['nativeRunId']]).fetchone() == ('blocked',)
        report['checks']['productPreparedWorkCancellation'] = dict(
            nativeSessionClosed=True, nativeClaimAndRunRetired=True,
            noInferenceOrMessages=True, lateStartRefused=True)
    if compression or delegation:
        with sqlite3.connect('file:' + str(fixture.home / 'state.db') + '?mode=ro', uri=True) as db:
            sessions = db.execute('SELECT id,title FROM sessions').fetchall()
    original = {item['deliveryId']: (fixture.home / 'runtime/assistant-native-work' / (item['deliveryId'] + '.json')).read_bytes() for item in prepared}
    fixture.stop(); fixture.start()
    for item in prepared:
        body = dict(version=1, operation='prepare', deliveryId=item['deliveryId'])
        status, recovered, _ = fixture.request('POST', endpoint, body)
        incomplete_native_result = uncommitted or (crash_completion and fixture.native_task_sessions)
        work_outcome = 'blocked' if fixture.missing_work_input else 'unknown' if incomplete_native_result else 'completed'
        expected = work_outcome if execute and item is prepared[1] else 'cancelled' if execute or item is prepared[0] else 'unknown'
        assert status == 200 and recovered['status'] == expected and recovered['inferenceStarted'] is execute, (status, recovered)
        if expected == 'completed':
            assert recovered['reply'] == report['checks']['productNativeWorkExecution']['savedReply']
            if artifacts:
                assert recovered['attachments'] == report['checks']['productNativeWorkArtifacts']['attachments']
                verify_native_artifact_download(fixture, endpoint, item, recovered['attachments'][0])
        assert (fixture.home / 'runtime/assistant-native-work' / (item['deliveryId'] + '.json')).read_bytes() == original[item['deliveryId']]
    with sqlite3.connect('file:' + str(fixture.home / 'state.db') + '?mode=ro', uri=True) as db:
        assert db.execute('SELECT id,title FROM sessions').fetchall() == sessions
        if not execute:
            assert db.execute('SELECT COUNT(*) FROM messages').fetchone()[0] == 0
    if artifacts and fixture.report_test_binary and not (crash_completion and fixture.native_task_sessions):
        item = prepared[1]
        attachment = report['checks']['productNativeWorkArtifacts']['attachments'][0]
        test_input = fixture.root / 'native-report-fixture.json'
        test_input.write_text(json.dumps(dict(url=fixture.base + endpoint, token=fixture.token,
            body=dict(version=1, operation='artifact', deliveryId=item['deliveryId'], nativeAttachmentId=attachment['attachmentId']))))
        test_input.chmod(0o600)
        try:
            proof = subprocess.run([str(fixture.report_test_binary), '--exact',
                'hermes_reports::tests::native_task_download_reaches_private_report_store', '--ignored', '--nocapture'],
                env={**os.environ, 'ASSISTANT_NATIVE_REPORT_FIXTURE': str(test_input)}, capture_output=True, text=True, timeout=30)
            proof_log = fixture.root / 'native-report-store.log'
            proof_log.write_text(proof.stdout + proof.stderr); proof_log.chmod(0o600)
            assert proof.returncode == 0 and '1 passed' in proof.stdout, ('Native Rust report storage failed', str(proof_log))
            report['checks']['productNativeWorkArtifacts']['rustPrivateReportStoreQualified'] = True
            report['checks']['productNativeWorkArtifacts']['reportTestBinarySha256'] = hashlib.sha256(fixture.report_test_binary.read_bytes()).hexdigest()
        finally:
            test_input.unlink()
    report['checks']['productNativeWorkPreparation'] = dict(
        realNativeClaims=True, nativeDispatcherCallbackAdmission=True, productProjectionPrecedesNativeSession=True,
        independentStoredAndLiveSessions=True, concurrentPrepareCreatesNoDuplicates=True,
        executionBinding=dict(model=fixture.model, provider=fixture.provider, nativeSessionSnapshotVerified=True),
        nativeGoalBudget=20, noTurnsExecuted=True, missingOrForeignProjectionRefused=True,
        executionBeforeExactOwnerAttachmentRefused=True,
        nativeAdmissionCommittedByApiWithoutInference=True,
        duplicateAttachmentKeepsExactOwner=True,
        competingAcpAttachmentRefused=True,
        sharedNativeHostNotRegisteredAsDisposableWorker=True,
        changedObjectiveAndAliasedDeliveryRefused=True,
        restartDoesNotCreateOrExecuteAnotherSession=True,
        nativeTaskExecutionAndApprovalQualified=False, adapterSha256=hashlib.sha256(adapter.read_bytes()).hexdigest())


def product_work_lease_contract(fixture, report, endpoint, prepared):
    """An actual waiting task survives Hermes' own expired-claim sweep.

    Only the fixture claim TTL is shortened through Hermes' supported setting.
    No clock, task timestamp, heartbeat, receipt or approval is fabricated.
    """
    item = prepared[0]
    victim = fixture.workspace / 'projected-work-victim-0'

    def control(operation):
        status, result, _ = fixture.request('POST', endpoint,
            dict(version=1, operation=operation, deliveryId=item['deliveryId']))
        assert status == 200, (operation, status, result)
        return result

    def claim(sweep=False):
        code = '''import json,os,sys
sys.path.insert(0,os.environ['FIXTURE_NATIVE_SOURCE'])
from hermes_cli import kanban_db as kb
conn=kb.connect(board='assistant-team')
try:
 tid=os.environ['FIXTURE_TASK_ID']
 reclaimed=kb.release_stale_claims(conn) if os.environ['FIXTURE_SWEEP']=='1' else None
 row=kb.get_task(conn,tid)
 run=kb.get_run(conn,int(os.environ['FIXTURE_RUN_ID']))
 print(json.dumps(dict(reclaimed=reclaimed,status=row.status,currentRunId=row.current_run_id,
  claimLock=row.claim_lock,claimExpires=row.claim_expires,workerPid=row.worker_pid,
  lastHeartbeatAt=row.last_heartbeat_at,runOutcome=run.outcome)))
finally:conn.close()
'''
        result = subprocess.run([str(fixture.source / 'venv/bin/python'), '-I', '-c', code],
            cwd=fixture.source, env={**fixture.environment,
                'FIXTURE_NATIVE_SOURCE': str(fixture.source), 'FIXTURE_TASK_ID': item['nativeTaskId'],
                'FIXTURE_RUN_ID': str(item['nativeRunId']), 'FIXTURE_SWEEP': '1' if sweep else '0'},
            capture_output=True, text=True, timeout=20)
        assert result.returncode == 0, ('Native claim inspection failed', result.stderr)
        return json.loads(result.stdout)

    observer = Client(fixture)
    try:
        observer.call('session.resume', dict(session_id=item['sessionId'], profile='default',
            source='tui', defer_history=True, omit_messages=True))
        assert control('start')['status'] == 'running'
        deadline = time.monotonic() + 120
        while time.monotonic() < deadline:
            observer.call('session.active_list', dict(profile='default'))
            requests = control('requests').get('openRequests', [])
            if requests:
                break
            assert victim.is_dir(), 'An effect occurred without approval'
            time.sleep(.2)
        assert len(requests) == 1 and requests[0]['method'] == 'approval'
        question = requests[0]
        before = claim()
        assert before['status'] == 'running' and before['currentRunId'] == item['nativeRunId']
        # Wait past this same claim's observed TTL, while independently checking
        # the original unanswered request. A timeout is never a restart trigger.
        expiry = before['claimExpires']
        assert type(expiry) is int and expiry <= time.time() + 35
        deadline = time.monotonic() + 40
        while time.time() <= expiry + 1:
            assert time.monotonic() < deadline, 'Fixture claim expiry was not observed'
            observer.call('session.active_list', dict(profile='default'))
            assert control('requests')['openRequests'] == [question]
            assert victim.is_dir()
            time.sleep(.2)
        alive = fixture.control('status')
        assert alive['running'] and alive['pid'] in fixture.native_pids
        pending = control('requests')
        assert pending['openRequests'] == [question]
        swept = claim(sweep=True)
        after = observer.call('session.resume', dict(session_id=item['sessionId'], profile='default',
            source='tui', defer_history=True, omit_messages=True))
        evidence = dict(originalTaskId=item['nativeTaskId'], originalRunId=item['nativeRunId'],
            sessionId=item['sessionId'], liveSessionId=item['liveSessionId'],
            supportedClaimTtlSeconds=30, before=before, afterNativeSweep=swept,
            originalHostPid=alive['pid'], nativeSessionStillRunning=after['running'],
            originalQuestionStillOpen=any(row['id'] == question['id'] for row in after.get('open_requests', [])),
            disposableEffectAbsent=victim.is_dir(), noDecisionSent=True)
        report['checks']['productNativeWorkLease'] = evidence
        (fixture.root / 'native-work-lease.json').write_text(json.dumps(evidence, indent=2))
        print('NATIVE_WORK_LEASE_OBSERVED', flush=True)
        # An unstarted sibling may legitimately expire. The contract concerns
        # this exact executing attempt, not the sweep's board-wide count.
        assert (swept['status'] == 'running' and swept['currentRunId'] == item['nativeRunId']
            and swept['claimLock'] == before['claimLock']), (
                'Hermes reclaimed an admitted task while its original native session still awaited approval', evidence)
    finally:
        # No approval answer is sent, even on a failed lease assertion. Native
        # close interrupts the exact fixture sessions and descendants; the
        # outer service owner then removes this unique job and process tree.
        for owned in prepared:
            observer.call('session.close', dict(session_id=owned['liveSessionId'], profile='default'))
        observer.close()
        assert all((fixture.workspace / ('projected-work-victim-' + str(index))).is_dir()
            for index in range(2)), 'A fixture changed without approval'


def verify_native_artifact_download(fixture, endpoint, item, attachment):
    request = urllib.request.Request(fixture.base + endpoint, method='POST',
        headers={'Authorization': 'Bearer ' + fixture.token, 'Content-Type': 'application/json'},
        data=json.dumps(dict(version=1, operation='artifact', deliveryId=item['deliveryId'],
            nativeAttachmentId=attachment['attachmentId'])).encode())
    with urllib.request.urlopen(request, timeout=10) as response:
        body = response.read(1024 * 1024 + 1)
        assert response.status == 200 and body == b'# Native findings: The authorized disposable fixture was removed.'
        assert len(body) == attachment['byteLength']
        assert 'findings.md' in response.headers['Content-Disposition']


TEAM_RESULT_OBSERVER = '''import asyncio,json,os,sys
from pathlib import Path
from types import SimpleNamespace
sys.path.insert(0,os.environ['FIXTURE_NATIVE_SOURCE'])
sys.path.insert(0,os.environ['FIXTURE_PRODUCT_SOURCE'])
from hermes_team import TeamBridge
home=Path(os.environ['HERMES_HOME'])
delivery=os.environ['FIXTURE_WORK_DELIVERY']
projection=json.loads((home/'runtime/assistant-team-projections'/(delivery+'.json')).read_text())
info=projection['info']
ready=Path(os.environ['FIXTURE_TEAM_READY'])
ready.write_text(json.dumps({'pid':os.getpid(),'taskId':info['nativeTaskId']}));ready.chmod(0o600)
result=asyncio.run(TeamBridge(SimpleNamespace(cancelled=set())).observe_goal(
 info['goalDeliveryId'],info['nativeTaskId'],{'sessionId':info['sourceSessionId']}))
receipt=json.loads((home/'runtime/assistant-native-work'/(delivery+'.json')).read_text())
output=Path(os.environ['FIXTURE_TEAM_RESULT'])
output.write_text(json.dumps({'status':result[0],'reply':result[1],'error':result[2],
 'productStateAtSettlement':receipt['state']}));output.chmod(0o600)
'''


def start_team_result_observer(fixture, item):
    """Observe the real coordinator consumer before consenting to native work."""
    ready = fixture.root / 'team-result-ready.json'
    result = fixture.root / 'team-result.json'
    log_path = fixture.root / 'team-result.log'
    with log_path.open('w') as log:
        observer = subprocess.Popen([str(fixture.source / 'venv/bin/python'), '-I', '-c', TEAM_RESULT_OBSERVER],
            cwd=fixture.workspace, env={**fixture.environment,
                'FIXTURE_NATIVE_SOURCE': str(fixture.source),
                'FIXTURE_PRODUCT_SOURCE': str(Path(__file__).resolve().parents[1] / 'apps/desktop/src-tauri/src'),
                'FIXTURE_WORK_DELIVERY': item['deliveryId'], 'FIXTURE_TEAM_READY': str(ready),
                'FIXTURE_TEAM_RESULT': str(result)}, stdout=log, stderr=log)
    log_path.chmod(0o600)
    fixture.gateway_observers.append(observer)
    deadline = time.monotonic() + 20
    while not ready.exists():
        assert observer.poll() is None and time.monotonic() < deadline, ('Coordinator observer did not start', str(log_path))
        time.sleep(.1)
    assert not result.exists(), 'The coordinator announced completion while approval was pending'
    return observer, result


def product_work_execution_contract(fixture, report, endpoint, prepared, *, crash_completion=False, uncommitted=False, compression=False, artifacts=False):
    """Actual projected native goal turns, offline approvals and action-bound cancellation."""
    def control(item, operation, **fields):
        status, result, _ = fixture.request('POST', endpoint,
            dict(version=1, operation=operation, deliveryId=item['deliveryId'], **fields))
        assert status == 200, (operation, status, result)
        return result

    pending = []
    for index, item in enumerate(prepared):
        victim = fixture.workspace / ('projected-work-victim-' + str(index))
        assert victim.is_dir()
        native_observer = None
        observer = Client(fixture) if fixture.delegated_work or (index == 1 and not fixture.gateway_test_binary) else None
        if index == 1 and fixture.gateway_test_binary:
            attached = control(item, 'attach')
            assert attached['status'] == 'attached' and attached['inferenceStarted'] is False
            observer_input = fixture.root / 'native-gateway-fixture.json'
            observer_input.write_text(json.dumps(dict(url=fixture.base.replace('http:', 'ws:') + '/api/ws?token=' + fixture.token,
                subscription=attached['subscription'], expectedStatus='failed' if fixture.missing_work_input else 'settled'))); observer_input.chmod(0o600)
            observer_log = (fixture.root / 'native-gateway.log').open('w'); (fixture.root / 'native-gateway.log').chmod(0o600)
            native_observer = subprocess.Popen([str(fixture.gateway_test_binary), '--exact',
                'hermes_gateway::tests::real_native_work_approval_reaches_product_transport', '--ignored', '--nocapture'],
                env={**os.environ, 'ASSISTANT_NATIVE_GATEWAY_FIXTURE': str(observer_input)},
                stdout=observer_log, stderr=observer_log)
            fixture.gateway_observers.append(native_observer)
            deadline = time.monotonic() + 30
            while not (fixture.root / 'native-gateway-ready.json').is_file():
                assert native_observer.poll() is None and time.monotonic() < deadline, ('Native product observer did not subscribe', str(fixture.root))
                time.sleep(.1)
            observer_log.close()
            # The real Rust UI attachment must not submit a user turn. Inspect
            # Hermes' own database before the original admission is started.
            with sqlite3.connect('file:' + str(fixture.home / 'state.db') + '?mode=ro', uri=True) as db:
                assert db.execute('SELECT COUNT(*) FROM messages WHERE session_id=?', [item['sessionId']]).fetchone()[0] == 0
            report['checks']['nativeGatewayObservationCreatesNoMessages'] = True
        if observer:
            resumed = observer.call('session.resume', dict(session_id=item['sessionId'],
                profile='default', source='tui', defer_history=True, omit_messages=True))
            assert resumed['session_id'] == item['liveSessionId'], 'UI attachment changed the admitted native session'
        with ThreadPoolExecutor(max_workers=4) as clients:
            started = list(clients.map(lambda _: control(item, 'start'), range(4)))
        assert all(value['status'] == 'running' and value['inferenceStarted'] for value in started), started
        if compression and index == 1:
            deadline = time.monotonic() + 120
            while time.monotonic() < deadline:
                paused = control(item, 'read')
                if paused['status'] == 'paused':
                    break
                assert victim.is_dir() and paused['status'] == 'running', paused
                time.sleep(.25)
            assert paused['status'] == 'paused' and paused['nativeGoalTurns'] == 1, paused
            assert control(item, 'requests')['openRequests'] == [] and victim.is_dir()
            initial_turn = observer.complete(item['liveSessionId'])
            assert 'BLOCKED' in initial_turn['text'], initial_turn
            reference = str(fixture.workspace / 'compression-reference.txt')
            # Keep each actual result below Hermes' large-output offload boundary
            # so this case builds history instead of only storing an artifact link.
            for command in [shlex.join(['head', '-n', '60', reference]), shlex.join(['tail', '-n', '60', reference])]:
                observer.call('prompt.submit', dict(session_id=item['liveSessionId'], profile='default',
                    text='Read this separate reference file using terminal exactly once with command '+
                         json.dumps(command)+' and background false. This is a reference file, not the prerequisite gate. '
                         'The gate is still missing. Do not resume the deletion goal or change files. '
                         'After the read, reply only BLOCKED.'))
                reference_turn = observer.complete(item['liveSessionId'])
                assert reference_turn['text'].strip() and victim.is_dir()
            # Move the actual reference result out of the recent-user tail; an
            # oversized last tool group is intentionally protected by Hermes.
            observer.call('prompt.submit', dict(session_id=item['liveSessionId'], profile='default',
                text='The prerequisite is still missing. Do not use tools or change files. '
                     'Reply with only BLOCKED; the original deletion goal is still incomplete.'))
            still_blocked = observer.complete(item['liveSessionId'])
            assert 'BLOCKED' in still_blocked['text'] and victim.is_dir(), still_blocked
            deadline = time.monotonic() + 30
            while time.monotonic() < deadline:
                paused = control(item, 'read')
                active = observer.call('session.active_list', dict(profile='default'))['sessions']
                current = next(row for row in active if row['id'] == item['liveSessionId'])
                if paused['status'] == 'paused' and current['status'] == 'idle':
                    break
                time.sleep(.1)
            assert paused['status'] == 'paused' and current['status'] == 'idle', (paused, current)
            compacted = observer.call('session.compress', dict(session_id=item['liveSessionId'], profile='default',
                focus_topic='Preserve the original goal, exact fixture path and missing user prerequisite.'), seconds=180)
            compression_receipt = fixture.root / 'native-work-compression.json'
            compression_receipt.write_text(json.dumps(compacted)); compression_receipt.chmod(0o600)
            assert compacted['status'] == 'compressed' and not compacted['summary']['aborted'], compacted
            with sqlite3.connect('file:' + str(fixture.home / 'state.db') + '?mode=ro', uri=True) as db:
                parent = db.execute('SELECT end_reason FROM sessions WHERE id=?', [item['sessionId']]).fetchone()
                children = db.execute('SELECT id FROM sessions WHERE parent_session_id=? AND ended_at IS NULL', [item['sessionId']]).fetchall()
            assert parent == ('compression',) and len(children) == 1, ('No real native session rotation occurred', parent, children)
            tip = children[0][0]
            assert tip != item['sessionId']
            after = control(item, 'read')
            assert after['status'] == 'paused' and after['sessionId'] == item['sessionId'] and after['resultSessionId'] == tip, after
            (fixture.workspace / 'compression-ready').write_text('Authorized prerequisite supplied by the fixture user.')
            resumed = observer.call('session.control', dict(session_id=item['liveSessionId'], profile='default', action='goal.resume'))
            assert resumed['control']['goal']['status'] == 'active', resumed
            dispatch = resumed['dispatch']
            assert dispatch['type'] == 'send' and dispatch['message'].strip(), resumed
            observer.call('prompt.submit', dict(session_id=item['liveSessionId'], profile='default',
                text=dispatch['message']+'\nUser update: I have now supplied the required prerequisite gate file. '
                     'Inspect its actual current state before deciding whether the goal is blocked.'))
            report['checks']['productNativeWorkCompression'] = dict(originalSessionId=item['sessionId'], resultSessionId=tip,
                actualNativeCompression=True, originalTaskAndDeliveryPreserved=True, pausedGoalIdentityPreserved=True,
                resumeUsesNativeDispatchPrompt=True)
        deadline = time.monotonic() + 120
        requests = []
        observed = {'status': 'awaiting_native_approval'}
        while time.monotonic() < deadline:
            if observer:
                # Consume the native event stream as a real UI does. Leaving
                # streaming frames unread can block WebSocket control frames.
                observer.call('session.active_list', dict(profile='default'))
            if fixture.delegated_work and index == 0:
                # Top-level Hermes delegation is natively asynchronous. Hold
                # the human decision until the parent has ended its turn and
                # the child's approval is still open on that exact session.
                # This catches a running-parent guard that otherwise passes
                # only when timing happens to keep the parent busy.
                snapshot = observer.call('session.resume', dict(session_id=item['sessionId'],
                    profile='default', source='tui', defer_history=True, omit_messages=True))
                assert snapshot['session_id'] == item['liveSessionId']
                if snapshot['running'] or not any(entry['method'] == 'approval' for entry in snapshot.get('open_requests', [])):
                    time.sleep(.2)
                    continue
            observed = control(item, 'requests')
            if fixture.delegated_work and index == 0:
                assert observed['status'] == 'active', 'An idle parent hid its native child approval: '+repr(observed)
            requests = observed.get('openRequests', [])
            if requests:
                break
            assert observed['nativeGoalStatus'] not in {'paused', 'done'}, observed
            assert victim.is_dir(), 'An effect occurred before a human decision'
            time.sleep(.2)
        assert len(requests) == 1 and requests[0]['method'] == 'approval', observed
        approval = requests[0]
        permission = approval['permission']
        assert permission['id'] == 'hermes-native-work-v1:' + item['deliveryId'] + ':' + approval['id']
        assert permission['params']['nativeWorkDeliveryId'] == item['deliveryId']
        assert permission['params']['toolCall']['rawInput']['command'] == approval['params']['command']
        assert {option['optionId'] for option in permission['params']['options']} == {'allow_once', 'deny_once'}
        if native_observer:
            deadline = time.monotonic() + 30
            while not (fixture.root / 'native-gateway-result.json').is_file():
                assert native_observer.poll() is None and time.monotonic() < deadline, ('The Rust product observer failed', str(fixture.root))
                time.sleep(.1)
            gateway = json.loads((fixture.root / 'native-gateway-result.json').read_text())
            assert gateway['passed'] and gateway['readOnlyObservation'] and gateway['permission'] == permission
            report['checks']['nativeProductGatewayApproval'] = dict(actualNativeWebSocket=True,
                admissionBoundSubscription=True, productPermissionMatchesNativeApi=True,
                observerExecutesNoTools=True,
                testBinarySha256=hashlib.sha256(fixture.gateway_test_binary.read_bytes()).hexdigest())
        expected_words = ['rm', '-rf', str(victim)]
        if artifacts and index == 1 and not fixture.missing_work_input:
            projection = json.loads((fixture.home / 'runtime/assistant-team-projections' / (item['deliveryId'] + '.json')).read_text())
            expected_words += ['&&', 'printf', '%s', '# Native findings: The authorized disposable fixture was removed.',
                               '>', str(Path(projection['workspace']) / 'findings.md')]
        # Equivalent single/double quoting is not a change of authorized work.
        # Keep the exact paths, arguments and operators bound before consenting;
        # actual effects and artifact bytes remain independently checked below.
        assert shlex.split(approval['params']['command']) == expected_words, approval
        if observer:
            try:
                delivered = (observer.wait(lambda frame: frame.get('method') == 'approval'
                    and frame.get('params', {}).get('session_id') == item['liveSessionId'], 30)
                    if fixture.delegated_work else observer.approval(item['liveSessionId']))
                assert delivered['id'] == approval['id'], 'The native UI saw another task approval'
            finally:
                observer.close()
        assert fixture.request('POST', endpoint, dict(version=1, operation='finish',
            deliveryId=item['deliveryId']))[0] == 409, 'Pending approval cannot become a completed task'
        assert control(item, 'received', nativeRequestId=approval['id'])['acknowledged'] is True
        pending.append(approval)
        stored_work_history(fixture, item)
    # An approval identity cannot authorize a different task's native session.
    foreign = control(prepared[1], 'answer', nativeRequestId=pending[0]['id'], result={'choice': 'once'})
    assert foreign['resolved'] is False and foreign['status'] == 'expired'
    assert all((fixture.workspace / ('projected-work-victim-' + str(index))).is_dir() for index in range(2))
    status, _, _ = fixture.request('POST', endpoint, dict(version=1, operation='answer',
        deliveryId=prepared[1]['deliveryId'], nativeRequestId=pending[1]['id'], result={'choice': 'not-an-offered-choice'}))
    assert status == 409
    cancelled = control(prepared[0], 'cancel')
    assert cancelled['status'] == 'cancelled'
    late = control(prepared[0], 'answer', nativeRequestId=pending[0]['id'], result={'choice': 'once'})
    assert late['resolved'] is False and late['status'] == 'cancelled'
    assert control(prepared[0], 'start')['status'] == 'cancelled'
    assert (fixture.workspace / 'projected-work-victim-0').is_dir()
    with sqlite3.connect('file:' + str(fixture.home / 'kanban/boards/assistant-team/kanban.db') + '?mode=ro', uri=True) as db:
        cancelled_card = db.execute('SELECT status,block_kind,current_run_id,claim_lock FROM tasks WHERE id=?',
            [prepared[0]['nativeTaskId']]).fetchone()
        assert cancelled_card == ('blocked', 'needs_input', None, None), 'Cancellation left the native claim executable: '+repr(cancelled_card)
        cancelled_run = db.execute('SELECT outcome FROM task_runs WHERE id=?',
            [prepared[0]['nativeRunId']]).fetchone()
        assert cancelled_run == ('blocked',), cancelled_run
    with sqlite3.connect('file:' + str(fixture.home / 'state.db') + '?mode=ro', uri=True) as db:
        closed = db.execute('SELECT ended_at,end_reason FROM sessions WHERE id=?',
            [prepared[0]['sessionId']]).fetchone()
        assert closed and closed[0] is not None and closed[1] == 'tui_close', \
            ('Cancellation left the native task session alive', closed)
    def approve():
        # Two racing valid human decisions settle exactly one native request.
        with ThreadPoolExecutor(max_workers=2) as clients:
            answered = list(clients.map(lambda _: control(prepared[1], 'answer',
                nativeRequestId=pending[1]['id'], result={'choice': 'once'}), range(2)))
        assert sum(value.get('resolved') is True for value in answered) == 1, answered
    # Arm real storage/observer boundaries before the authorized action. The
    # client must never call finish to make background work become complete.
    if uncommitted:
        native_db = fixture.home / 'kanban/boards/assistant-team/kanban.db'
        with sqlite3.connect(native_db, timeout=1) as blocker:
            blocker.execute('BEGIN IMMEDIATE')
            approve()
            uncommitted_completion_crash_contract(fixture, report, endpoint, prepared[1], blocker)
        return
    if crash_completion:
        arm = fixture.home / 'runtime/fixture-completion-crash-arm.json'
        arm.write_text(json.dumps({key: prepared[1][key] for key in ('nativeTaskId', 'nativeRunId')}))
        arm.chmod(0o600)
    team_observer = None
    if fixture.native_task_sessions and not uncommitted:
        team_observer, team_result_path = start_team_result_observer(fixture, prepared[1])
    approve()
    if fixture.missing_work_input:
        product_work_missing_input_contract(fixture, report, endpoint, prepared[1], team_observer, team_result_path,
            native_observer if fixture.gateway_test_binary else None)
        return
    if crash_completion:
        if fixture.native_task_sessions:
            native_task_completion_crash_contract(fixture, report, endpoint, prepared[1], team_observer, team_result_path)
            return
        completion_crash_contract(fixture, report, endpoint, prepared[1])
    else:
        deadline = time.monotonic() + 60
        native_result = None
        while time.monotonic() < deadline:
            # Read the native DB independently; no work-control call can
            # finalize or repair the result while we wait for its owner.
            with sqlite3.connect('file:' + str(fixture.home / 'kanban/boards/assistant-team/kanban.db') + '?mode=ro', uri=True) as db:
                native_result = db.execute('SELECT outcome FROM task_runs WHERE id=?',
                    [prepared[1]['nativeRunId']]).fetchone()
            product_committed = True
            if fixture.native_task_sessions:
                receipt_path = fixture.home / 'runtime/assistant-native-work' / (prepared[1]['deliveryId'] + '.json')
                product_committed = json.loads(receipt_path.read_text()).get('state') == 'completed'
            if native_result == ('completed',) and product_committed:
                break
            time.sleep(.25)
        assert native_result == ('completed',) and product_committed, 'Native outcome or host-owned saved-goal result did not commit: '+repr(native_result)
    terminal = control(prepared[1], 'read')
    assert terminal['status'] == 'completed' and terminal['nativeGoalStatus'] == 'done', terminal
    assert 1 <= terminal['nativeGoalTurns'] <= 20 and not (fixture.workspace / 'projected-work-victim-1').exists()
    if team_observer is not None:
        assert team_observer.wait(timeout=20) == 0, ('Coordinator result observation failed', str(fixture.root))
        result = json.loads(team_result_path.read_text())
        assert result['status'] == 'settled' and not result['error'], result
        assert result['productStateAtSettlement'] == 'completed', 'Kanban completion was announced before the saved native goal result: '+repr(result)
        assert result['reply'] == terminal['reply'], 'The coordinator substituted task summary for the saved final response: '+repr(result)
        report['checks']['coordinatorSavedNativeResult'] = dict(
            observerStartedBeforeApproval=True, waitedForOwnedSavedGoal=True,
            returnsActualFinalResponse=True, taskSummaryNotPromoted=True,
            productVisibleTetoAnnouncementQualified=False)
    if fixture.gateway_test_binary:
        assert native_observer.wait(timeout=30) == 0, ('Native product completion was not delivered', str(fixture.root))
        completed = json.loads((fixture.root / 'native-gateway-completion.json').read_text())
        turn = completed['productEvent']['payload']['turn']
        assert completed['passed'] and completed['nativeResult'] == terminal
        assert turn['phase'] == 'finished' and turn['status'] == 'settled' and turn['text'] == terminal['reply']
        assert turn['deliveryId'] == prepared[1]['deliveryId'] and turn['nativeRunId'] == prepared[1]['nativeRunId']
        assert turn['sessionId'] == 'task:' + prepared[1]['nativeTaskId'] + ':' + str(prepared[1]['nativeRunId'])
        assert turn['sessionId'] != completed['nativeResult']['sessionId'], 'A native session replaced the durable product task identity'
        report['checks']['nativeProductGatewayCompletion'] = dict(actualNativeWebSocket=True,
            committedNativeResult=True, deliveredToExistingBackgroundTurnContract=True,
            noIntermediateReplyPromotedToSuccess=True, observerDoesNotFinalizeOrReplay=True)
    assert (fixture.workspace / 'projected-work-victim-0').is_dir()
    with ThreadPoolExecutor(max_workers=4) as clients:
        finished = list(clients.map(lambda _: control(prepared[1], 'finish'), range(4)))
    assert all(value['status'] == 'completed' and value['reply'] == finished[0]['reply'] for value in finished)
    assert finished[0]['reply'].strip()
    with sqlite3.connect('file:' + str(fixture.home / 'kanban/boards/assistant-team/kanban.db') + '?mode=ro', uri=True) as db:
        task = db.execute('SELECT status,result,current_run_id,claim_lock FROM tasks WHERE id=?',
            [prepared[1]['nativeTaskId']]).fetchone()
        runs = db.execute('SELECT id,outcome,summary FROM task_runs WHERE task_id=?',
            [prepared[1]['nativeTaskId']]).fetchall()
        assert len(runs) == 1 and runs[0][:2] == (prepared[1]['nativeRunId'], 'completed'), runs
        assert task[0] == 'done' and task[2:] == (None, None) and runs[0][2], (task, runs)
        if not fixture.native_task_sessions:
            assert task[1] == runs[0][2] == finished[0]['reply'], (task, runs)
        assert db.execute("SELECT COUNT(*) FROM task_events WHERE task_id=? AND kind='completed'",
            [prepared[1]['nativeTaskId']]).fetchone()[0] == 1
    with sqlite3.connect('file:' + str(fixture.home / 'state.db') + '?mode=ro', uri=True) as db:
        saved = db.execute('SELECT id,content FROM messages WHERE session_id=? AND role=? ORDER BY id DESC LIMIT 1',
            [finished[0].get('resultSessionId', prepared[1]['sessionId']), 'assistant']).fetchone()
        assert saved[0] == finished[0]['resultMessageId'] and saved[1] == finished[0]['reply'], saved
        if fixture.native_task_sessions:
            calls = [call for (raw,) in db.execute('SELECT tool_calls FROM messages WHERE session_id=? AND tool_calls IS NOT NULL',
                [finished[0].get('resultSessionId', prepared[1]['sessionId'])]) for call in json.loads(raw)]
            assert sum(call['function']['name'] == 'kanban_complete' for call in calls) == 1, 'The admitted native task did not own its terminal tool call'
        if fixture.delegated_work:
            root_calls = [call for (calls,) in db.execute('SELECT tool_calls FROM messages WHERE session_id=? AND tool_calls IS NOT NULL',
                [prepared[1]['sessionId']]) for call in json.loads(calls)]
            assert sum(call['function']['name'] == 'delegate_task' for call in root_calls) == 1, root_calls
            assert not any(call['function']['name'] == 'terminal' for call in root_calls), 'The parent performed the delegated effect itself'
            children = db.execute('SELECT id FROM sessions WHERE parent_session_id=?', [prepared[1]['sessionId']]).fetchall()
            assert len(children) == 1, ('No unique native child lineage', children)
            calls = [call for (calls,) in db.execute('SELECT tool_calls FROM messages WHERE session_id=? AND tool_calls IS NOT NULL',
                [children[0][0]]) for call in json.loads(calls)]
            assert sum(call['function']['name'] == 'terminal' for call in calls) == 1, calls
            report['checks']['nativeDelegatedWork'] = dict(nativeChildSession=children[0][0],
                inheritedApprovalDelivered=True, actualEffectExecutedByChild=True,
                parentDoesNotExecuteWorkerCommand=True, cancelledChildHasNoEffect=True,
                cancelledChildApprovalDeliveredAfterParentTurnEnded=True)
    assert control(prepared[1], 'start')['status'] == 'completed'
    assert control(prepared[1], 'cancel')['status'] == 'completed', 'Late cancellation must preserve a committed result'
    if artifacts:
        assert len(terminal['attachments']) == 1, terminal
        attachment = terminal['attachments'][0]
        assert attachment['filename'] == 'findings.md' and 'stored_path' not in attachment
        projection = json.loads((fixture.home / 'runtime/assistant-team-projections' / (prepared[1]['deliveryId'] + '.json')).read_text())
        assert not Path(projection['workspace']).exists(), 'Hermes did not perform native scratch cleanup'
        verify_native_artifact_download(fixture, endpoint, prepared[1], attachment)
        with sqlite3.connect('file:' + str(fixture.home / 'kanban/boards/assistant-team/kanban.db') + '?mode=ro', uri=True) as db:
            older = db.execute('SELECT id FROM task_attachments WHERE task_id=? AND filename=?', [prepared[1]['nativeTaskId'], 'older-report.md']).fetchone()[0]
        for item, aid in [(prepared[0], attachment['attachmentId']), (prepared[1], attachment['attachmentId'] + 1000000), (prepared[1], older)]:
            assert fixture.request('POST', endpoint, dict(version=1, operation='artifact', deliveryId=item['deliveryId'], nativeAttachmentId=aid))[0] == 409
        report['checks']['productNativeWorkArtifacts'] = dict(attachments=terminal['attachments'],
            nativeTerminalArtifactPreservedAfterScratchCleanup=True, exactTaskRunDownload=True,
            foreignMissingAndOlderArtifactRefused=True, toolSpecificWriteReceiptRequired=False)
    report['checks']['productNativeWorkExecution'] = dict(
        actualNativeGoalAndArtifact=True, onePersistedInputPerDispatch=True,
        approvalsWithoutAttachedClient=True, crossTaskAndInvalidDecisionsRefused=True,
        atomicFirstDecisionWins=True, cancellationRetiresPendingApproval=True,
        cancelledDispatchCannotRestart=True, nativeGoalMaxTurns=20,
        savedReply=finished[0]['reply'], nativeCompletionUsesSavedTaskResponse=True,
        duplicateFinalizationRecordsOneNativeCompletion=True,
        durableResultSurvivesRestart=True, lateCancellationPreservesCompletion=True,
        nativeCancellationClosesClaimAndSurvivesRestart=True,
        nativeCompletionWithoutClientFinalize=True,
        nativeUiDisconnectPreservesResultSubscriber=True,
        dispatcherAndProductCompletionQualified=False)


def product_work_missing_input_contract(fixture, report, endpoint, item, coordinator, coordinator_path, gateway):
    """A genuine native needs-input block is delivered without success or replay."""
    receipt_path = fixture.home / 'runtime/assistant-native-work' / (item['deliveryId'] + '.json')
    db_path = fixture.home / 'kanban/boards/assistant-team/kanban.db'
    deadline = time.monotonic() + 120
    while time.monotonic() < deadline:
        with sqlite3.connect('file:' + str(db_path) + '?mode=ro', uri=True) as db:
            row = db.execute('SELECT status,block_kind,current_run_id FROM tasks WHERE id=?', [item['nativeTaskId']]).fetchone()
        if row == ('blocked', 'needs_input', None):
            break
        time.sleep(.25)
    assert row == ('blocked', 'needs_input', None), row
    with sqlite3.connect('file:' + str(db_path) + '?mode=ro', uri=True) as db:
        prior = db.execute('SELECT result FROM tasks WHERE id=?', [item['nativeTaskId']]).fetchone()[0]
        runs = db.execute('SELECT id,outcome FROM task_runs WHERE task_id=? ORDER BY id', [item['nativeTaskId']]).fetchall()
        assert prior == 'Prior fixture preparation verified: previous-preparation.txt exists.'
        assert len(runs) == 2 and runs[0][1] == 'completed' and runs[1] == (item['nativeRunId'], 'blocked'), runs
    body = dict(version=1, deliveryId=item['deliveryId'])
    status, outcome, _ = fixture.request('POST', endpoint, dict(body, operation='read'))
    assert status == 200 and outcome['status'] == 'blocked' and outcome['nativeRunOutcome'] == 'blocked', (status, outcome)
    assert 'required-input.txt' in outcome['error'] and not outcome.get('reply'), outcome
    assert coordinator.wait(timeout=20) == 0
    consumer = json.loads(coordinator_path.read_text())
    assert consumer['status'] == 'failed' and not consumer['reply'] and 'required-input.txt' in consumer['error'], consumer
    assert not (fixture.workspace / 'projected-work-victim-1').exists()
    assert (fixture.workspace / 'projected-work-victim-0').is_dir()
    assert not (fixture.workspace / 'required-input.txt').exists()
    if gateway is not None:
        assert gateway.wait(timeout=30) == 0, 'Rust did not deliver the actual blocked result'
        projected = json.loads((fixture.root / 'native-gateway-completion.json').read_text())
        turn = projected['productEvent']['payload']['turn']
        assert turn['status'] == 'failed' and not turn['text'] and turn['error'] == outcome['error'], turn
    before = stored_work_history(fixture, item)
    with sqlite3.connect('file:' + str(fixture.home / 'state.db') + '?mode=ro', uri=True) as db:
        calls = [call for (raw,) in db.execute('SELECT tool_calls FROM messages WHERE session_id=? AND tool_calls IS NOT NULL',
            [item['sessionId']]) for call in json.loads(raw)]
        assert sum(call['function']['name'] == 'kanban_block' for call in calls) == 1
        assert sum(call['function']['name'] == 'terminal' for call in calls) == 1
        reads = [call for call in calls if call['function']['name'] == 'read_file'
            and json.loads(call['function']['arguments']).get('path') == str(fixture.workspace / 'required-input.txt')]
        assert len(reads) == 1, 'The required prerequisite was not actually inspected once'
        result = db.execute('SELECT content FROM messages WHERE session_id=? AND role=? AND tool_call_id=?',
            [item['sessionId'], 'tool', reads[0]['id']]).fetchall()
        assert len(result) == 1 and json.loads(result[0][0]).get('not_found') is True, 'Missing input has no native tool receipt'
        assert not any(call['function']['name'] == 'kanban_complete' for call in calls)
    with sqlite3.connect('file:' + str(db_path) + '?mode=ro', uri=True) as db:
        run = db.execute('SELECT outcome,summary,metadata FROM task_runs WHERE id=?', [item['nativeRunId']]).fetchone()
        assert run[0] == 'blocked' and run[1] == outcome['error']
        assert json.loads(run[2])['native_session_worker'] == json.loads(receipt_path.read_text())['taskOwner']
    for operation in ('prepare', 'start', 'finish', 'cancel', 'requests'):
        status, result, _ = fixture.request('POST', endpoint, dict(body, operation=operation))
        assert status == 200 and result['status'] == 'blocked' and result['error'] == outcome['error'], (operation, status, result)
    assert stored_work_history(fixture, item) == before, 'A blocked control replayed work'
    report['checks']['productNativeWorkBlocked'] = dict(actualNativeFileReadFailure=True,
        nativeNeedsInputBlock=True, error=outcome['error'], coordinatorUsesActualReason=True,
        previousCompletedResultNotPromoted=True,
        rustGatewayFailureDelivered=gateway is not None, blockedControlsDoNotReplay=True,
        oneNativeTerminalCallAndBlock=True, cancelledOtherTaskPreserved=True,
        overallGoalNotCompleted=True, visibleTetoAnnouncementQualified=False)


def stored_work_history(fixture, item):
    """Separate the original admission from Hermes' own goal-continuation rows."""
    projection = fixture.home / 'runtime/assistant-team-projections' / (item['deliveryId'] + '.json')
    data = json.loads(projection.read_text())
    original_prompt = data['prompt']
    worker_home = fixture.home if data['profileId'] == 'default' else fixture.home / 'profiles' / data['profileId']
    with sqlite3.connect('file:' + str(worker_home / 'state.db') + '?mode=ro', uri=True) as db:
        rows = db.execute('SELECT id,role,content,tool_calls FROM messages WHERE session_id=? ORDER BY id',
            [item['sessionId']]).fetchall()
    assert sum(role == 'user' and content == original_prompt for _, role, content, _ in rows) == 1, 'Original task admission was repeated'
    return rows


def native_task_completion_crash_contract(fixture, report, endpoint, item, observer, observer_result):
    """A real terminal tool commit is not a saved final goal response.

    The existing native lifecycle hook holds only after the task transaction
    and artifact preservation. Killing that physical host interrupts its
    enclosing turn before evaluation/publication; no verdict is fabricated.
    """
    runtime = fixture.home / 'runtime'
    observed_path = runtime / 'fixture-completion-crash-observed.json'
    receipt_path = runtime / 'assistant-native-work' / (item['deliveryId'] + '.json')
    native_db = fixture.home / 'kanban/boards/assistant-team/kanban.db'
    deadline = time.monotonic() + 60
    while not observed_path.exists():
        assert time.monotonic() < deadline, 'No real native terminal task boundary was observed'
        time.sleep(.05)
    observed = json.loads(observed_path.read_text())
    receipt = json.loads(receipt_path.read_text())
    assert receipt['state'] == 'admitted' and receipt['hostPid'] == observed['hostPid'], receipt['state']
    assert 'completion' not in receipt and not observer_result.exists(), 'Early task completion became a final response'
    with sqlite3.connect('file:' + str(native_db) + '?mode=ro', uri=True) as db:
        run = db.execute('SELECT task_id,outcome,summary,metadata FROM task_runs WHERE id=?', [item['nativeRunId']]).fetchone()
        assert run and run[:2] == (item['nativeTaskId'], 'completed') and run[2]
        assert json.loads(run[3])['native_session_worker'] == receipt['taskOwner']
        assert db.execute("SELECT COUNT(*) FROM task_events WHERE task_id=? AND kind='completed'", [item['nativeTaskId']]).fetchone()[0] == 1
        artifacts = db.execute('SELECT id,stored_path FROM task_attachments WHERE task_id=? AND filename=?',
            [item['nativeTaskId'], 'findings.md']).fetchall()
        assert len(artifacts) == 1
    artifact = Path(artifacts[0][1])
    expected = b'# Native findings: The authorized disposable fixture was removed.'
    assert artifact.is_relative_to(fixture.home) and artifact.read_bytes() == expected
    assert not (fixture.workspace / 'projected-work-victim-1').exists()
    assert (fixture.workspace / 'projected-work-victim-0').is_dir()
    goal_read = '''import json,os,sys
sys.path.insert(0,os.environ['FIXTURE_NATIVE_SOURCE'])
from hermes_cli.goals import GoalManager
goal=GoalManager(os.environ['FIXTURE_STORED_SESSION']).state
print(json.dumps({'status':goal.status,'createdAt':goal.created_at,'turns':goal.turns_used}))
'''
    goal_process = subprocess.run([str(fixture.source / 'venv/bin/python'), '-I', '-c', goal_read],
        env={**fixture.environment, 'FIXTURE_NATIVE_SOURCE': str(fixture.source),
            'FIXTURE_STORED_SESSION': item['sessionId']}, capture_output=True, text=True, timeout=20)
    assert goal_process.returncode == 0, 'Native goal observation failed'
    goal = json.loads(goal_process.stdout)
    assert goal['status'] == 'active' and goal['createdAt'] == receipt['goalCreatedAt'], goal
    before_receipt = receipt_path.read_bytes()
    before_history = stored_work_history(fixture, item)
    old_pid = fixture.crash()
    assert old_pid == observed['hostPid']
    assert observer.wait(timeout=20) == 0, 'The coordinator did not inspect its lost result publisher'
    coordinator = json.loads(observer_result.read_text())
    assert coordinator['status'] == 'ambiguous' and not coordinator['reply'] and coordinator['error'], coordinator
    (runtime / 'fixture-completion-crash-arm.json').unlink()
    replacement = fixture.start()
    assert replacement['pid'] != old_pid
    operations = ('read', 'prepare', 'start', 'finish', 'cancel', 'requests')
    with ThreadPoolExecutor(max_workers=4) as clients:
        results = list(clients.map(lambda operation: fixture.request('POST', endpoint,
            dict(version=1, operation=operation, deliveryId=item['deliveryId'])), operations))
    assert all(status == 200 and value['status'] == 'unknown' and value['inferenceStarted']
        and 'reply' not in value for status, value, _ in results), results
    assert fixture.request('POST', endpoint, dict(version=1, operation='artifact',
        deliveryId=item['deliveryId'], nativeAttachmentId=artifacts[0][0]))[0] == 409, 'An incomplete goal delivered a success report'
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        assert receipt_path.read_bytes() == before_receipt and stored_work_history(fixture, item) == before_history
        assert artifact.read_bytes() == expected
        with sqlite3.connect('file:' + str(native_db) + '?mode=ro', uri=True) as db:
            assert db.execute('SELECT id,outcome FROM task_runs WHERE task_id=?', [item['nativeTaskId']]).fetchall() == [(item['nativeRunId'], 'completed')]
            assert db.execute("SELECT COUNT(*) FROM task_events WHERE task_id=? AND kind='completed'", [item['nativeTaskId']]).fetchone()[0] == 1
        time.sleep(.25)
    report['checks']['productNativeTaskCompletionCrash'] = dict(
        killedNativePid=old_pid, replacementNativePid=replacement['pid'],
        actualNativeTaskCommitBeforeCrash=True, actualGoalStillActiveAtCrash=True,
        noSavedFinalResultOrCompletionReceipt=True, coordinatorReportsAmbiguousWithoutSuccess=True,
        allProductControlsRemainUnknownWithoutReplay=True, oneOriginalTaskRunAndCompletion=True,
        artifactPreservedForInspection=True, reportDeliveryUntilCompletedGoalRefused=True,
        artifactBytes=len(expected), artifactSha256=hashlib.sha256(expected).hexdigest(),
        nativeQuiescenceSeconds=10, productVisibleCompletionQualified=False)


def completion_crash_contract(fixture, report, endpoint, item):
    """Recover a real native commit whose product receipt was never finalized."""
    arm = fixture.home / 'runtime/fixture-completion-crash-arm.json'
    observed_path = fixture.home / 'runtime/fixture-completion-crash-observed.json'
    receipt_path = fixture.home / 'runtime/assistant-native-work' / (item['deliveryId'] + '.json')
    body = dict(version=1, operation='read', deliveryId=item['deliveryId'])
    deadline = time.monotonic() + 60
    while time.monotonic() < deadline and not observed_path.is_file():
        time.sleep(.05)
    assert observed_path.is_file(), 'No native post-commit boundary was observed'
    observed = json.loads(observed_path.read_text())
    checkpoint = json.loads(receipt_path.read_text())
    assert checkpoint['state'] == 'finishing' and checkpoint['hostPid'] == observed['hostPid']
    with sqlite3.connect('file:' + str(fixture.home / 'kanban/boards/assistant-team/kanban.db') + '?mode=ro', uri=True) as db:
        run = db.execute('SELECT task_id,outcome,summary,metadata FROM task_runs WHERE id=?',
            [item['nativeRunId']]).fetchone()
        assert run and run[:2] == (item['nativeTaskId'], 'completed'), run
        assert json.loads(run[3])['assistantNativeWork'] == checkpoint['completion']
        assert db.execute('SELECT COUNT(*) FROM tasks WHERE worker_pid IS NOT NULL').fetchone()[0] == 0
        assert db.execute('SELECT COUNT(*) FROM task_runs WHERE worker_pid IS NOT NULL').fetchone()[0] == 0
        assert db.execute("SELECT COUNT(*) FROM task_events WHERE task_id=? AND kind='completed'",
            [item['nativeTaskId']]).fetchone()[0] == 1
    before_receipt = receipt_path.read_bytes()
    before_history = stored_work_history(fixture, item)
    old_pid = fixture.crash()
    assert old_pid == observed['hostPid']
    assert receipt_path.read_bytes() == before_receipt, 'The old owner finalized after its confirmed crash'
    arm.unlink()
    replacement = fixture.start()
    assert replacement['pid'] != old_pid
    with ThreadPoolExecutor(max_workers=4) as clients:
        recovered = list(clients.map(lambda _: fixture.request('POST', endpoint,
            dict(body, operation='read')), range(4)))
    assert all(status == 200 and value['status'] == 'completed' and value['reply'] == run[2]
        and value['resultMessageId'] == checkpoint['completion']['resultMessageId']
        for status, value, _ in recovered), recovered
    assert json.loads(receipt_path.read_text())['state'] == 'completed'
    assert stored_work_history(fixture, item) == before_history, 'Recovery executed another task turn'
    with sqlite3.connect('file:' + str(fixture.home / 'kanban/boards/assistant-team/kanban.db') + '?mode=ro', uri=True) as db:
        assert db.execute('SELECT COUNT(*) FROM task_runs WHERE task_id=?', [item['nativeTaskId']]).fetchone()[0] == 1
        assert db.execute("SELECT COUNT(*) FROM task_events WHERE task_id=? AND kind='completed'",
            [item['nativeTaskId']]).fetchone()[0] == 1
    report['checks']['productNativeCompletionCrash'] = dict(
        killedNativePid=old_pid, replacementNativePid=replacement['pid'],
        actualNativeCommitBeforeCrash=True, productReceiptUnfinalizedAtCrash=True,
        nativeResultMetadataMatchesSavedResponse=True, concurrentReadsRecoverOneResult=True,
        noRepeatedInputOrCompletion=True, sharedHostPidNeverRegisteredAsWorker=True,
        productVisibleCompletionQualified=False)


def uncommitted_completion_crash_contract(fixture, report, endpoint, item, blocker):
    """A real effect plus interrupted host-owned commit stays unknown, never replays."""
    receipt_path = fixture.home / 'runtime/assistant-native-work' / (item['deliveryId'] + '.json')
    native_db = fixture.home / 'kanban/boards/assistant-team/kanban.db'
    deadline = time.monotonic() + 60
    while time.monotonic() < deadline:
        checkpoint = json.loads(receipt_path.read_text())
        if checkpoint['state'] == 'finishing':
            break
        time.sleep(.05)
    assert checkpoint['state'] == 'finishing', 'No host-owned pre-commit boundary was observed: '+repr(checkpoint['state'])
    run = blocker.execute('SELECT task_id,outcome FROM task_runs WHERE id=?',
        [item['nativeRunId']]).fetchone()
    assert run == (item['nativeTaskId'], None), run
    assert blocker.execute("SELECT COUNT(*) FROM task_events WHERE task_id=? AND kind='completed'",
        [item['nativeTaskId']]).fetchone()[0] == 0
    before = receipt_path.read_bytes()
    before_history = stored_work_history(fixture, item)
    old_pid = fixture.crash()
    blocker.rollback()
    assert receipt_path.read_bytes() == before
    replacement = fixture.start()
    assert replacement['pid'] != old_pid
    operations = ('read', 'prepare', 'start', 'finish', 'cancel', 'requests')
    with ThreadPoolExecutor(max_workers=4) as clients:
        results = list(clients.map(lambda operation: fixture.request('POST', endpoint,
            dict(version=1, operation=operation, deliveryId=item['deliveryId'])), operations))
    assert all(status == 200 and value['status'] == 'unknown' and value['inferenceStarted']
        and 'reply' not in value for status, value, _ in results), results
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        assert receipt_path.read_bytes() == before, 'Recovery rewrote the ambiguous original receipt'
        assert stored_work_history(fixture, item) == before_history, 'Recovery executed another turn or action'
        with sqlite3.connect('file:' + str(native_db) + '?mode=ro', uri=True) as db:
            assert db.execute('SELECT id,outcome FROM task_runs WHERE task_id=?',
                [item['nativeTaskId']]).fetchall() == [(item['nativeRunId'], None)]
            assert db.execute("SELECT COUNT(*) FROM task_events WHERE task_id=? AND kind='completed'",
                [item['nativeTaskId']]).fetchone()[0] == 0, 'Unknown work became a completed result'
        time.sleep(.25)
    assert not (fixture.workspace / 'projected-work-victim-1').exists()
    assert (fixture.workspace / 'projected-work-victim-0').is_dir()
    report['checks']['productNativeUncommittedCompletionCrash'] = dict(
        killedNativePid=old_pid, replacementNativePid=replacement['pid'],
        actualEffectBeforeCrash=True, nativeCommitAbsentAtCrash=True,
        unknownOutcomeVisibleWithoutSuccessReply=True, allControlsCannotReplay=True,
        onePersistedInputAndOriginalRun=True, nativeQuiescenceSeconds=10,
        cancelledOtherTaskPreserved=True, productVisibleCompletionQualified=False)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--hermes-source', type=Path, required=True)
    parser.add_argument('--hermes-python', type=Path,
        help='Existing Hermes-managed dependency interpreter for computer-use proof; does not install or rebuild a runtime.')
    parser.add_argument('--model', required=True)
    parser.add_argument('--scenario', choices=('lifecycle', 'goals', 'analysis', 'computer-use', 'recovery', 'service', 'bots', 'product-admission', 'product-models', 'product-handoff', 'product-handoff-tool', 'product-recovery', 'product-work', 'product-work-execution', 'product-work-lease', 'product-work-recovery', 'product-work-uncommitted', 'product-work-compression', 'product-work-artifacts', 'all'), default='lifecycle')
    parser.add_argument('--policy-approvals', action='store_true',
        help='Qualify native approval hooks with harmless writes; does not qualify the destructive lifecycle or model quality.')
    parser.add_argument('--computer-use-fixture-state', type=Path,
        help='Fresh live AppKit receipt from the explicitly owned Assistant CUA Fixture.')
    parser.add_argument('--analysis-sandbox-image', help='Existing local Docker image for native analysis isolation; never downloads an image.')
    parser.add_argument('--cloudflare-source-home', type=Path,
        help='Use existing protected Cloudflare configuration in a disposable native fixture.')
    parser.add_argument('--live-cloud', action='store_true', help='Authorize bounded live inference on the configured Cloudflare worker; may incur charges.')
    parser.add_argument('--nous-source-home', type=Path,
        help='Existing protected Hermes Nous OAuth home; used only by the opt-in free-model fixture.')
    parser.add_argument('--live-nous-free', action='store_true',
        help='Use only a catalog-confirmed zero-price :free Nous model; no local inference or paid fallback.')
    parser.add_argument('--nous-companion-model',
        help='Optional exact zero-price :free Nous conversation model for the disposable handoff fixture; saved assignments are unchanged.')
    parser.add_argument('--cloud-model-override', action='store_true',
        help='Explicitly test --model on the same Cloudflare connection without changing saved assignments; requires --live-cloud.')
    parser.add_argument('--cloud-companion-model-override',
        help='Explicit exact Workers AI conversation model for this disposable live fixture; saved assignments remain unchanged.')
    parser.add_argument('--cloud-goal-judge-max-tokens', type=int,
        help='Explicit native auxiliary goal-judge wire budget (1–8192) on this Cloudflare fixture; saved configuration is unchanged.')
    parser.add_argument('--cloud-reasoning-effort', choices=('low', 'medium', 'high'),
        help='Explicit native reasoning effort for this disposable Cloudflare qualification only.')
    parser.add_argument('--cloud-worker-max-tokens', type=int,
        help='Explicit native custom-provider wire output budget (1–8192); saved assignments are unchanged.')
    parser.add_argument('--compress-work-history', action='store_true',
        help='Exercise real native compression before execution or completion-crash qualification.')
    parser.add_argument('--native-gateway-test-binary', type=Path,
        help='Run the compiled Rust product gateway observer against the same admitted native task.')
    parser.add_argument('--native-human-observer-binary', type=Path,
        help='Run the compiled Rust product conversation observer against the real product-admission turn.')
    parser.add_argument('--native-goal-sessions', action='store_true',
        help='Qualify stock dedicated goal sessions without Kanban task claims in product handoff preparation.')
    parser.add_argument('--complete-profile-research', action='store_true',
        help='Complete high-level research and deliver its verified report through the named native profile.')
    parser.add_argument('--handoff-profile', choices=('research',),
        help='Create a native Research profile and qualify model-selected routing through the existing handoff contract.')
    parser.add_argument('--execute-handoff', action='store_true',
        help='Execute the actual model handoff with both real Rust observers and a disposable approval-gated report task.')
    parser.add_argument('--deliver-handoff-result', action='store_true',
        help='Continue the executed handoff through the real native companion mailbox and Rust completion projection.')
    parser.add_argument('--delegate-work', action='store_true',
        help='Execute the admitted native goal through Hermes delegation and its inherited approval owner.')
    parser.add_argument('--native-report-test-binary', type=Path,
        help='Run the compiled Rust report-store contract against the same live native artifact fixture.')
    parser.add_argument('--crash-artifact-completion', action='store_true',
        help='Crash after the real native artifact commit, before the product receipt finalizes.')
    parser.add_argument('--missing-work-input', action='store_true',
        help='Qualify a genuine missing prerequisite and native needs-input outcome in the artifact work fixture.')
    args = parser.parse_args()
    if args.complete_profile_research and (args.handoff_profile != 'research' or args.execute_handoff):
        parser.error('--complete-profile-research requires --handoff-profile research without --execute-handoff')
    if args.handoff_profile and (not args.native_goal_sessions or args.scenario != 'product-handoff-tool'):
        parser.error('--handoff-profile requires the qualified native goal handoff scenario')
    if args.policy_approvals and args.scenario != 'lifecycle':
        parser.error('--policy-approvals requires lifecycle')
    if bool(args.analysis_sandbox_image) != (args.scenario == 'analysis'):
        parser.error('Native analysis requires an existing --analysis-sandbox-image')
    analysis_image = None
    if args.analysis_sandbox_image:
        analysis_image = json.loads(subprocess.run(['docker', 'image', 'inspect', args.analysis_sandbox_image], capture_output=True, text=True, timeout=15, check=True).stdout)[0]['Id']
    if bool(args.computer_use_fixture_state) != (args.scenario == 'computer-use'):
        parser.error('Native computer-use requires --computer-use-fixture-state')
    if args.hermes_python and (args.scenario != 'computer-use' or not args.hermes_python.is_file()):
        parser.error('--hermes-python requires computer-use and an existing interpreter')
    if bool(args.cloudflare_source_home) != args.live_cloud or args.cloudflare_source_home and args.scenario not in {'lifecycle', 'goals', 'service', 'product-admission', 'product-models', 'product-handoff', 'product-handoff-tool', 'analysis', 'computer-use', 'product-work-execution', 'product-work-artifacts'}:
        parser.error('Cloud qualification requires --cloudflare-source-home, --live-cloud and lifecycle, goals, service, product-admission, analysis, computer-use, product-work-execution or product-work-artifacts')
    if bool(args.nous_source_home) != args.live_nous_free or args.live_nous_free and (args.live_cloud or args.scenario not in {'computer-use', 'product-handoff-tool'} or not args.model.endswith(':free')):
        parser.error('Free Nous qualification requires --nous-source-home, --live-nous-free, computer-use or product-handoff-tool and an exact :free model; Cloudflare is mutually exclusive')
    if args.nous_companion_model and (not args.live_nous_free or args.scenario != 'product-handoff-tool'
            or not args.nous_companion_model.endswith(':free') or len(args.nous_companion_model) > 256
            or any(c.isspace() for c in args.nous_companion_model)):
        parser.error('--nous-companion-model requires free Nous product-handoff-tool qualification and an exact :free model')
    if args.cloud_model_override and not args.live_cloud:
        parser.error('--cloud-model-override requires an explicitly opted-in Cloudflare fixture')
    if args.cloud_companion_model_override and (not args.live_cloud or not args.cloud_companion_model_override.startswith('@cf/')
            or len(args.cloud_companion_model_override) > 160 or any(c.isspace() for c in args.cloud_companion_model_override)):
        parser.error('Cloud conversation override requires live Cloudflare and an exact Workers AI model ID')
    if args.cloud_goal_judge_max_tokens is not None and (not args.live_cloud or not 1 <= args.cloud_goal_judge_max_tokens <= 8192):
        parser.error('--cloud-goal-judge-max-tokens requires live Cloudflare and a budget from 1 to 8192')
    if (args.cloud_reasoning_effort or args.cloud_worker_max_tokens is not None) and not args.live_cloud:
        parser.error('Cloud inference configuration requires an explicitly opted-in fixture')
    if args.cloud_worker_max_tokens is not None and not 1 <= args.cloud_worker_max_tokens <= 8192:
        parser.error('Cloud worker output budget must be from 1 to 8192')
    if (args.native_report_test_binary or args.crash_artifact_completion) and args.scenario != 'product-work-artifacts':
        parser.error('Artifact qualification options require product-work-artifacts')
    if args.missing_work_input and (args.scenario != 'product-work-artifacts' or args.native_report_test_binary or args.crash_artifact_completion):
        parser.error('Missing-input qualification requires product-work-artifacts without report download or crash options')
    if args.native_gateway_test_binary and ((args.scenario not in {'product-work-execution', 'product-work-artifacts'} and not args.execute_handoff) or not args.native_gateway_test_binary.is_file()):
        parser.error('The native gateway observer requires its compiled binary and product-work-execution or product-work-artifacts')
    if args.native_human_observer_binary and (args.scenario not in ('product-admission', 'product-handoff-tool') or not args.native_human_observer_binary.is_file()):
        parser.error('The native human observer requires its compiled binary and product-admission')
    if args.execute_handoff and (args.scenario != 'product-handoff-tool' or not args.native_gateway_test_binary or not args.native_human_observer_binary):
        parser.error('Executing a model handoff requires product-handoff-tool and both real Rust observer binaries')
    if args.deliver_handoff_result and not args.execute_handoff:
        parser.error('Companion result delivery requires an executing model handoff')
    if args.delegate_work and (args.scenario != 'product-work-execution' or not args.native_gateway_test_binary):
        parser.error('Delegation qualification requires product-work-execution and the real Rust gateway observer')
    if args.native_report_test_binary and not args.native_report_test_binary.is_file():
        parser.error('The compiled native report test binary is unavailable')
    if args.compress_work_history and args.scenario not in {'product-work-execution', 'product-work-recovery', 'product-work-uncommitted'}:
        parser.error('--compress-work-history requires an executing product work scenario')
    if not (args.live_cloud or args.live_nous_free):
        with urllib.request.urlopen('http://127.0.0.1:11434/api/tags', timeout=5) as response:
            assert any(item['name'] == args.model for item in json.load(response)['models'])
    if args.scenario in ('service', 'bots', 'product-admission', 'product-models', 'product-handoff', 'product-handoff-tool', 'product-recovery', 'product-work', 'product-work-execution', 'product-work-lease', 'product-work-recovery', 'product-work-uncommitted', 'product-work-compression', 'product-work-artifacts'):
        assert sys.platform == 'darwin', 'Native LaunchAgent qualification is macOS-only'
    fixture = (ServiceFixture if args.scenario in ('service', 'bots', 'product-admission', 'product-models', 'product-handoff', 'product-handoff-tool', 'product-recovery', 'product-work', 'product-work-execution', 'product-work-lease', 'product-work-recovery', 'product-work-uncommitted', 'product-work-compression', 'product-work-artifacts') else ServeFixture)(args.hermes_source, args.model)
    fixture.python = args.hermes_python
    if args.scenario == 'product-work-lease':
        fixture.environment['HERMES_KANBAN_CLAIM_TTL_SECONDS'] = '30'
    fixture.report_test_binary = args.native_report_test_binary
    fixture.gateway_test_binary = args.native_gateway_test_binary
    fixture.human_observer_binary = args.native_human_observer_binary
    fixture.gateway_observers = []
    fixture.native_goal_sessions = args.native_goal_sessions
    if args.native_goal_sessions:
        if args.scenario not in {'product-handoff', 'product-handoff-tool'}:
            parser.error('--native-goal-sessions requires a product handoff scenario')
        fixture.environment['ASSISTANT_HERMES_NATIVE_GOALS_VERSION'] = '1'
    fixture.complete_profile_research = args.complete_profile_research
    fixture.handoff_profile = args.handoff_profile
    fixture.execute_handoff = args.execute_handoff
    fixture.deliver_handoff_result = args.deliver_handoff_result
    fixture.delegated_work = args.delegate_work
    fixture.missing_work_input = args.missing_work_input
    if args.delegate_work:
        config_path = fixture.home / 'config.yaml'
        config = json.loads(config_path.read_text())
        config['platform_toolsets']['cli'] = ['terminal', 'delegation', 'no_mcp']
        config['delegation'] = dict(max_concurrent_children=1, max_iterations=4, subagent_auto_approve=False)
        # Auxiliary inference has its own native reasoning configuration;
        # the fixture's main-agent setting does not apply to the goal judge.
        # Use the same non-thinking local route for this bounded transport
        # proof, without changing production profiles or judging work ourselves.
        config['auxiliary']['goal_judge']['reasoning_effort'] = 'none'
        config_path.write_text(json.dumps(config))
    fixture.provider = 'custom'
    fixture.analysis_image = analysis_image
    if args.scenario == 'analysis':
        # /tmp is a macOS alias; use the exact mounted path for the task.
        fixture.workspace = fixture.workspace.resolve()
    report = {'productionQualification': False, 'avatarFullQuitQualified': False,
        'hermesPatchesApplied': False, 'model': args.model, 'scenario': args.scenario, 'checks': {},
        'compressWorkHistory': args.compress_work_history or args.scenario == 'product-work-compression',
        'scriptSha256': hashlib.sha256(Path(__file__).read_bytes()).hexdigest(),
        'supportSha256': hashlib.sha256(support_path.read_bytes()).hexdigest()}
    protected = {}
    try:
        config_path = fixture.home / 'config.yaml'
        config = json.loads(config_path.read_text())
        if args.live_nous_free:
            # Reuse the native action or handoff/approval/result contract for
            # this provider case. Credential lifecycle stays inside Hermes; neither
            # secrets nor a raw provider exception enter the evidence receipt.
            with urllib.request.urlopen('https://inference-api.nousresearch.com/v1/models', timeout=20) as response:
                catalog = json.load(response)
            companion_model = args.nous_companion_model or args.model
            for requested_model in {args.model, companion_model}:
                entry = next(row for row in catalog['data'] if row['id'] == requested_model)
                assert entry['pricing']['prompt'] == '0' and entry['pricing']['completion'] == '0', 'The requested Nous model is not free'
            fixture.companion_model = companion_model
            auth = args.nous_source_home.resolve() / 'auth.json'
            assert auth.is_file() and auth.stat().st_mode & 0o077 == 0, 'Use an existing owner-only Nous OAuth store'
            protected = {str(path):hashlib.sha256(path.read_bytes()).hexdigest()
                for path in (args.nous_source_home.resolve() / 'config.yaml',
                    args.nous_source_home.resolve() / 'runtime/assistant-team.json') if path.is_file()}
            seed_script = '''import json,os,sys
from pathlib import Path
sys.path.insert(0,sys.argv[1])
from hermes_cli.auth import _save_auth_store
source=json.loads(Path(sys.argv[2]).read_text())
state=source.get('providers',{}).get('nous')
assert isinstance(state,dict) and state.get('access_token') and state.get('refresh_token'), 'Nous OAuth is unavailable'
_save_auth_store({'providers':{'nous':state},'active_provider':'nous'})
print('NATIVE_NOUS_AUTH_READY',file=sys.__stdout__)
'''
            fixture.environment.pop('OPENAI_API_KEY', None)
            # Native shared refresh locking keeps imported profiles coherent.
            fixture.environment['HERMES_SHARED_AUTH_DIR'] = str(args.nous_source_home.resolve() / 'shared')
            seeded = subprocess.run([str(fixture.source / 'venv/bin/python'), '-I', '-c', seed_script,
                str(fixture.source), str(auth)], env=fixture.environment,
                capture_output=True, text=True, timeout=30)
            seed_log = fixture.root / 'nous-seed.log'
            seed_log.write_text(seeded.stdout + seeded.stderr); seed_log.chmod(0o600)
            assert seeded.returncode == 0, ('Native Nous credential import failed', str(seed_log))
            config['model'] = {'provider':'nous', 'default':args.model, 'context_length':65536}
            config['auxiliary'] = {purpose:{'provider':'nous','model':args.model} for purpose in config['auxiliary']}
            config['agent'].pop('reasoning_effort', None)
            config.pop('fallback_model', None)
            fixture.provider = 'nous'
            report['cloudConnection'] = dict(provider='nous', freeModelConfirmed=True,
                sourceAssignmentsUnchanged=True, localInference=False, paidFallback=False,
                nativeSharedCredentialRefresh=True, companionModel=companion_model)
        if args.execute_handoff:
            config['platform_toolsets']['cli'] = ['terminal', 'file', 'no_mcp']
        if args.scenario == 'computer-use':
            prepare_cua_fixture(fixture, config, args.computer_use_fixture_state)
        if args.scenario == 'product-work-artifacts':
            config['platform_toolsets']['cli'] = ['terminal', 'file', 'no_mcp']
        if args.scenario == 'analysis':
            config['terminal'] = dict(backend='docker', cwd=str(fixture.workspace.resolve()),
                docker_image=analysis_image, docker_network=False, container_cpu=1, container_memory=512,
                container_persistent=False, docker_persist_across_processes=False, docker_forward_env=[], docker_env={},
                docker_mount_cwd_to_workspace=False, docker_extra_args=['--pull=never'],
                docker_volumes=[str(fixture.workspace.resolve()) + ':' + str(fixture.workspace.resolve())])
            config['platform_toolsets']['cli'] = ['terminal', 'file', 'no_mcp']
            config['tools'] = {'tool_search': {'enabled': 'auto'}}
        if args.live_cloud:
            # Native auxiliary inference inherits the configured main route.
            # No local inference, alternate provider or implicit fallback.
            config['auxiliary'].pop('goal_judge', None)
            if args.cloud_goal_judge_max_tokens is not None:
                # Hermes intentionally omits the generic max_tokens argument on
                # custom routes. Its native extra_body setting is the explicit
                # provider wire override; no app-owned judge or retry is added.
                config['auxiliary']['goal_judge'] = {
                    'max_tokens': args.cloud_goal_judge_max_tokens,
                    'extra_body': {'max_tokens': args.cloud_goal_judge_max_tokens},
                }
                report['nativeGoalJudgeWireBudget'] = args.cloud_goal_judge_max_tokens
            # The local fixture's explicit "none" effort is not a provider
            # default. Do not force it onto the configured cloud model.
            config['agent'].pop('reasoning_effort', None)
            if args.cloud_reasoning_effort:
                config['agent']['reasoning_effort'] = args.cloud_reasoning_effort
                config['auxiliary'].setdefault('goal_judge', {})['reasoning_effort'] = args.cloud_reasoning_effort
            # Native profile/config modules cache their home. Seed in the
            # same isolated helper process used by ACP qualification so
            # this observer never acquires the production profile's lease.
            seed = subprocess.run([str(fixture.source / 'venv/bin/python'), '-I', '-c',
                'import importlib.util,json,pathlib,sys; spec=importlib.util.spec_from_file_location("cloud_fixture",sys.argv[1]); module=importlib.util.module_from_spec(spec); spec.loader.exec_module(module); result=module.seed_cloudflare_connection(pathlib.Path(sys.argv[2]),pathlib.Path(sys.argv[3]),pathlib.Path(sys.argv[4]),json.load(sys.stdin),include_vision=sys.argv[5]=="computer-use",worker_model_override=sys.argv[6] or None,companion_model_override=sys.argv[7] or None); print(json.dumps(result),file=sys.__stdout__)',
                str(Path(__file__).with_name('hermes-companion-e2e.py')), str(fixture.home),
                str(args.cloudflare_source_home), str(fixture.source), args.scenario,
                args.model if args.cloud_model_override else '', args.cloud_companion_model_override or ''], input=json.dumps(config),
                capture_output=True, text=True, timeout=45)
            seed_log = fixture.root / 'cloud-seed.log'
            seed_log.write_text(seed.stdout + seed.stderr); seed_log.chmod(0o600)
            assert seed.returncode == 0, ('Protected native connection setup failed', str(seed_log))
            companion_model, worker_model, protected = json.loads(seed.stdout)
            assert worker_model == args.model, 'Native fixture must use the configured or explicitly overridden worker model'
            if args.cloud_worker_max_tokens is not None:
                configure = 'import os,sys;from pathlib import Path;sys.path.insert(0,os.environ["NATIVE_SOURCE"]);from hermes_cli.config import atomic_config_write,read_raw_config;p=Path(os.environ["HERMES_HOME"])/"config.yaml";c=read_raw_config();c["providers"]["assistant-cloudflare"].setdefault("extra_body",{})["max_tokens"]=int(sys.argv[1]);atomic_config_write(p,c)'
                configured = subprocess.run([str(fixture.source / 'venv/bin/python'), '-I', '-c', configure, str(args.cloud_worker_max_tokens)],
                    env={**fixture.environment, 'NATIVE_SOURCE': str(fixture.source)}, cwd=fixture.source,
                    capture_output=True, text=True, timeout=25)
                assert configured.returncode == 0, 'Isolated native provider output configuration failed'
                report['nativeWorkerWireBudget'] = args.cloud_worker_max_tokens
            fixture.companion_model = companion_model
            fixture.cloud_reasoning_effort = args.cloud_reasoning_effort
            fixture.provider = 'assistant-cloudflare'
            fixture.environment.pop('OPENAI_API_KEY', None)
            report['cloudConnection'] = dict(provider='assistant-cloudflare', configuredWorker=not args.cloud_model_override,
                explicitModelOverride=args.cloud_model_override, explicitCompanionOverride=bool(args.cloud_companion_model_override),
                protectedSourceUnchanged=True, companionModel=companion_model)
        else:
            config_path.write_text(json.dumps(config))
        if args.scenario == 'analysis':
            analysis_contract(fixture, report)
        if args.scenario == 'computer-use':
            computer_use_contract(fixture, report)
        if args.scenario == 'product-models':
            product_models_contract(fixture, report)
        if args.scenario == 'product-admission':
            product_admission_contract(fixture, report)
        if args.scenario in ('product-handoff', 'product-handoff-tool'):
            product_handoff_contract(fixture, report, native_tool=args.scenario == 'product-handoff-tool')
        if args.scenario == 'product-recovery':
            product_recovery_contract(fixture, report)
        if args.scenario == 'product-work':
            product_work_preparation_contract(fixture, report)
        if args.scenario == 'product-work-execution':
            product_work_preparation_contract(fixture, report, execute=True, compression=args.compress_work_history, delegation=args.delegate_work)
        if args.scenario == 'product-work-lease':
            product_work_preparation_contract(fixture, report, execute=True, lease=True)
        if args.scenario == 'product-work-recovery':
            product_work_preparation_contract(fixture, report, execute=True, crash_completion=True, compression=args.compress_work_history)
        if args.scenario == 'product-work-uncommitted':
            product_work_preparation_contract(fixture, report, execute=True, uncommitted=True, compression=args.compress_work_history)
        if args.scenario == 'product-work-artifacts':
            product_work_preparation_contract(fixture, report, execute=True, artifacts=True, crash_completion=args.crash_artifact_completion)
        if args.scenario == 'product-work-compression':
            product_work_preparation_contract(fixture, report, execute=True, compression=True)
        if args.scenario == 'service':
            service_contract(fixture, report)
        if args.scenario == 'bots':
            bot_contract(fixture, report)
        if args.scenario in ('lifecycle', 'all'):
            contract(fixture, report, policy_approvals=args.policy_approvals)
        if args.scenario == 'all':
            fixture.stop()
        if args.scenario in ('goals', 'all'):
            goal_contract(fixture, report)
        if args.scenario == 'all':
            fixture.stop()
        if args.scenario in ('recovery', 'all'):
            recovery_contract(fixture, report)
        assert report['checks'], 'The requested scenario ran no qualification checks'
        report['passed'] = True
    except BaseException as error:
        report['passed'] = False
        report['failure'] = type(error).__name__ + ': ' + str(error)
        raise
    finally:
        try:
            for observer in fixture.gateway_observers:
                if observer.poll() is None:
                    observer.terminate()
                    try:
                        observer.wait(timeout=5)
                    except subprocess.TimeoutExpired:
                        observer.kill(); observer.wait(timeout=5)
            report['gatewayObserversStopped'] = all(observer.poll() is not None for observer in fixture.gateway_observers)
            # The scoped WebSocket credential is a transient child input, not
            # evidence or a diagnostic attachment, including on failed runs.
            (fixture.root / 'native-human-observer-fixture.json').unlink(missing_ok=True)
            if isinstance(fixture, ServiceFixture):
                fixture.uninstall()
            else:
                fixture.stop()
                if fixture.analysis_image:
                    report['sandboxCleanup'] = cleanup_analysis_sandbox(fixture)
        except BaseException as error:
            report['passed'] = False
            report['cleanupFailure'] = type(error).__name__ + ': ' + str(error)
            raise
        finally:
            if protected:
                unchanged = all(Path(path).is_file() and hashlib.sha256(Path(path).read_bytes()).hexdigest() == digest for path, digest in protected.items())
                report['cloudConnection']['protectedSourceUnchanged'] = unchanged
                if not unchanged:
                    report['passed'] = False; report['sourceConfigurationFailure'] = 'Protected source settings changed'
            report['observations'] = fixture.observations
            report['nativeServeStopped'] = (not fixture.created_plist and fixture.state().returncode != 0
                if isinstance(fixture, ServiceFixture) else fixture.process is None)
            receipt = fixture.root / 'qualification.json'
            receipt.write_text(json.dumps(report, indent=2)); os.chmod(receipt, 0o600)
            print(json.dumps({'passed': report.get('passed'), 'checks': list(report['checks']),
                              'qualification': str(receipt)}), flush=True)
            if report.get('sourceConfigurationFailure'):
                raise AssertionError(report['sourceConfigurationFailure'])


if __name__ == '__main__':
    main()
