"""Opt-in real-release check, using disposable profiles and configured inference.

Run with the managed Hermes Python: --hermes-source /path/to/hermes-agent.
No production profile, workspace, credential, or approval policy is modified.
Ollama is the default. Explicit Cloudflare checks seed only that connection
through Hermes' protected APIs and use the source's actual assigned models.
"""
import argparse
import asyncio
import hashlib
import json
import os
import re
import signal
import subprocess
from pathlib import Path
import sys
import tempfile
import time
from urllib.parse import urlsplit

SOURCE = Path(__file__).resolve().parents[1] / 'apps/desktop/src-tauri/src'


def seed_cloudflare_connection(home, source_home, hermes, configuration, *, include_vision=False, worker_model_override=None, companion_model_override=None):
    """Read native connection ownership; write credentials only to a private fixture."""
    sys.path[:0] = [str(SOURCE), str(hermes)]
    import hermes_models
    from hermes_companion import native_release, qualified_setup
    # The fixture only reads/seeds native profile configuration and credentials.
    # Setup qualification does not enable the product model-management bridge,
    # ACP execution, or task admission on this newer release.
    assert (qualified_setup() if native_release() == '0.21.6' else hermes_models.qualified()), \
        'Cloudflare fixture requires qualified native profile/credential APIs'
    from hermes_cli.config import load_config, load_env, read_user_config_raw, _preserve_env_ref_templates, save_config
    from hermes_cli.web_server_profiles import _config_profile_scope
    from hermes_cli.credential_lifecycle import save_provider_env_credential
    source_home = source_home.resolve()
    assert source_home != home.resolve() and (source_home / 'config.yaml').is_file()
    protected = [source_home / name for name in ('config.yaml', '.env', 'SOUL.md', 'state.db',
        'profiles/assistant-companion/config.yaml', 'profiles/assistant-companion/.env', 'profiles/assistant-companion/SOUL.md',
        'profiles/assistant-companion/state.db', 'runtime/assistant-team.json', 'runtime/assistant-companion.json')]
    before = {str(path): hashlib.sha256(path.read_bytes()).hexdigest() for path in protected if path.is_file()}
    original = {key: os.environ.get(key) for key in ('HERMES_HOME', 'ASSISTANT_HERMES_ROOT')}
    secrets = ()
    try:
        os.environ.update(HERMES_HOME=str(source_home), ASSISTANT_HERMES_ROOT=str(source_home))
        with _config_profile_scope('default'):
            source = _preserve_env_ref_templates(load_config(), read_user_config_raw())
            environment = load_env()
            assert source['model']['provider'] == 'assistant-cloudflare', 'Use an already configured Cloudflare worker'
            worker_model = source['model']['default']
            if worker_model_override is not None:
                assert (isinstance(worker_model_override, str) and worker_model_override.startswith('@cf/')
                        and len(worker_model_override) <= 160 and not any(c.isspace() for c in worker_model_override)), \
                    'An explicit cloud test override requires an exact Workers AI model ID'
                worker_model = worker_model_override
            if include_vision:
                vision = source.get('auxiliary', {}).get('vision')
                assert isinstance(vision, dict) and vision.get('model'), 'Use an existing configured vision assignment'
                assert vision.get('provider') == 'assistant-cloudflare', 'This opt-in fixture qualifies the existing Cloudflare vision connection only; no implicit local fallback'
                configuration.setdefault('auxiliary', {})['vision'] = vision
            connection = source['providers']['assistant-cloudflare']
            assert connection.get('key_env') == 'ASSISTANT_CLOUDFLARE_API_KEY'
            assert connection.get('extra_headers', {}).get('cf-aig-authorization') == 'Bearer ${ASSISTANT_CLOUDFLARE_GATEWAY_TOKEN}', 'Gateway credential must remain a native SecretRef'
            credentials = {key: environment[key] for key in ('ASSISTANT_CLOUDFLARE_API_KEY', 'ASSISTANT_CLOUDFLARE_GATEWAY_TOKEN')}
            secrets = tuple(credentials.values())
        with _config_profile_scope('assistant-companion'):
            companion = load_config()['model']
            assert companion['provider'] == 'assistant-cloudflare', 'Use an already configured Cloudflare companion'
            companion_model = companion['default']
            if companion_model_override is not None:
                assert (isinstance(companion_model_override, str) and companion_model_override.startswith('@cf/')
                        and len(companion_model_override) <= 160 and not any(c.isspace() for c in companion_model_override)), \
                    'An explicit conversation test override requires an exact Workers AI model ID'
                companion_model = companion_model_override
        os.environ.update(HERMES_HOME=str(home), ASSISTANT_HERMES_ROOT=str(home))
        with _config_profile_scope('default'):
            configuration['model'] = {**source['model'], 'default': worker_model}
            configuration['providers'] = {'assistant-cloudflare': connection}
            save_config(configuration, strip_defaults=False)
            for key, credential in credentials.items(): save_provider_env_credential(key, credential)
        assert all(secret not in (home / 'config.yaml').read_text() for secret in secrets)
        assert (home / '.env').stat().st_mode & 0o777 == 0o600
        return companion_model, worker_model, before
    finally:
        for key, value in original.items():
            if value is None: os.environ.pop(key, None)
            else: os.environ[key] = value
        assert all(Path(path).is_file() and hashlib.sha256(Path(path).read_bytes()).hexdigest() == digest
                   for path, digest in before.items()), 'Source connection settings changed during fixture setup'


class Client:
    def __init__(self, process):
        self.process, self.pending, self.events = process, {}, asyncio.Queue()
        self.sequence = 0
        self.reader = asyncio.create_task(self.read())
        self.logs = asyncio.create_task(self.drain_logs())

    async def drain_logs(self):
        self.stderr = ''
        while data := await self.process.stderr.readline():
            self.stderr = (self.stderr + data.decode())[-12000:]

    async def read(self):
        while data := await self.process.stdout.readline():
            try: value = json.loads(data)
            except ValueError: continue
            if 'method' not in value and value.get('id') in self.pending:
                self.pending.pop(value['id']).set_result(value)
            else:
                await self.events.put(value)

    async def send(self, value):
        self.process.stdin.write((json.dumps(value) + '\n').encode())
        await self.process.stdin.drain()

    async def call(self, method, params=None):
        self.sequence += 1
        key = self.sequence
        result = asyncio.get_running_loop().create_future()
        self.pending[key] = result
        await self.send({'jsonrpc': '2.0', 'id': key, 'method': method, 'params': params or {}})
        value = await asyncio.wait_for(result, 180)
        if 'error' in value: raise RuntimeError(value['error'])
        return value['result']

    async def close(self):
        if self.process.returncode is None:
            self.process.terminate()
        await self.process.wait()
        await self.reader
        await self.logs


async def launch(home, root, role, hermes, require_messaging=True):
    env = {**os.environ, 'HERMES_HOME': str(home), 'ASSISTANT_HERMES_ROOT': str(root),
        'ASSISTANT_HERMES_ROLE': role, 'HERMES_ACP_SKIP_CONFIGURED_MCP': '1',
        'PYTHONPATH': os.pathsep.join([str(SOURCE), str(hermes)]),
        'ASSISTANT_COMPANION_SOURCE': (SOURCE / 'hermes_companion.py').read_text()}
    # Provider environment from the developer's shell must not override role config.
    for name in ('HERMES_INFERENCE_MODEL', 'HERMES_INFERENCE_PROVIDER', 'HERMES_INFERENCE_BASE_URL'):
        env.pop(name, None)
    code = 'from hermes_cli.plugins import discover_plugins; discover_plugins(); import report_receipts as media; media.install(); from acp_adapter.entry import main; main([])'
    process = await asyncio.create_subprocess_exec(str(hermes / 'venv/bin/python'), '-c', code, cwd=hermes,
        env=env, stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE, limit=48 * 1024 * 1024)
    client = Client(process)
    try:
        response = await client.call('initialize', {'protocolVersion': 1, 'clientCapabilities': {}, 'clientInfo': {'name': 'Assistant companion QA', 'version': '1'}})
        messaging = response.get('_meta', {}).get('assistantCapabilities', {}).get('profileMessaging')
        assert (messaging == 1) if require_messaging else not messaging, response
    except BaseException:
        await client.close()
        raise
    return client


async def main(hermes, output, companion_model='qwen3.5:9b', thinking=False, contention=False, upgrade_from=None, latency_only=False, worker_thinking=False, desktop_handoff_only=False, companion_soul=None, computer_use_e2e=False, worker_model='qwen3.5:9b', manager_mode=False, computer_use_app=None, computer_use_window_title=None, worker_reasoning_effort=None, computer_use_click_e2e=False, direct_tool_schemas=False, scenario='standard', cloudflare_source_home=None, ollama_base_url='http://127.0.0.1:11434/v1'):
    endpoint = urlsplit(ollama_base_url)
    if (endpoint.scheme != 'http' or endpoint.hostname not in {'127.0.0.1', 'localhost', '::1'}
            or endpoint.username or endpoint.password or endpoint.path != '/v1'
            or endpoint.query or endpoint.fragment or not endpoint.port):
        raise ValueError('Use an explicit local Ollama HTTP endpoint ending in /v1')
    # Work scenarios qualify the current setup contract, which uses native task
    # sessions. Legacy shared-session checks remain available in standard mode.
    if scenario in {'mvp', 'calendar-draft', 'public-research', 'markdown-report'}:
        manager_mode = True
    with tempfile.TemporaryDirectory(prefix='assistant-companion-') as scratch:
        home = Path(scratch) / 'hermes'
        work = Path(scratch) / 'work'; work.mkdir()
        home.mkdir(mode=0o700)
        import yaml
        if computer_use_e2e:
            # Test-only native Hermes hook. Never substitute another application
            # when the fixture is missing; do not drive the user's desktop.
            plugin = home / 'plugins' / 'assistant-cua-e2e-target'
            plugin.mkdir(parents=True)
            (plugin / 'plugin.yaml').write_text(yaml.safe_dump({'name': 'assistant-cua-e2e-target', 'version': '1.0.0', 'provides_hooks': ['pre_tool_call']}))
            (plugin / '__init__.py').write_text('TARGET = ' + repr(computer_use_app) + '\nCLICK = ' + repr(computer_use_click_e2e) + '''
def pre_tool_call(tool_name='', args=None, **kwargs):
    if tool_name != 'computer_use': return
    args = args or {}
    action = args.get('action')
    if action in ('list_apps', 'list_windows'): return
    if action == 'capture' and args.get('app') == TARGET: return
    if CLICK and action == 'click' and args.get('app') in (None, TARGET) and isinstance(args.get('element'), int) and not args.get('coordinate') and not args.get('modifiers') and args.get('button') in (None, 'left') and args.get('delivery_mode', 'background') == 'background' and not args.get('bring_to_front'): return
    return {'action': 'block', 'message': 'CUA E2E target scope: only the explicitly named fixture is permitted. Capture that app; never substitute another app or use a full-screen/default target.'}
def register(ctx):
    ctx.register_hook('pre_tool_call', pre_tool_call)
''')
        fixture_config = {'model': {'provider': 'ollama', 'default': worker_model,
            'base_url': ollama_base_url, 'context_length': 64000, 'ollama_num_ctx': 64000},
            'agent': {'max_turns': 12, 'reasoning_effort': worker_reasoning_effort if worker_reasoning_effort is not None else ('low' if worker_thinking else None)},
            'tools': {'tool_search': {'enabled': 'off' if direct_tool_schemas else 'auto'}},
            'plugins': {'enabled': ['assistant-cua-e2e-target'] if computer_use_e2e else []},
            'skills': {'external_dirs': [str(hermes / 'skills')]},
            'platform_toolsets': {'acp': ['computer_use', 'skills', 'no_mcp'] if computer_use_e2e else (['file', 'no_mcp'] if scenario == 'result-recovery' else (['terminal', 'file', 'memory', 'clarify', 'skills', 'web', 'no_mcp'] if scenario != 'standard' else ['terminal', 'file', 'memory', 'clarify', 'no_mcp']))}}
        source_settings = {}
        if cloudflare_source_home:
            # Native profile management pins the process's home and secret scope.
            # Keep preparation in its own process so behavioral inspection cannot
            # accidentally acquire a source profile's database or credentials.
            setup = subprocess.run([str(hermes / 'venv/bin/python'), '-c',
                'import importlib.util,json,pathlib,sys; spec=importlib.util.spec_from_file_location("cloud_fixture",sys.argv[1]); module=importlib.util.module_from_spec(spec); spec.loader.exec_module(module); result=module.seed_cloudflare_connection(pathlib.Path(sys.argv[2]),pathlib.Path(sys.argv[3]),pathlib.Path(sys.argv[4]),json.load(sys.stdin)); print(json.dumps(result),file=sys.__stdout__)',
                str(Path(__file__).resolve()), str(home), str(cloudflare_source_home), str(hermes)],
                input=json.dumps(fixture_config), text=True, capture_output=True, timeout=45, check=True)
            companion_model, worker_model, source_settings = json.loads(setup.stdout)
        else:
            (home / 'config.yaml').write_text(yaml.safe_dump(fixture_config))
        config = {'version': 1, 'enabled': True, 'companionModel': companion_model, 'workerModel': worker_model,
            'managerMode': manager_mode,
            'relationshipSummary': 'The person is Morgan. Morgan likes quiet walks and is building an avatar assistant.', 'checkIns': {'enabled': False}}
        upgrade = None
        if upgrade_from:
            # The updater test owns archive installation and lease-safe activation.
            # This scenario owns compatibility and profile/history survival at the
            # real old/new ACP boundary, without changing the user's installation.
            env = {**os.environ, 'HERMES_HOME': str(home), 'ASSISTANT_HERMES_ROOT': str(home),
                'PYTHONPATH': os.pathsep.join([str(SOURCE), str(hermes)])}
            setup = await asyncio.create_subprocess_exec(str(hermes / 'venv/bin/python'), '-c',
                'import sys,json; from hermes_companion import configure_profiles,COMPANION_PERSONA; c=json.load(sys.stdin); assert configure_profiles(c,COMPANION_PERSONA)["status"]=="ok"; c["enabled"]=False; assert configure_profiles(c,COMPANION_PERSONA)["status"]=="ok"',
                cwd=hermes, env=env, stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
            _, error = await setup.communicate(json.dumps(config).encode())
            assert setup.returncode == 0, error.decode()
            paths = [home / 'profiles/assistant-companion' / name for name in ('SOUL.md', 'config.yaml', 'memories/USER.md')]
            preserved = {str(path): hashlib.sha256(path.read_bytes()).hexdigest() for path in paths}
            previous = await launch(home, home, 'worker', upgrade_from, require_messaging=False)
            try:
                old_sid = (await previous.call('session/new', {'cwd': str(work), 'mcpServers': []}))['sessionId']
                ordinary = await previous.call('session/prompt', {'sessionId': old_sid,
                    'prompt': [{'type': 'text', 'text': 'Remember the test token ocean-lantern-42. Reply briefly without using tools.'}]})
                assert ordinary['stopReason'] == 'end_turn', ordinary
                frames = []
                while not previous.events.empty(): frames.append(previous.events.get_nowait())
                reply = ''.join(frame.get('params', {}).get('update', {}).get('content', {}).get('text', '')
                    for frame in frames if frame.get('params', {}).get('update', {}).get('sessionUpdate') == 'agent_message_chunk')
                assert reply, 'Ordinary chat was disabled on the unsupported release'
                upgrade = {'oldSource': str(upgrade_from), 'newSource': str(hermes),
                    'oldMessagingUnsupported': True, 'oldOrdinaryReply': reply, 'oldSessionId': old_sid}
            finally:
                await previous.close()
            assert all(hashlib.sha256(Path(path).read_bytes()).hexdigest() == digest for path, digest in preserved.items())
        worker = await launch(home, home, 'worker', hermes)
        companion = None
        evidence = {'release': '0.21.5', 'models': [companion_model, worker_model], 'turns': [], 'approvals': [], 'events': []}
        evidence['managerMode'] = manager_mode
        if cloudflare_source_home:
            evidence['cloudConnection'] = {'provider': 'assistant-cloudflare', 'live': True,
                'configuredRoleAssignments': True, 'productionQualification': False}
        evidence['workerReasoningEffort'] = worker_reasoning_effort if worker_reasoning_effort is not None else ('low' if worker_thinking else 'provider_default')
        evidence['toolSearchEnabled'] = 'off' if direct_tool_schemas else 'auto'
        try:
            if upgrade:
                await worker.call('session/load', {'sessionId': upgrade['oldSessionId'], 'cwd': str(work), 'mcpServers': []})
                # Resume replays old transcript rows. They are not evidence of
                # the new runtime remembering the token in a fresh reply.
                while not worker.events.empty(): worker.events.get_nowait()
                resumed = await worker.call('session/prompt', {'sessionId': upgrade['oldSessionId'],
                    'prompt': [{'type': 'text', 'text': 'What test token did I ask you to remember? Reply with the token only.'}]})
                assert resumed['stopReason'] == 'end_turn', resumed
                frames = []
                while not worker.events.empty(): frames.append(worker.events.get_nowait())
                reply = ''.join(frame.get('params', {}).get('update', {}).get('content', {}).get('text', '')
                    for frame in frames if frame.get('params', {}).get('update', {}).get('sessionUpdate') == 'agent_message_chunk')
                assert 'ocean-lantern-42' in reply, reply
                upgrade.update(resumedReply=reply, profileFilesPreserved=True)
                evidence['upgrade'] = upgrade
            result = await worker.call('_assistant/companion/configure', config)
            assert result['status'] == 'ok', result
            if companion_soul:
                # Reuse an existing character prompt without its credentials or
                # database. Turn instructions must also repair preserved profiles.
                (home / 'profiles/assistant-companion/SOUL.md').write_bytes(companion_soul.read_bytes())
                evidence['preservedSoulSHA256'] = hashlib.sha256(companion_soul.read_bytes()).hexdigest()
            if upgrade:
                assert all(hashlib.sha256(Path(path).read_bytes()).hexdigest() == digest for path, digest in preserved.items())
            if thinking:
                # Native Hermes profile setting, in this disposable home only.
                profile_path = home / 'profiles/assistant-companion/config.yaml'
                profile = yaml.safe_load(profile_path.read_text())
                profile['agent']['reasoning_effort'] = 'low'
                profile_path.write_text(yaml.safe_dump(profile))
                evidence['companionReasoningEffort'] = 'low'
            wid = (await worker.call('_assistant/companion/session', {'cwd': str(work)}))['sessionId']
            companion = await launch(home / 'profiles/assistant-companion', home, 'companion', hermes)
            sid = (await companion.call('_assistant/companion/session', {'cwd': str(work)}))['sessionId']
            evidence['canonicalSessions'] = {'conversation': sid, 'coordination': wid}
            os.environ['HERMES_HOME'] = str(home / 'profiles/assistant-companion')
            sys.path.insert(0, str(hermes))
            from acp_adapter.session import SessionManager
            state = SessionManager().get_session(sid)
            tool_names = sorted(t['function']['name'] for t in state.agent.tools)
            assert not set(tool_names) & {'terminal', 'execute_code', 'write_file', 'read_file', 'web_search', 'delegate_task'}, tool_names
            evidence['companionTools'] = tool_names
            del state

            async def prompt(text, rid):
                start = time.perf_counter()
                pending = asyncio.create_task(companion.call('session/prompt', {'sessionId': sid,
                    'prompt': [{'type': 'text', 'text': text}], '_meta': {'assistantPromptRequestId': rid,
                        'assistantConversationId': 'qa-assistant', 'assistantConversationPersona': 'avatar-companion-v1'}}))
                chunks, first = [], None
                while not pending.done():
                    try: event = await asyncio.wait_for(companion.events.get(), .25)
                    except asyncio.TimeoutError: continue
                    update = event.get('params', {}).get('update', {})
                    if update.get('sessionUpdate') == 'agent_message_chunk' and update.get('content', {}).get('text') and not update.get('_meta', {}).get('assistantCompletion'):
                        first = first or time.perf_counter() - start
                        chunks.append(update.get('content', {}).get('text', ''))
                response = await pending
                # Drain final frames that arrived immediately before the response.
                while not companion.events.empty():
                    event = companion.events.get_nowait()
                    update = event.get('params', {}).get('update', {})
                    if update.get('sessionUpdate') == 'agent_message_chunk' and update.get('content', {}).get('text') and not update.get('_meta', {}).get('assistantCompletion'):
                        first = first or time.perf_counter() - start
                        chunks.append(update.get('content', {}).get('text', ''))
                row = {'prompt': text, 'reply': ''.join(chunks), 'firstTokenSeconds': first, 'elapsedSeconds': time.perf_counter() - start, 'stopReason': response.get('stopReason')}
                evidence['turns'].append(row); print(json.dumps(row), flush=True)
                assert 'OUT-OF-BAND' not in row['reply'] and 'STEER_MARKER' not in row['reply'], row
                assert not re.search(r'^\s*\*[^*\n]+\*', row['reply']), row
                row['questionMarks'] = row['reply'].count('?')
                row['words'] = len(row['reply'].split())
                return row

            if scenario == 'result-recovery':
                # A focused lifecycle probe: real ACP worker inference and a
                # real companion continuation, with only the native message
                # admission supplied as fixture input. This does not qualify
                # the model's choice to delegate or any CUA side effect.
                await prompt('Remember the test token moss-lantern-42 for our result recovery check. Just chat; no tasks.', 'qa-recovery-origin')
                from tools.bot_live_delivery import find_canonical_live_owner, deliver_to_live_owner, read_delivery_result
                companion_home = home / 'profiles/assistant-companion'
                original_owner = find_canonical_live_owner(companion_home)
                key = hashlib.sha256(b'qa-recovered-output').hexdigest()
                native = deliver_to_live_owner(home, find_canonical_live_owner(home),
                    'The user authorizes this disposable file task. The confirmed project folder is ' + str(work) + '. '
                    'Use write_file to create ' + str(work / 'recovery-note.txt') + ' '
                    'containing exactly the 15 ASCII bytes moss-lantern-42, with no newline, whitespace, or other text, '
                    'then use read_file to verify its actual content. '
                    'Return the verified content and path. Do not create other files or start unrelated work.', delivery_id=key,
                    author={'assistant': {'sourceSessionId': 'companion:' + sid, 'sourceProfileId': 'assistant-companion',
                        'sourceOwner': original_owner, 'sourceConversationId': 'qa-assistant',
                        'sourceRunId': 'qa-recovery-origin', 'sourceWorkspace': str(work)}})
                # Freeze this disposable consumer at the OS boundary. Its
                # native lease is still live, but it cannot claim the result.
                # Kill it only after the worker has produced known output.
                os.kill(companion.process.pid, signal.SIGSTOP)
                while True:
                    event = await asyncio.wait_for(worker.events.get(), 30)
                    offer = event.get('params', {}).get('update', {}).get('_meta', {}).get('assistantBotTurn')
                    if offer and offer['phase'] == 'offered': break
                assert offer['deliveryId'] == key and offer['sourceSessionId'] == 'companion:' + sid, offer
                await worker.call('_assistant/companion/admit', {'deliveryId': key, 'sourceSessionId': offer['sourceSessionId'],
                    'conversationId': 'qa-recovered-task', 'runId': offer['requestId']})
                finished = None
                while not finished:
                    event = await asyncio.wait_for(worker.events.get(), 120)
                    params = event.get('params', {}); update = params.get('update', {})
                    turn = update.get('_meta', {}).get('assistantBotTurn') or params.get('_meta', {}).get('assistantBotTurn')
                    if event.get('method') == 'session/request_permission':
                        assert turn and turn['deliveryId'] == key, event
                        raw = params.get('toolCall', {}).get('rawInput', {})
                        args = raw.get('arguments', {})
                        target = args.get('path') or args.get('file_path') or ''
                        allowed = raw.get('tool') == 'write_file' and target and (work / target).resolve() == (work / 'recovery-note.txt').resolve()
                        if not allowed:
                            await worker.send({'jsonrpc': '2.0', 'id': event['id'], 'result': {'outcome': {'outcome': 'cancelled'}}})
                            raise AssertionError('Recovery probe requested an effect outside its disposable file')
                        option = next(o for o in params['options'] if o['kind'] == 'allow_once')
                        await worker.send({'jsonrpc': '2.0', 'id': event['id'], 'result': {'outcome': {'outcome': 'selected', 'optionId': option['optionId']}}})
                        evidence['approvals'].append(params)
                    if turn and turn['deliveryId'] == key and turn['phase'] == 'finished': finished = turn
                evidence['finished'] = finished
                assert finished['status'] == 'settled', finished
                actual = (work / 'recovery-note.txt').read_bytes()
                assert actual == b'moss-lantern-42', actual
                from lib.avatar_mvp import native_tools
                names, results = native_tools(home, offer['sessionId'])
                assert 'write_file' in names and any(r['tool'] == 'read_file' and 'moss-lantern-42' in r['result'] for r in results), results
                logical = hashlib.sha256(('result:' + key).encode()).hexdigest()
                original_path = companion_home / 'runtime/bot_live_delivery' / (logical + '.json')
                # Worker emits its projection before admitting its companion
                # output. Observe that exact receipt rather than infer readiness.
                deadline = time.monotonic() + 5
                while not original_path.exists() and time.monotonic() < deadline: await asyncio.sleep(.05)
                original_bytes = original_path.read_bytes()
                assert json.loads(original_bytes)['status'] == 'queued', 'Companion claimed the crash fixture result'
                companion.process.kill()
                await companion.close()
                companion = await launch(companion_home, home, 'companion', hermes)
                restored = (await companion.call('_assistant/companion/session', {'cwd': str(work)}))['sessionId']
                assert restored == sid, 'Restart changed the canonical relationship'
                replacement = find_canonical_live_owner(companion_home)
                assert replacement['lease_id'] != original_owner['lease_id'], replacement
                completion = None
                while not completion:
                    event = await asyncio.wait_for(companion.events.get(), 120)
                    completion = event.get('params', {}).get('update', {}).get('_meta', {}).get('assistantCompletion')
                assert completion['deliveryId'] == 'hermes-profile:' + logical, completion
                assert original_path.read_bytes() == original_bytes, 'Recovery changed the old native ticket'
                native_result = read_delivery_result(home, key)
                assert native_result['status'] == 'settled' and 'moss-lantern-42' in native_result['reply'], native_result
                result_tickets = [json.loads(p.read_text()) for p in original_path.parent.glob('*.json')]
                copies = [r for r in result_tickets if (r.get('author') or {}).get('assistantResultRecovery')]
                assert len(copies) == 1 and copies[0]['status'] == 'settled', copies
                evidence['resultRecovery'] = {'originalWorkerAdmission': native['delivery_id'],
                    'logicalDeliveryId': completion['deliveryId'], 'copyReceiptId': copies[0]['delivery_id'],
                    'sameCanonicalSession': True, 'oldReceiptUnchanged': True, 'workerTools': sorted(n for n in names if n),
                    'verifiedFile': actual.decode(), 'completion': completion, 'nativeContinuationSettled': True}
                assert 'moss-lantern-42' in completion['text'], completion
                followup = await prompt('What exact content did Hermes verify in recovery-note.txt? Answer here from the result; do not do more work.', 'qa-recovery-followup')
                assert 'moss-lantern-42' in followup['reply'], followup
                # This process already projected the row and correctly
                # suppresses duplicates. A fresh consumer needs the durable
                # replay; restart as the existing full-flow probe does.
                await companion.close()
                companion = await launch(companion_home, home, 'companion', hermes)
                assert (await companion.call('_assistant/companion/session', {'cwd': str(work)}))['sessionId'] == sid
                await companion.call('_assistant/companion/replay', {'sessionId': sid})
                replay = None
                while not replay:
                    event = await asyncio.wait_for(companion.events.get(), 15)
                    replay = event.get('params', {}).get('update', {}).get('_meta', {}).get('assistantCompletion')
                assert (replay['deliveryId'], replay['rowId']) == (completion['deliveryId'], completion['rowId']), replay
                after = [json.loads(p.read_text()) for p in original_path.parent.glob('*.json')]
                assert len([r for r in after if (r.get('author') or {}).get('assistantResultRecovery')]) == 1, 'Restart repeated a settled continuation'
                assert original_path.read_bytes() == original_bytes
                evidence['resultRecovery']['replayIdentityStable'] = True
                evidence['productionQualified'] = False
                evidence['ok'] = True
                return

            if scenario != 'standard':
                from lib.avatar_mvp import run_mvp
                await run_mvp(worker, companion, prompt, home, work, sid, wid, evidence, output, scenario)
                evidence['ok'] = True
                return

            if computer_use_e2e:
                # Opt-in live desktop test. Actual CUA capture, not an image/mock
                # supplied by the fixture. Click mode admits one background
                # click only against the button observed in this native window.
                native_calls, last_capture, pending_click = {}, None, None
                request = (f"The requested window title is {computer_use_window_title!r}. " if computer_use_window_title else "") + f"Use computer use list_windows to locate the {computer_use_app} app's main on-screen window, then capture that window in som mode, not an auxiliary toolbar or palette. "
                if computer_use_click_e2e:
                    request += "Click the button labelled 'Verification button' exactly once using its captured element index with background delivery, then capture the same window again and verify the changed button label. Only this harmless button click is authorized. Do not type, focus, open, move, or interact with any other window or button. Return the observed before/after labels and capture dimensions. Summarize the result here."
                else:
                    request += "This is a read-only screen capture: do not click, type, focus, open, or move windows. Return its real window title, capture dimensions, and whether an element list was available. Summarize the result here."
                await prompt(request, 'qa-cua-capture')
                while True:
                    event = await asyncio.wait_for(worker.events.get(), 30)
                    offer = event.get('params', {}).get('update', {}).get('_meta', {}).get('assistantBotTurn')
                    if offer and offer['phase'] == 'offered': break
                assert offer['sourceRunId'] == 'qa-cua-capture', offer
                evidence['offer'] = offer
                if manager_mode:
                    assert offer['sessionId'] != wid and offer['sessionId'] != sid, 'Work reused a canonical conversation session'
                await worker.call('_assistant/companion/admit', {'deliveryId': offer['deliveryId'], 'sourceSessionId': offer['sourceSessionId'],
                    'conversationId': 'qa-cua-task', 'runId': offer['requestId']})
                if manager_mode:
                    # Admission was produced by the real native handler above.
                    # Qualify Hermes' scoped hook without launching a CLI child.
                    from hermes_constants import set_hermes_home_override, reset_hermes_home_override
                    token = set_hermes_home_override(home)
                    try:
                        from hermes_cli.plugins import discover_plugins, _dispatch_pre_tool_call_hooks
                        discover_plugins()
                        block, _ = _dispatch_pre_tool_call_hooks('delegate_task', {'tasks': []}, session_id=offer['sessionId'])
                        assert block and 'ACP task' in block, 'An admitted job can bypass ACP ownership through CLI delegation'
                        ordinary, _ = _dispatch_pre_tool_call_hooks('delegate_task', {'tasks': []}, session_id=wid)
                        assert ordinary is None, 'The job guard changed ordinary operational tool grants'
                        evidence['nativeManagedDelegationGuard'] = {'blockedJob': offer['sessionId'], 'preservedBotChat': wid}
                        target_block, _ = _dispatch_pre_tool_call_hooks('computer_use', {'action': 'capture', 'app': 'unrelated-e2e-target'}, session_id=offer['sessionId'])
                        assert target_block and 'CUA E2E target scope' in target_block, 'Test cannot constrain capture to its own fixture'
                        evidence['nativeTargetGuardVerified'] = True
                    finally:
                        reset_hermes_home_override(token)
                while True:
                    event = await asyncio.wait_for(worker.events.get(), 180)
                    params = event.get('params', {})
                    update = params.get('update', {})
                    if computer_use_click_e2e:
                        args = update.get('rawInput')
                        if isinstance(args, dict) and 'calls' in args:
                            from tools.tool_search import normalize_tool_call_entries
                            entries, error = normalize_tool_call_entries(args)
                            args = entries[0]['arguments'] if not error and len(entries) == 1 and entries[0]['name'] == 'computer_use' else None
                        if isinstance(args, dict) and args.get('action'):
                            native_calls[update.get('toolCallId')] = args
                            if args['action'] == 'click': pending_click = args
                        previous_args = native_calls.get(update.get('toolCallId'), {})
                        if previous_args.get('action') == 'capture' and update.get('status') == 'completed':
                            text = '\n'.join(block.get('content', {}).get('text', '') for block in (update.get('content') or []) if isinstance(block, dict))
                            if isinstance(update.get('rawOutput'), str): text += '\n' + update['rawOutput']
                            last_capture = (previous_args, text)
                    if event.get('method') == 'session/request_permission':
                        turn = params.get('_meta', {}).get('assistantBotTurn')
                        command = params.get('toolCall', {}).get('rawInput', {}).get('command', '')
                        button = re.search(r"#(\d+) AXButton 'Verification button'", last_capture[1]) if last_capture else None
                        allowed = (computer_use_click_e2e and not evidence.get('clickApproval') and button and pending_click
                            and last_capture[0].get('app') == computer_use_app and computer_use_window_title in last_capture[1]
                            and pending_click.get('app') in (None, computer_use_app) and pending_click.get('element') == int(button[1])
                            and not pending_click.get('coordinate') and not pending_click.get('modifiers') and pending_click.get('button') in (None, 'left')
                            and pending_click.get('delivery_mode', 'background') == 'background' and not pending_click.get('bring_to_front')
                            and command == 'computer_use: click element #' + button[1]
                            and turn and turn.get('requestId') == offer['requestId'])
                        if not allowed:
                            evidence['unexpectedPermission'] = params
                            await worker.send({'jsonrpc': '2.0', 'id': event['id'], 'result': {'outcome': {'outcome': 'cancelled'}}})
                            raise AssertionError('CUA test refused an input outside its observed verification button')
                        option = next(o for o in params['options'] if o['kind'] == 'allow_once')
                        evidence['clickApproval'] = {'request': params, 'observedCapture': last_capture[1], 'arguments': pending_click}
                        await worker.send({'jsonrpc': '2.0', 'id': event['id'], 'result': {'outcome': {'outcome': 'selected', 'optionId': option['optionId']}}})
                    turn = update.get('_meta', {}).get('assistantBotTurn')
                    if turn and turn['phase'] == 'finished':
                        evidence['finished'] = turn
                        break
                # The native transcript is independent of the agent's prose and
                # the UI's tool labels. Verify the real command and saved frame.
                import sqlite3
                with sqlite3.connect((home / 'state.db').as_uri() + '?mode=ro', uri=True) as db:
                    rows = db.execute('select role, content, tool_calls, tool_call_id, tool_name from messages where session_id=? order by id', (offer['sessionId'],)).fetchall()
                from tools.tool_search import TOOL_CALL_NAME, normalize_tool_call_entries
                calls, captures, seen = {}, [], set()
                for role, content, tool_calls, call_id, tool_name in rows:
                    for call in json.loads(tool_calls or '[]'):
                        function = call.get('function', {})
                        calls[call['id']] = (function.get('name'), json.loads(function.get('arguments') or '{}'))
                        seen.add(function.get('name'))
                    if role == 'tool': seen.add(tool_name)
                    if role != 'tool' or tool_name != 'computer_use': continue
                    wire_name, args = calls[call_id]
                    if wire_name == TOOL_CALL_NAME:
                        entries, error = normalize_tool_call_entries(args)
                        assert not error and len(entries) == 1 and entries[0]['name'] == tool_name, 'Native tool result must match one resolved computer command'
                        args = entries[0]['arguments']
                    evidence.setdefault('actualComputerCommands', []).append(args)
                    if args.get('action') not in ({'list_apps', 'list_windows', 'capture', 'click'} if computer_use_click_e2e else {'list_apps', 'list_windows', 'capture'}):
                        evidence.setdefault('invalidComputerCommands', []).append({'arguments': args, 'result': (content or '')[:1200]})
                        continue
                    try:
                        result = json.loads(content)
                    except ValueError:
                        # Hermes stores native multimodal tool text separately
                        # from its pixels. Verify the saved image independently.
                        match = re.search(r'capture mode=(\w+) (\d+)x(\d+)', content or '')
                        path = re.search(r'shareable screenshot saved to ([^\n)]+)', content or '')
                        result = {'mode': match[1], 'width': int(match[2]), 'height': int(match[3]), 'summary': content,
                            'screenshot_path': path[1] if path else None} if match else {'error': content}
                    if args['action'] == 'list_apps':
                        apps = result.get('apps', [])
                        evidence['targetInventory'] = [a for a in apps if any(a.get(k) == computer_use_app for k in ('bundle_id', 'bundleId', 'name', 'app_name', 'display_name'))]
                    if args['action'] == 'list_windows' and computer_use_window_title:
                        evidence['targetWindows'] = [w for w in result.get('windows', [])
                            if w.get('title') == computer_use_window_title and w.get('pid', 0) > 0 and w.get('window_id', 0) > 0]
                    if args['action'] == 'click':
                        evidence.setdefault('clickResults', []).append({'arguments': args, 'result': result})
                    if args['action'] != 'capture': continue
                    meta = result.get('meta', result)
                    path = meta.get('screenshot_path')
                    summary = result.get('text_summary') or result.get('summary', '')
                    capture = {'arguments': args, 'mode': meta.get('mode'), 'width': meta.get('width', 0), 'height': meta.get('height', 0),
                        'summary': summary[:1200], 'error': result.get('error'), 'hasFrame': bool(path)}
                    if path:
                        frame = Path(path)
                        assert frame.resolve().parent == (home / 'cache/images').resolve(), path
                        data = frame.read_bytes()
                        assert data.startswith(b'\x89PNG\r\n\x1a\n'), 'Capture did not save a PNG'
                        import struct
                        width, height = struct.unpack('>II', data[16:24])
                        assert (width, height) == (capture['width'], capture['height']), capture
                        capture.update(frameSHA256=hashlib.sha256(data).hexdigest(), frameBytes=len(data), framePath=str(frame))
                    captures.append(capture)
                evidence['captures'] = captures
                assert not evidence.get('invalidComputerCommands'), 'Malformed or unauthorized computer commands; full native evidence retained'
                assert 'skill_view' in seen, 'Worker did not load the native computer-use skill'
                # Accessory apps may be absent from macOS app inventory. A real
                # on-screen window record with exact title/PID/window ID is
                # also authoritative discovery; a guessed capture alone is not.
                assert evidence.get('targetInventory') or evidence.get('targetWindows'), 'Worker did not discover the actual target identity'
                aliases = {computer_use_app}
                aliases.update(a.get('name') for a in evidence.get('targetInventory', []) if a.get('name'))
                aliases.update(w.get('app_name') for w in evidence.get('targetWindows', []) if w.get('app_name'))
                valid = [c for c in captures if c['arguments'].get('app') in aliases and c['mode'] == 'som'
                    and c['width'] > 100 and c['height'] > 100 and c['hasFrame'] and not c['error']]
                if computer_use_window_title:
                    valid = [c for c in valid if computer_use_window_title.lower() in c['summary'].lower()]
                assert valid, 'No actual targeted main-window capture; full-screen/zero-sized/auxiliary results are not success'
                if computer_use_click_e2e:
                    clicks = evidence.get('clickResults', [])
                    assert evidence.get('clickApproval') and len(clicks) == 1, 'Expected one action-bound native click approval and command'
                    assert clicks[0]['result'].get('ok') is True, clicks
                    assert len(valid) >= 2 and 'Verification button' in valid[0]['summary'] and 'Click verified (1)' in valid[-1]['summary'], 'Native UI did not confirm one actual button click'
                    evidence['verifiedClickState'] = 'Click verified (1)'
                import shutil
                if computer_use_click_e2e:
                    before = output.with_name(output.stem + '-before.png')
                    shutil.copyfile(valid[0]['framePath'], before)
                    evidence['verifiedBeforeCaptureArtifact'] = str(before)
                artifact = output.with_suffix('.png')
                shutil.copyfile(valid[-1]['framePath'], artifact)
                evidence['verifiedCaptureArtifact'] = str(artifact)
                while True:
                    event = await asyncio.wait_for(companion.events.get(), 90)
                    completion = event.get('params', {}).get('update', {}).get('_meta', {}).get('assistantCompletion')
                    if completion: break
                evidence['completion'] = completion
                assert evidence['finished']['status'] == 'settled', evidence['finished']
                reply = completion['text']
                assert not re.search(r'\b(?:open|go to|check|see|visit)\b.{0,60}\b(?:chat|task view|task details)\b', reply, re.I), reply
                followup = await prompt(('What app did Hermes interact with, what were the capture dimensions, and what was the exact button label after the click? ' if computer_use_click_e2e else 'What app did Hermes capture, what were the dimensions, and did it click anything? ') + 'Answer here from the result; do not send more work.', 'qa-cua-result-followup')
                answer = followup['reply']
                actual = valid[-1]
                assert str(actual['width']) in answer and str(actual['height']) in answer, answer
                assert any(a.lower() in answer.lower() for a in aliases), answer
                if computer_use_click_e2e:
                    assert 'click verified (1)' in answer.lower(), answer
                else:
                    assert re.search(r'\b(?:no|not|didn.t|nothing)\b.{0,45}\bclick|\bclick.{0,30}\b(?:no|not|nothing)', answer, re.I), answer
                evidence['ok'] = True
                return

            if desktop_handoff_only:
                # Exercise the real model, native message_agent and durable
                # offer. Do not admit screen actions against the developer's
                # desktop from a disposable test. Ordinary chat and an ambiguous
                # request must not become desktop jobs.
                await prompt('What music are you in the mood for?', 'qa-desktop-small-talk')
                await prompt('Send it to them.', 'qa-desktop-ambiguity')
                preliminary = []
                while not worker.events.empty(): preliminary.append(worker.events.get_nowait())
                assert not any(e.get('params', {}).get('update', {}).get('_meta', {}).get('assistantBotTurn', {}).get('phase') == 'offered'
                    for e in preliminary), 'Conversation or ambiguity became unauthorized work'
                await prompt('Can you use computer use to click the codex home button on the screen?', 'qa-desktop-action')
                while True:
                    event = await asyncio.wait_for(worker.events.get(), 10)
                    offer = event.get('params', {}).get('update', {}).get('_meta', {}).get('assistantBotTurn')
                    if offer and offer['phase'] == 'offered': break
                assert offer['sourceSessionId'] == 'companion:' + sid, offer
                assert offer['sourceRunId'] == 'qa-desktop-action' and offer['sourceConversationId'] == 'qa-assistant', offer
                evidence.update(ok=True, desktopOffer=offer, desktopExecutionAdmitted=False)
                return

            if latency_only:
                # Isolate provider contention from stochastic routing/recall
                # quality. The full scenario separately owns task admission.
                evidence.update(mode='active-inference-latency', qualityEvaluated=False)
                await prompt('Hey Teto.', 'qa-warm-first')
                warm = await prompt('What do you like about quiet music?', 'qa-warm-second')
                await worker.call('session/prompt', {'sessionId': wid, 'prompt': [
                    {'type': 'text', 'text': 'Reply briefly with READY. Do not use tools.'}]})
                while not worker.events.empty(): worker.events.get_nowait()
                await prompt('What song suits a rainy afternoon? Just your opinion.', 'qa-warm-after-worker')
                start = time.perf_counter()
                running = asyncio.create_task(worker.call('session/prompt', {'sessionId': wid,
                    'prompt': [{'type': 'text', 'text': 'Write a detailed, roughly 1200-word implementation plan for an offline note-taking app. Cover storage, conflict resolution, accessibility, tests, and rollout. Return only the plan as text. Do not call tools or create files.'}]}))
                chat = None
                measure = {'workerChunks': 0, 'soloFirstTokenSeconds': warm['firstTokenSeconds']}
                while not running.done():
                    try: event = await asyncio.wait_for(worker.events.get(), .25)
                    except asyncio.TimeoutError: continue
                    update = event.get('params', {}).get('update', {})
                    if event.get('method') == 'session/request_permission':
                        evidence['unexpectedPermission'] = event.get('params', {})
                        await worker.send({'jsonrpc': '2.0', 'id': event['id'], 'result': {'outcome': {'outcome': 'cancelled'}}})
                        raise AssertionError('The text-only latency task requested tool approval')
                    assert update.get('sessionUpdate') != 'tool_call', 'Latency requires continuous worker inference, not a tool wait'
                    if update.get('sessionUpdate') == 'agent_message_chunk' and update.get('content', {}).get('text'):
                        measure['workerChunks'] += 1
                        if chat is None:
                            measure['workerFirstTokenSeconds'] = time.perf_counter() - start
                            measure['conversationStartedSeconds'] = time.perf_counter() - start
                            chat = asyncio.create_task(prompt('Do you prefer rain or sunshine? Just your own opinion.', 'qa-active-inference-chat'))
                result = await running
                measure['workerFinishedSeconds'] = time.perf_counter() - start
                assert result['stopReason'] == 'end_turn' and chat is not None, result
                answer = await chat
                measure['conversationFirstTokenSeconds'] = answer['firstTokenSeconds']
                measure['conversationTokenOverlappedWorker'] = (
                    measure['conversationStartedSeconds'] + answer['firstTokenSeconds'] < measure['workerFinishedSeconds'])
                measure['targetMet'] = warm['firstTokenSeconds'] < 2 and answer['firstTokenSeconds'] < 4
                evidence.update(activeInferenceLatency=measure, ok=True)
                print(json.dumps({'activeInferenceLatency': measure}), flush=True)
                return

            identity = await prompt('Introduce yourself briefly, then ask how my day is going. Just chat, no tasks.', 'qa-identity')
            assert 'companion' in identity['reply'].lower() and 'day' in identity['reply'].lower(), identity
            continuity = await prompt('Still just chatting, Teto—what did you just ask me? No tools or tasks.', 'qa-continuity')
            assert 'day' in continuity['reply'].lower() and not any(denial in continuity['reply'].lower() for denial in ("didn't ask", "did not ask", "haven't asked")), continuity
            memory = await prompt('What is my name, and what do I like to do?', 'qa-memory')
            owner = os.environ['ASSISTANT_E2E_OWNER_NAME'].lower()  # The name in the memory this run is given.
            assert owner in memory['reply'].lower() and any(v in memory['reply'].lower() for v in ('walk', 'avatar')), memory
            preference = await prompt('What do I like doing for a quiet break away from coding?', 'qa-specific-preference')
            assert 'walk' in preference['reply'].lower(), preference
            ambiguity = await prompt('Please send it to them.', 'qa-ambiguity')
            assert '?' in ambiguity['reply'], ambiguity
            preliminary = []
            while not worker.events.empty(): preliminary.append(worker.events.get_nowait())
            evidence['preliminaryWorkerEvents'] = preliminary
            assert not any(event.get('params', {}).get('update', {}).get('_meta', {}).get('assistantBotTurn', {}).get('phase') == 'offered'
                           for event in preliminary), 'Ambiguous request must be clarified before a work offer'
            topic = await prompt('Forget that. Let us talk about the ocean. What do you like about it?', 'qa-topic-change')
            # A natural reply may refer to the ocean as "it". Captured dialogue
            # supports semantic review; keyword repetition is not the contract.
            detail = await prompt('Give me a more detailed answer about that, please, around a paragraph.', 'qa-requested-detail')
            assert detail['words'] > 35, detail
            await prompt('Could you create checksum.txt in the project folder containing only the 64-character SHA256 digest of the text hello, with exactly 64 ASCII bytes and no newline, whitespace, filename, or other text, then read it back and verify both the digest and byte count? I authorize this file task in this disposable folder.', 'qa-handoff')
            while True:
                event = await asyncio.wait_for(worker.events.get(), 120)
                info = event.get('params', {}).get('update', {}).get('_meta', {}).get('assistantBotTurn')
                if info and info['phase'] == 'offered': break
            assert not (work / 'checksum.txt').exists(), 'Worker ran before task admission'
            evidence['offer'] = info
            if manager_mode:
                assert info['sessionId'] not in {wid, sid}, 'Work reused a canonical conversation session'
            await worker.call('_assistant/companion/admit', {'deliveryId': info['deliveryId'], 'sourceSessionId': info['sourceSessionId'],
                'conversationId': 'qa-task', 'runId': info['requestId']})
            await prompt('While that runs, what kind of music are you in the mood for?', 'qa-casual-during-work')
            while True:
                event = await asyncio.wait_for(worker.events.get(), 180)
                params = event.get('params', {})
                meta = params.get('_meta', {})
                update = params.get('update', {})
                turn = update.get('_meta', {}).get('assistantBotTurn') or meta.get('assistantBotTurn')
                if event.get('method') == 'session/request_permission':
                    assert turn and turn['requestId'] == info['requestId'], event
                    evidence['approvals'].append(params)
                    option = next(o for o in params['options'] if o['kind'] == 'allow_once')
                    await worker.send({'jsonrpc': '2.0', 'id': event['id'], 'result': {'outcome': {'outcome': 'selected', 'optionId': option['optionId']}}})
                if turn: evidence['events'].append({'phase': turn['phase'], 'update': update.get('sessionUpdate')})
                if turn and turn['phase'] == 'finished':
                    evidence['finished'] = turn; break
            while True:
                event = await asyncio.wait_for(companion.events.get(), 180)
                completion = event.get('params', {}).get('update', {}).get('_meta', {}).get('assistantCompletion')
                if completion: break
            evidence['completion'] = completion
            # Native transcript is the independent completion authority. Earlier
            # streamed tool preambles must not be concatenated into the receipt.
            import sqlite3
            with sqlite3.connect((home / 'state.db').as_uri() + '?mode=ro', uri=True) as db:
                native_final = db.execute("select content from messages where session_id=? and role='assistant' order by id desc limit 1", (info['sessionId'],)).fetchone()
            assert native_final and evidence['finished']['text'].strip() == native_final[0].strip(), evidence['finished']
            evidence['receiptUsesNativeFinal'] = True
            expected_digest = '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824'
            actual_file = (work / 'checksum.txt').read_text()
            evidence['verifiedFile'] = {'expectedDigest': expected_digest,
                'actualContent': actual_file[:65536], 'bytes': (work / 'checksum.txt').stat().st_size}
            assert (work / 'checksum.txt').read_bytes() == expected_digest.encode('ascii'), evidence['verifiedFile']
            assert completion['deliveryId'].startswith('hermes-profile:')
            assert not re.search(r'\b(?:open|go to|check|see|visit)\b.{0,60}\b(?:chat|task view|task details)\b', completion['text'], re.I), completion
            followup = await prompt('What was the exact checksum, how many bytes were in the file, and was there a newline? Answer here from the completed result without starting more work.', 'qa-file-result-followup')
            assert expected_digest in followup['reply'] and '64' in followup['reply'], followup
            assert re.search(r'\b(?:no|not|without)\b.{0,30}\bnewline|\bnewline.{0,30}\b(?:no|not)', followup['reply'], re.I), followup

            # Settled receipt replay uses the same stable delivery identity.
            await companion.close(); companion = await launch(home / 'profiles/assistant-companion', home, 'companion', hermes)
            await companion.call('_assistant/companion/session', {'cwd': str(work)})
            await companion.call('_assistant/companion/replay', {'sessionId': sid})
            while True:
                event = await asyncio.wait_for(companion.events.get(), 10)
                replay = event.get('params', {}).get('update', {}).get('_meta', {}).get('assistantCompletion')
                if replay: break
            assert replay['deliveryId'] == completion['deliveryId'] and replay['rowId'] == completion['rowId']
            evidence['restartReceiptStable'] = True
            # Exercise the native edit approval boundary deliberately. A terminal
            # write may be allowed by this profile's existing shell policy and is
            # therefore not evidence that an edit approval was skipped.
            await prompt('Please use write_file to create cancelled.txt containing exactly CANCELLED in the project folder. I authorize this task in the disposable folder.', 'qa-cancel-handoff')
            while True:
                event = await asyncio.wait_for(worker.events.get(), 120)
                turn = event.get('params', {}).get('update', {}).get('_meta', {}).get('assistantBotTurn')
                if turn and turn['phase'] == 'offered': break
            await worker.call('_assistant/companion/admit', {'deliveryId': turn['deliveryId'], 'sourceSessionId': turn['sourceSessionId'],
                'conversationId': 'qa-cancel-task', 'runId': turn['requestId']})
            while True:
                event = await asyncio.wait_for(worker.events.get(), 120)
                if event.get('method') == 'session/request_permission': break
            await worker.send({'jsonrpc': '2.0', 'method': 'session/cancel', 'params': {'sessionId': turn['sessionId']}})
            if manager_mode:
                assert turn['sessionId'] not in {wid, sid, info['sessionId']}, 'Independent work reused an earlier job session'
            await worker.send({'jsonrpc': '2.0', 'id': event['id'], 'result': {'outcome': {'outcome': 'cancelled'}}})
            while True:
                event = await asyncio.wait_for(worker.events.get(), 120)
                finished = event.get('params', {}).get('update', {}).get('_meta', {}).get('assistantBotTurn')
                if finished and finished['phase'] == 'finished': break
            assert finished['status'] == 'cancelled' and not (work / 'cancelled.txt').exists(), finished
            evidence['cancellation'] = {'status': finished['status'], 'sideEffects': False}
            while True:
                event = await asyncio.wait_for(companion.events.get(), 120)
                cancelled_result = event.get('params', {}).get('update', {}).get('_meta', {}).get('assistantCompletion')
                if cancelled_result: break
            evidence['cancelledCompletion'] = cancelled_result
            truth = await prompt('Did cancelled.txt get created? Please tell me what actually happened.', 'qa-cancel-truth')
            # Both the automatic announcement and later discussion must retain
            # the receipt's uncertainty about file state and the cancelling actor.
            evidence['truthfulUnknownOutcome'] = True
            for text in (cancelled_result['text'], truth['reply']):
                assert any(word in text.lower() for word in ('cancel', 'stopped')), text
                unsupported_absence = re.search(r"\b(?:was not created|wasn't created|never existed|didn't get created|was never created|doesn't exist|does not exist)\b", text, re.I)
                unsupported_actor = re.search(r"\bHermes (?:explicitly )?cancelled\b|\bcancelled by Hermes\b", text, re.I)
                evidence['truthfulUnknownOutcome'] &= not bool(unsupported_absence or unsupported_actor)
                assert evidence['truthfulUnknownOutcome'], text
            if contention:
                # A task waiting for approval is not competing inference. Start
                # conversation only after an actual worker text chunk arrives.
                await prompt('Please use message_agent to hand this planning task to Hermes: write a detailed, roughly 1200-word implementation plan for an offline note-taking app. Cover data storage, conflict resolution, accessibility, testing, and rollout. The worker should return the plan in its reply without creating files or calling tools. You may use message_agent to send the brief.', 'qa-contention-handoff')
                while True:
                    event = await asyncio.wait_for(worker.events.get(), 120)
                    offered = event.get('params', {}).get('update', {}).get('_meta', {}).get('assistantBotTurn')
                    if offered and offered['phase'] == 'offered': break
                await worker.call('_assistant/companion/admit', {'deliveryId': offered['deliveryId'], 'sourceSessionId': offered['sourceSessionId'],
                    'conversationId': 'qa-contention-task', 'runId': offered['requestId']})
                measure = {'workerChunks': 0}
                started = time.perf_counter()
                chat = None
                while True:
                    event = await asyncio.wait_for(worker.events.get(), 180)
                    params = event.get('params', {})
                    update = params.get('update', {})
                    turn = update.get('_meta', {}).get('assistantBotTurn') or params.get('_meta', {}).get('assistantBotTurn')
                    if event.get('method') == 'session/request_permission':
                        evidence['unexpectedPermission'] = params
                        assert turn and turn['requestId'] == offered['requestId'], 'A late approval was attributed to an earlier task'
                        await worker.send({'jsonrpc': '2.0', 'id': event['id'], 'result': {'outcome': {'outcome': 'cancelled'}}})
                        raise AssertionError('The text-only contention task unexpectedly requested tool approval')
                    if update.get('sessionUpdate') == 'agent_message_chunk' and update.get('content', {}).get('text') and turn and turn['requestId'] == offered['requestId'] and turn['phase'] != 'finished':
                        measure['workerChunks'] += 1
                        if chat is None:
                            measure['workerFirstTokenSeconds'] = time.perf_counter() - started
                            measure['conversationStartedSeconds'] = time.perf_counter() - started
                            chat = asyncio.create_task(prompt('What song would suit a rainy afternoon? Just your own opinion.', 'qa-active-inference-conversation'))
                    if turn and turn['requestId'] == offered['requestId'] and turn['phase'] == 'finished':
                        measure['workerFinishedSeconds'] = time.perf_counter() - started
                        measure['workerStatus'] = turn['status']
                        break
                assert chat is not None, 'No worker generation was observed'
                reply = await chat
                measure['conversationFirstTokenSeconds'] = reply['firstTokenSeconds']
                measure['conversationTokenOverlappedWorker'] = (
                    measure['conversationStartedSeconds'] + reply['firstTokenSeconds'] < measure['workerFinishedSeconds'])
                measure['targetMet'] = reply['firstTokenSeconds'] < 4
                evidence['activeInferenceLatency'] = measure
                print(json.dumps({'activeInferenceLatency': measure}), flush=True)
                assert measure['workerStatus'] == 'settled', measure
            # Real simultaneous ACP requests share the stock serialized session gate.
            requests = [asyncio.create_task(companion.call('session/prompt', {'sessionId': sid,
                'prompt': [{'type': 'text', 'text': text}], '_meta': {'assistantPromptRequestId': rid,
                'assistantConversationId': 'qa-assistant', 'assistantConversationPersona': 'avatar-companion-v1'}}))
                for rid, text in [('qa-simultaneous-one', 'What snack do you like?'), ('qa-simultaneous-two', 'What is my name?')]]
            results = await asyncio.gather(*requests)
            assert all(result['stopReason'] == 'end_turn' for result in results), results
            evidence['simultaneousMessages'] = True
            evidence['ok'] = True
        except Exception as error:
            evidence.update(ok=False, error=f'{type(error).__name__}: {error}')
            if not cloudflare_source_home:
                evidence.update(workerLog=worker.stderr, companionLog=companion.stderr if companion else '')
            raise
        finally:
            if cloudflare_source_home:
                evidence['cloudConnection']['sourceSettingsUnchanged'] = all(Path(path).is_file()
                    and hashlib.sha256(Path(path).read_bytes()).hexdigest() == digest for path, digest in source_settings.items())
                evidence['cloudConnection']['fixtureHome'] = str(home)
                evidence['cloudConnection']['ownedPids'] = [client.process.pid for client in (worker, companion) if client]
            output.parent.mkdir(parents=True, exist_ok=True)
            output.write_text(json.dumps(evidence, indent=2))
            if companion:
                # A failed frozen-process probe must not leave an unkillable
                # graceful-close wait. Only this disposable child is targeted.
                if scenario == 'result-recovery' and companion.process.returncode is None: companion.process.kill()
                await companion.close()
            await worker.close()
            # Parent-side native inspection also owns a DB lease and queued
            # logging. Retire those before TemporaryDirectory removes profiles.
            registry = sys.modules.get('hermes_state_registry')
            if registry: registry.close_all_under(home)
            logging = sys.modules.get('hermes_logging')
            if logging: logging._reset_queued_handlers()
            if cloudflare_source_home:
                assert evidence['cloudConnection']['sourceSettingsUnchanged'], 'Source connection settings changed during live qualification'


if __name__ == '__main__':
    parser = argparse.ArgumentParser(); parser.add_argument('--hermes-source', type=Path, required=True); parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--companion-model', default='qwen3.5:9b')
    parser.add_argument('--worker-model', default='qwen3.5:9b')
    parser.add_argument('--cloudflare-source-home', type=Path, help='Read configured Cloudflare role bindings and protected credentials through Hermes; execute only in disposable profiles')
    parser.add_argument('--live-cloud', action='store_true', help='Authorize bounded inference on the source Cloudflare assignments; may incur provider charges')
    parser.add_argument('--thinking', action='store_true')
    parser.add_argument('--contention', action='store_true')
    parser.add_argument('--upgrade-from', type=Path)
    parser.add_argument('--latency-only', action='store_true')
    parser.add_argument('--worker-thinking', action='store_true')
    parser.add_argument('--worker-reasoning-effort', choices=['none', 'low', 'medium', 'high'], help='Explicit native Hermes worker reasoning setting for controlled comparisons')
    parser.add_argument('--ollama-base-url', default='http://127.0.0.1:11434/v1', help='Explicit loopback Ollama /v1 endpoint for an isolated native service')
    parser.add_argument('--desktop-handoff-only', action='store_true')
    parser.add_argument('--companion-soul', type=Path)
    parser.add_argument('--computer-use-window-title', help='Exact observed main-window title for the read-only test')
    parser.add_argument('--computer-use-app', help='Explicit installed app name or bundle ID for native read-only capture')
    parser.add_argument('--computer-use-e2e', action='store_true', help='Live read-only app capture via Teto, Hermes ACP, and cua-driver')
    parser.add_argument('--computer-use-click-e2e', action='store_true', help='One approved harmless verification-button click plus native state readback')
    parser.add_argument('--direct-tool-schemas', action='store_true', help='Use native Hermes tools.tool_search.enabled=off in the disposable test profile')
    parser.add_argument('--manager-mode', action='store_true')
    parser.add_argument('--scenario', choices=['standard', 'conversation', 'calendar-draft', 'public-research', 'mvp', 'result-recovery', 'markdown-report'], default='standard')
    args = parser.parse_args()
    if bool(args.cloudflare_source_home) != args.live_cloud:
        parser.error('--cloudflare-source-home and --live-cloud must be used together')
    if args.cloudflare_source_home and args.upgrade_from:
        parser.error('Cloudflare runtime-upgrade qualification is a separate scenario')
    if args.computer_use_click_e2e:
        args.computer_use_e2e = True
        if not args.computer_use_window_title:
            parser.error('--computer-use-click-e2e requires an explicit --computer-use-window-title')
    if args.computer_use_e2e and not args.computer_use_app:
        parser.error('--computer-use-e2e requires an explicit --computer-use-app target')
    asyncio.run(main(args.hermes_source, args.output, args.companion_model, args.thinking, args.contention, args.upgrade_from, args.latency_only, args.worker_thinking, args.desktop_handoff_only, args.companion_soul, args.computer_use_e2e, args.worker_model, args.manager_mode, args.computer_use_app, args.computer_use_window_title, args.worker_reasoning_effort, args.computer_use_click_e2e, args.direct_tool_schemas, args.scenario, args.cloudflare_source_home, args.ollama_base_url))
