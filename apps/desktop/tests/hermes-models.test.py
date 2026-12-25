"""Real Hermes disposable-home contracts: provider ownership and role migration.

No live API credential or model inference is used. Transport qualification lives
in the opt-in native team scenario, not in these management contracts.
"""
import asyncio
import importlib
import json
import os
import socket
import subprocess
from pathlib import Path
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

source = os.environ.get('ASSISTANT_TEST_HERMES_SOURCE')
sys.path.insert(0, str(Path(__file__).parents[1] / 'src-tauri/src'))
if source:
    sys.path.insert(0, source)

@unittest.skipUnless(source, 'Set ASSISTANT_TEST_HERMES_SOURCE to the installed Hermes source')
class ModelContracts(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='assistant-model-contract-'); self.addCleanup(self.temp.cleanup)
        self.home = Path(self.temp.name) / 'hermes'; self.home.mkdir()
        names = ('HERMES_HOME', 'ASSISTANT_HERMES_ROOT', 'HERMES_KANBAN_HOME', 'HERMES_PROFILE', 'HERMES_INFERENCE_PROVIDER', 'OPENAI_API_KEY')
        self.env = {key: os.environ.get(key) for key in names}; self.addCleanup(self.restore)
        for key in names: os.environ.pop(key, None)
        for key in ('HERMES_HOME', 'ASSISTANT_HERMES_ROOT', 'HERMES_KANBAN_HOME'): os.environ[key] = str(self.home)
        (self.home / 'config.yaml').write_text('model:\n  provider: ollama\n  default: qwen3.5:0.8b\n  base_url: http://127.0.0.1:11434/v1\nplatform_toolsets:\n  acp: [terminal, file, memory]\nsecurity:\n  approval_policy: preserve\n')
        (self.home / 'SOUL.md').write_text('User owned operational identity.\n')
        import hermes_companion, hermes_logging, hermes_models, hermes_team
        import httpx
        from hermes_cli import inventory as native_inventory, model_catalog as native_catalog, models as native_models
        def block_network(*_args, **_kwargs):
            raise OSError('Network access disabled in contract tests')
        self.enterContext(patch.object(socket, 'create_connection', side_effect=block_network))
        self.enterContext(patch.object(httpx.Client, 'send', side_effect=block_network))
        self.enterContext(patch.object(httpx.AsyncClient, 'send', side_effect=block_network))
        self.enterContext(patch.object(native_inventory, '_prewarm_pricing_async', lambda *_a, **_kw: None))
        self.enterContext(patch.object(native_catalog, '_spawn_catalog_swr_refresh', lambda *_a, **_kw: None))
        self.enterContext(patch.object(native_models, '_spawn_swr_refresh', lambda *_a, **_kw: None))
        self.addCleanup(hermes_logging._reset_queued_handlers)
        self.companion, self.models, self.team = hermes_companion, hermes_models, hermes_team
        self.config = {'version': 1, 'enabled': True, 'companionModel': 'qwen3.5:0.8b', 'workerModel': 'qwen3.5:4b', 'checkIns': {'enabled': False}}
        self.assertEqual(self.companion.configure_profiles(self.config, self.companion.COMPANION_PERSONA)['status'], 'ok')

    def test_sync_router_preserves_non_model_endpoints_and_other_profiles(self):
        from hermes_cli.config import read_user_config_raw, save_config
        from hermes_cli.web_server_profiles import _config_profile_scope
        from hermes_local_runtime import sync_llamacpp_loopback_ports
        live = 'http://127.0.0.1:18435/v1'
        stale = 'http://127.0.0.1:18434/v1'
        with _config_profile_scope('default'):
            save_config({'model': {'provider': 'ollama', 'base_url': stale}}, merge_existing=True)
        with _config_profile_scope('assistant-companion'):
            save_config({'providers': {'custom': {'base_url': stale}},
                         'model': {'provider': 'llamacpp', 'base_url': stale}}, merge_existing=True)
        self.assertEqual(sync_llamacpp_loopback_ports(live), 1)
        self.assertEqual(sync_llamacpp_loopback_ports(live), 0)
        with _config_profile_scope('default'):
            self.assertEqual(read_user_config_raw()['model']['base_url'], stale)
        with _config_profile_scope('assistant-companion'):
            raw = read_user_config_raw()
            self.assertEqual(raw['model']['base_url'], live)
            self.assertEqual(raw['providers']['custom']['base_url'], stale)
            save_config({'model': {'base_url': 'https://models.example.org/v1'}}, merge_existing=True)
        self.assertEqual(sync_llamacpp_loopback_ports(live), 0)

    def restore(self):
        for key, value in self.env.items():
            if value is None: os.environ.pop(key, None)
            else: os.environ[key] = value

    def test_bundled_skill_upgrade_resolves_current_skill_without_removing_user_sources(self):
        from hermes_cli.config import load_config, save_config
        from hermes_cli.web_server_profiles import _config_profile_scope, _profile_scope
        from agent.skill_utils import _external_dirs_cache_clear
        from tools.skills_tool import skill_view
        roots = []
        for release in ('old-a', 'old-b'):
            root = self.home.parent / 'releases' / release / 'hermes-agent-old' / 'skills'
            skill = root / 'productivity/google-workspace/SKILL.md'
            skill.parent.mkdir(parents=True)
            skill.write_text('---\nname: google-workspace\ndescription: Old bundled skill\n---\n' + release)
            roots.append(str(root))
        user = self.home.parent / 'my-skills'
        custom = user / 'personal/SKILL.md'
        custom.parent.mkdir(parents=True)
        custom.write_text('---\nname: personal\ndescription: My skill\n---\nUser-owned source.')
        with _config_profile_scope('default'):
            save_config({'skills': {'external_dirs': [*roots, str(user)]}}, merge_existing=True)
        _external_dirs_cache_clear()
        with _profile_scope('default'):
            baseline = json.loads(skill_view('google-workspace', preprocess=False))
        self.assertFalse(baseline['success'])
        self.assertIn('Ambiguous skill name', baseline['error'])
        owner = Path(__file__).parents[1] / 'src-tauri/src'
        target = self.home.parent / 'cache/bundled-agent-skills/current'
        environment = dict(os.environ, ASSISTANT_BUNDLED_SKILLS_DIR=str(target),
                           HERMES_BUNDLED_SKILLS=str(Path(source) / 'skills'))
        code = ('import sys,runpy;sys.path.insert(0,sys.argv[1]);'
                'runpy.run_path(sys.argv[2],run_name="__main__")')
        result = subprocess.run([sys.executable, '-c', code, source, str(owner / 'hermes_skills_bootstrap.py')],
                                input=(owner / 'hermes_agent_resources.json').read_bytes(),
                                env=environment, capture_output=True, timeout=30)
        self.assertEqual(result.returncode, 0, result.stderr.decode())
        _external_dirs_cache_clear()
        with _profile_scope('default'):
            current = json.loads(skill_view('google-workspace', preprocess=False))
            personal = json.loads(skill_view('personal', preprocess=False))
        self.assertTrue(current['success'], current)
        self.assertTrue(personal['success'], personal)
        self.assertEqual((self.home / 'skills/productivity/google-workspace/SKILL.md').read_bytes(),
                         (Path(source) / 'skills/productivity/google-workspace/SKILL.md').read_bytes())
        with _config_profile_scope('default'):
            self.assertEqual(load_config()['skills']['external_dirs'], [str(user)])
            self.assertEqual(load_config()['security']['approval_policy'], 'preserve')
        self.assertEqual(custom.read_text(), '---\nname: personal\ndescription: My skill\n---\nUser-owned source.')
        self.assertTrue(all(Path(root).is_dir() for root in roots), 'Rollback sources were deleted')
        self.assertEqual((self.home / 'SOUL.md').read_text(), 'User owned operational identity.\n')

    def test_two_profile_setup_preserves_legacy_profiles_and_native_dispatch_scope(self):
        from hermes_cli.profiles import create_profile, list_profiles
        from hermes_cli.web_server_profiles import _config_profile_scope
        from hermes_cli.config import load_config
        from hermes_cli import kanban_db as kb
        from hermes_cli.kanban_db_dispatch import dispatch_once
        self.assertTrue(self.models.qualified())
        before = (self.home / 'config.yaml').read_bytes()
        value = self.models.read_configuration()
        self.assertFalse(value['enabled']); self.assertEqual(value['goalMaxTurns'], 20)
        self.assertEqual(value['assignments']['conversation']['model'], 'qwen3.5:0.8b')
        self.assertEqual(before, (self.home / 'config.yaml').read_bytes())
        self.assertFalse(self.models.configuration_path().exists())
        class Companion:
            tasks = set(); offers = {}; runtime = {'attached': {}}
        bridge = self.models.ModelsBridge(Companion())
        self.assertEqual(asyncio.run(bridge.apply(value))['status'], 'ok')
        self.assertEqual({profile.name for profile in list_profiles()}, {'default', 'assistant-companion'})
        # A prior installation's specialist is an independent native profile:
        # editing shared assignments must neither remove it nor rewrite it.
        legacy = create_profile('assistant-coder', clone_from='default', clone_config=True, no_alias=True)
        (legacy / 'SOUL.md').write_text('My custom coding instructions.')
        (legacy / 'skills/personal').mkdir(parents=True)
        (legacy / 'skills/personal/SKILL.md').write_text('Personal skill.')
        (legacy / 'memories/USER.md').write_text('Legacy relationship history.')
        original = {str(path): path.read_bytes() for path in legacy.rglob('*') if path.is_file()}
        value['assignments']['planning'] = self.models.model_ref('ollama', 'explicit-planning-model')
        value['modelInheritance']['planning'] = False
        value['fallbacks']['planning'] = [self.models.model_ref('ollama', 'explicit-planning-rescue')]
        # An existing assignment is trusted migration input; no live validation
        # probe or downloaded model is supplied by this disposable-home test.
        self.models.configuration_path().write_text(json.dumps(value))
        self.assertEqual(asyncio.run(bridge.apply(value))['status'], 'ok')
        self.assertEqual(original, {str(path): path.read_bytes() for path in legacy.rglob('*') if path.is_file()})
        self.assertEqual((self.home / 'SOUL.md').read_text(), 'User owned operational identity.\n')
        with _config_profile_scope('default'):
            config = load_config()
            self.assertEqual(config['model']['default'], value['assignments']['workers']['model'])
            self.assertEqual(config['auxiliary']['kanban_decomposer']['model'], 'explicit-planning-model')
            self.assertEqual(config['auxiliary']['goal_judge']['model'], 'explicit-planning-model')
            self.assertEqual(config['auxiliary']['goal_judge']['fallback_chain'], [{'provider': 'ollama', 'model': 'explicit-planning-rescue'}])
            self.assertEqual(config.get('fallback_providers', []), [], 'Planning rescue leaked into the execution role')
            # A thinking local model made each context compaction take minutes.
            self.assertEqual(config['auxiliary']['compression']['reasoning_effort'], 'none')
            self.assertEqual(config['security']['approval_policy'], 'preserve')
        # The real native dispatcher must leave an independently owned legacy
        # card unclaimed. Dry-run exercises routing without any worker effects.
        kb.create_board(self.team.BOARD, name='Migration dispatch scope')
        with self.team.board_connection() as conn:
            old = kb.create_task(conn, title='Legacy card', assignee='assistant-coder')
            new = kb.create_task(conn, title='New execution task', assignee='default')
            result = dispatch_once(conn, board=self.team.BOARD, dry_run=True, reconcile_orphans=False,
                                   max_in_progress=1, max_in_progress_per_profile=1)
            self.assertEqual([row[0] for row in result.spawned], [new])
            self.assertIn(old, result.skipped_nonspawnable)
            self.assertEqual(kb.get_task(conn, old).status, 'ready')
            self.assertIsNone(kb.get_task(conn, old).current_run_id)

    def test_key_rotation_and_disconnect_use_native_scope_and_do_not_select_provider(self):
        payload = {'connectionId': 'nvidia', 'apiKey': 'assistant-disposable-fixture-old'}
        before = {profile: (self.home if profile == 'default' else self.home / 'profiles' / profile) / 'config.yaml' for profile in self.models.scoped_profiles()}
        from hermes_cli.web_server_profiles import _config_profile_scope
        from hermes_cli.config import load_env, load_config
        self.models.save_connection(payload)
        self.models.save_connection(dict(payload, apiKey='assistant-disposable-fixture-new'))
        for profile, path in before.items():
            with _config_profile_scope(profile):
                self.assertEqual(load_env()['NVIDIA_API_KEY'], 'assistant-disposable-fixture-new')
                self.assertEqual(load_config()['model']['provider'], 'ollama')
            if os.name == 'posix':
                self.assertEqual((path.parent / '.env').stat().st_mode & 0o777, 0o600)
        self.models.save_connection({'connectionId': 'nvidia'}, remove=True)
        for profile in before:
            with _config_profile_scope(profile): self.assertFalse(load_env().get('NVIDIA_API_KEY'))

    def test_cloudflare_is_account_scoped_and_secret_headers_are_native_references(self):
        import hermes_yaml as yaml
        self.models.save_connection({'connectionId': 'cloudflare', 'apiKey': 'assistant-cf-fixture',
            'accountId': 'a' * 32, 'gatewayId': 'assistant-fixture', 'gatewayToken': 'assistant-gateway-fixture'})
        config = yaml.safe_load((self.home / 'config.yaml').read_text())
        self.assertEqual(config['model']['provider'], 'ollama')
        entry = config['providers']['assistant-cloudflare']
        self.assertEqual(entry['base_url'], 'https://api.cloudflare.com/client/v4/accounts/' + 'a' * 32 + '/ai/v1')
        self.assertEqual(entry['key_env'], 'ASSISTANT_CLOUDFLARE_API_KEY')
        self.assertEqual(entry['extra_headers']['cf-aig-authorization'], 'Bearer ${ASSISTANT_CLOUDFLARE_GATEWAY_TOKEN}')
        self.assertNotIn('assistant-cf-fixture', json.dumps(config))
        self.assertNotIn('assistant-gateway-fixture', json.dumps(config))

    def test_every_online_service_with_a_key_connects_lists_models_and_disconnects(self):
        from hermes_cli import models as native
        from hermes_cli.runtime_provider import resolve_runtime_provider
        from hermes_cli.web_server_profiles import _config_profile_scope
        catalog = {'data': [{'id': 'models/gemini-3-pro'}, {'id': 'models/gemini-embedding-1'}, {'id': 'models/gemma-4'}]}
        hosts = {'anthropic': 'api.anthropic.com', 'openai-api': 'api.openai.com', 'openrouter': 'openrouter.ai', 'xai': 'api.x.ai',
                 'deepseek': 'api.deepseek.com', 'nvidia': 'integrate.api.nvidia.com', 'gemini': 'generativelanguage.googleapis.com'}
        status = lambda: {row['id']: row for row in self.models.connection_status()}
        with patch.object(native, '_get_json', return_value=catalog):
            for key in hosts:
                self.models.save_connection({'connectionId': key, 'apiKey': 'sk-or-v1-' + '0' * 60 if key == 'openrouter' else 'fixture-key'})
            rows = status()
        for key, host in hosts.items():
            with self.subTest(key):
                self.assertTrue(rows[key]['configured'], rows[key])
                self.assertTrue(rows[key]['models'])
                with _config_profile_scope('default'):
                    self.assertIn(host, resolve_runtime_provider(requested=self.models.CONNECTIONS[key][0])['base_url'])
        self.assertEqual(rows['gemini']['models'], ['gemini-flash-latest', 'gemini-3-pro'])
        for key in hosts:
            self.models.save_connection({'connectionId': key}, remove=True)
        rows = status()
        for key in hosts:
            self.assertFalse(rows[key]['configured'], key)

    def test_a_gemini_key_google_refuses_is_not_saved(self):
        from urllib.error import HTTPError
        from hermes_cli import models as native
        with patch.object(native, '_get_json', side_effect=HTTPError('https://example.invalid', 400, 'Bad key', None, None)):
            with self.assertRaisesRegex(ValueError, 'did not accept this key'):
                self.models.save_connection({'connectionId': 'gemini', 'apiKey': 'wrong-key'})
        self.assertFalse(next(row for row in self.models.connection_status() if row['id'] == 'gemini')['configured'])

    def test_cloudflare_refresh_projects_paginated_catalog_and_preserves_last_good_on_failure(self):
        from unittest.mock import patch
        from urllib.parse import parse_qs, urlparse
        from hermes_cli import models as native
        from hermes_cli.config import load_config
        from hermes_cli.web_server_profiles import _config_profile_scope
        self.models.save_connection({'connectionId': 'cloudflare', 'apiKey': 'disposable-catalog-key', 'accountId': 'a' * 32})
        pages = {
            '1': {'success': True, 'result': [
                {'id': 'opaque-uuid', 'name': '@cf/google/gemma-4-26b-a4b-it', 'task': {'name': 'Text Generation'}},
                {'name': '@cf/embedding-only', 'task': {'name': 'Text Embeddings'}}], 'result_info': {'total_pages': 2}},
            '2': {'success': True, 'result': [
                {'name': '@cf/zai-org/glm-4.7-flash', 'task': {'name': 'Text Generation'}},
                {'name': '@cf/google/gemma-4-26b-a4b-it', 'task': {'name': 'Text Generation'}}], 'result_info': {'total_pages': 2}},
        }
        def catalog(url, **kwargs):
            if urlparse(url).path.endswith('/ai/models/search'):
                self.assertEqual(kwargs['headers']['Authorization'], 'Bearer disposable-catalog-key')
                return pages[parse_qs(urlparse(url).query)['page'][0]]
            if urlparse(url).path.endswith('/ai/v1/models'):
                return {'data': [{'id': '@cf/meta/llama-3.1-8b-instruct'}]}
            raise OSError('No other endpoint in this fixture')
        with patch.object(native, '_get_json', side_effect=catalog):
            result = next(row for row in self.models.connection_status(refresh=True) if row['id'] == 'cloudflare')
        expected = ['@cf/google/gemma-4-26b-a4b-it', '@cf/zai-org/glm-4.7-flash']
        self.assertTrue(set(expected).issubset(result['models']), result['models'])
        self.assertNotIn('opaque-uuid', result['models'])
        self.assertNotIn('@cf/embedding-only', result['models'])
        self.assertNotIn('disposable-catalog-key', json.dumps(result))
        for profile in self.models.scoped_profiles():
            with _config_profile_scope(profile):
                config = load_config()
                self.assertEqual(list(config['providers']['assistant-cloudflare']['models']), expected)
                self.assertEqual(config['model']['provider'], 'ollama')
        with patch.object(native, '_get_json', side_effect=OSError('Catalog unavailable')):
            result = next(row for row in self.models.connection_status(refresh=True) if row['id'] == 'cloudflare')
        self.assertTrue(set(expected).issubset(result['models']), result['models'])

    def test_role_reference_switches_native_acp_from_local_to_cloud_without_changing_model_id(self):
        from hermes_cli.config import load_config, get_compatible_custom_providers
        from hermes_cli.models import parse_model_input
        from hermes_cli.model_switch import switch_model
        from hermes_cli.runtime_provider import resolve_runtime_provider
        from hermes_cli.web_server_profiles import _config_profile_scope
        self.models.save_connection({'connectionId': 'cloudflare', 'apiKey': 'disposable-route-key', 'accountId': 'a' * 32})
        for profile, model in [('assistant-companion', '@cf/google/gemma-4-26b-a4b-it'), ('default', '@cf/zai-org/glm-4.7-flash')]:
            with _config_profile_scope(profile):
                config = load_config()
                reference = self.models.model_ref('assistant-cloudflare', model, 'cloudflare')
                provider, parsed_model = parse_model_input(self.models.acp_model_id(reference), '')
                result = switch_model(raw_input=parsed_model, explicit_provider=provider,
                    current_provider='custom', current_model='qwen3.5:0.8b', current_base_url='http://127.0.0.1:11434/v1',
                    user_providers=config['providers'], custom_providers=get_compatible_custom_providers(config))
                self.assertTrue(result.success, result.error_message)
                self.assertEqual(result.new_model, model)
                route = resolve_runtime_provider(requested=result.target_provider, target_model=result.new_model)
                self.assertEqual(route['base_url'].rstrip('/'), 'https://api.cloudflare.com/client/v4/accounts/' + 'a' * 32 + '/ai/v1')
                self.assertEqual(load_config()['model']['provider'], 'ollama')

    def test_unqualified_team_cannot_enable_and_unknown_claim_is_not_replayed(self):
        value = self.models.read_configuration()
        self.assertFalse(self.team.qualification_matches(value))
        class Companion:
            tasks = set(); offers = {}; runtime = {'attached': {}}
        bridge = self.models.ModelsBridge(Companion())
        result = asyncio.run(bridge.apply(dict(value, enabled=True)))
        self.assertEqual(result['status'], 'unavailable'); self.assertFalse(self.models.configuration_path().exists())
        from hermes_cli import kanban_db as kb, kanban_db_connect as kbc
        from utils import atomic_json_write
        kb.create_board(self.team.BOARD, name='Disposable')
        with kbc.connect_closing(board=self.team.BOARD) as conn:
            task = kb.create_task(conn, title='Unknown side effect', assignee='assistant-coder')
            claimed = kb.claim_task(conn, task)
            atomic_json_write(self.home / 'runtime/assistant-team-admissions' / (task + '.json'), {'nativeRunId': claimed.current_run_id, 'pid': 999999999}, mode=0o600)
            self.team.park_unknown(conn)
            row = kb.get_task(conn, task)
            self.assertEqual(row.status, 'blocked'); self.assertEqual(row.block_kind, 'needs_input')
            self.assertIsNone(kb.claim_task(conn, task))
            self.assertFalse(kb.complete_task(conn, task, result='late success', expected_run_id=claimed.current_run_id))

    def test_native_assignments_roundtrip_and_failed_mutation_restores_profiles(self):
        import hermes_yaml as yaml
        from unittest.mock import patch
        from hermes_cli.web_routers import models as native
        class Companion:
            tasks = set(); offers = {}; runtime = {'attached': {}}
        bridge = self.models.ModelsBridge(Companion())
        value = self.models.read_configuration()
        accepted = asyncio.run(bridge.apply(value))
        self.assertEqual(accepted['configuration'], value)
        for profile in self.models.scoped_profiles():
            home = self.home if profile == 'default' else self.home / 'profiles' / profile
            config = yaml.safe_load((home / 'config.yaml').read_text())
            self.assertEqual(config['model']['default'], self.models.role_reference(value, profile)['model'])
            self.assertIn('ollama', config['providers'])
            self.assertEqual(config['auxiliary']['vision']['model'], (self.models.role_reference(value, profile) if value.get('modelInheritance', {}).get('vision') else value['assignments']['vision'])['model'])
            self.assertEqual(config.get('fallback_providers', []), [])
        files = [self.models.configuration_path(), *(self.home / 'config.yaml' if profile == 'default' else self.home / 'profiles' / profile / 'config.yaml' for profile in self.models.scoped_profiles())]
        before = {path: path.read_bytes() for path in files}
        original = native.set_model_assignment
        calls = 0
        async def fail_after_mutation(*args, **kwargs):
            nonlocal calls
            calls += 1
            if calls == 2:
                raise OSError('disposable injected disk failure')
            return await original(*args, **kwargs)
        with patch.object(native, 'set_model_assignment', fail_after_mutation):
            with self.assertRaises(OSError): asyncio.run(bridge.apply(dict(value, goalMaxTurns=21)))
        self.assertEqual(before, {path: path.read_bytes() for path in files})
        self.assertFalse((self.home / 'runtime/assistant-models-transaction.json').exists())

    def test_only_an_ollama_binding_carries_the_ollama_context_window(self):
        import hermes_local_runtime
        from hermes_cli.config import read_user_config_raw, save_config
        from hermes_cli.web_server_config import _apply_model_assignment_sync
        from hermes_cli.web_server_profiles import _config_profile_scope
        self.models.ensure_local_connection()
        self.models.save_connection({'connectionId': 'cloudflare', 'apiKey': 'fixture-key', 'accountId': 'a' * 32})

        def activate(method, path, body=None, query=None):
            # Hermes' /api/local-models/activate makes this same assignment.
            self.assertEqual((method, path), ('POST', '/activate'))
            with _config_profile_scope(query['profile']):
                _apply_model_assignment_sync('main', 'llamacpp', body['model_id'], '', '', '')
            return {}

        # Hermes offers ``llamacpp`` only while a managed server is recorded.
        self.enterContext(patch('hermes_cli.local_runtime.endpoint._state_endpoint',
                                return_value={'base_url': 'http://127.0.0.1:9/v1', 'api_key': 'fixture-key'}))
        self.enterContext(patch.object(hermes_local_runtime, '_call', activate))
        self.enterContext(patch.object(hermes_local_runtime, 'managed_endpoint', return_value={'base_url': 'fixture'}))
        self.enterContext(patch.object(hermes_local_runtime, 'verify_managed_context', return_value=131072))

        def bind(connection, provider, model):
            asyncio.run(self.models.apply_profile_models(
                'assistant-companion', {'model': self.models.model_ref(provider, model, connection)}))
            with _config_profile_scope('assistant-companion'):
                return read_user_config_raw()['model']

        for provider, connection, model in (('assistant-cloudflare', 'cloudflare', '@cf/google/gemma-4-26b-a4b-it'),
                                            ('llamacpp', 'llamacpp', 'Qwen3.5-4B-Q4_K_M')):
            bound = bind('ollama', 'ollama', 'qwen3.5:4b')
            self.assertEqual((bound['default'], bound['ollama_num_ctx'], bound['context_length']),
                             ('qwen3.5:4b', 65536, 65536))
            switched = bind(connection, provider, model)
            self.assertEqual(switched['default'], model)
            self.assertNotIn('ollama_num_ctx', switched, provider)
            self.assertNotIn('context_length', switched, provider)
        # A llama.cpp binding points at Hermes' own server, never at Ollama (PR #108).
        self.assertEqual(switched.get('base_url'), 'http://127.0.0.1:9/v1')

        # Compaction does not reason on an engine this computer runs; a cloud model keeps Hermes' default.
        health = {'service': 'strata', 'model': 'inkling-2-mini', 'family': 'inkling2', 'loaded': True, 'api_key': False}
        with patch.object(self.models, '_strata_health', lambda base: health):
            self.models.strata_status()

        def compaction_effort(connection, provider, model):
            with _config_profile_scope('assistant-companion'):
                raw = read_user_config_raw()
                raw['auxiliary'].pop('compression', None)
                save_config(raw, strip_defaults=False)
            bind(connection, provider, model)
            with _config_profile_scope('assistant-companion'):
                return (read_user_config_raw()['auxiliary'].get('compression') or {}).get('reasoning_effort')

        for connection, provider, model, expected in (
                ('ollama', 'ollama', 'qwen3.5:4b', 'none'), ('llamacpp', 'llamacpp', 'Qwen3.5-4B-Q4_K_M', 'none'),
                ('strata', 'strata', 'inkling-2-mini', 'none'),
                ('cloudflare', 'assistant-cloudflare', '@cf/google/gemma-4-26b-a4b-it', None)):
            self.assertEqual(compaction_effort(connection, provider, model), expected, provider)

    def test_profile_model_write_imports_legacy_routes_and_recovers_a_partial_write(self):
        from unittest.mock import patch
        from hermes_cli.profiles import create_profile
        from hermes_cli.web_routers import models as native
        import hermes_yaml as yaml

        for profile in ('assistant-coder', 'assistant-researcher'):
            create_profile(profile, clone_from='default', clone_config=True, no_alias=True)
        self.models.ensure_local_connection()
        legacy = self.models.read_configuration()
        for purpose in ('planning', 'vision', 'coding', 'research'):
            legacy['assignments'][purpose] = self.models.model_ref('ollama', f'fixture-{purpose}')
            legacy['fallbacks'][purpose] = [self.models.model_ref('ollama', f'fixture-{purpose}-fallback')]
        legacy['modelInheritance'] = {'planning': False, 'vision': False}
        old_file = self.models.configuration_path()
        old_file.write_text(json.dumps(legacy))
        bridge = self.models.ModelsBridge(native_idle=lambda: True)
        profile = 'assistant-companion'
        catalog = [
            {'id': 'ollama', 'name': 'Ollama', 'provider': 'ollama', 'configured': True,
             'authentication': 'local', 'models': ['qwen3.5:0.8b', 'qwen3.5:4b']},
            {'id': 'cloudflare', 'name': 'Cloudflare', 'provider': 'assistant-cloudflare', 'configured': True,
             'authentication': 'api_key', 'models': ['@cf/google/gemma-4-26b-a4b-it']},
        ]
        self.models.save_connection({'connectionId': 'cloudflare', 'apiKey': 'fixture-key', 'accountId': 'a' * 32})
        before = {path.relative_to(self.home).as_posix(): path.read_bytes().decode('utf-8') for path in self.home.rglob('config.yaml')}
        with patch.object(self.models, 'connection_status', return_value=catalog):
            status = asyncio.run(bridge.request({'operation': 'profile_model_status', 'profileId': profile}))
            self.assertEqual([item['id'] for item in status['modelStatus']['connections']], ['ollama', 'cloudflare'])
            command = {'operation': 'profile_model_configure', 'profileId': profile,
                       'connectionId': 'cloudflare', 'model': '@cf/google/gemma-4-26b-a4b-it',
                       'expectedRevision': status['modelStatus']['profileRevision']}
            original = native.set_model_assignment

            async def fail_on_general(*args, **kwargs):
                if kwargs['profile'] == 'default':
                    raise OSError('fixture native write failure after Teto was updated')
                return await original(*args, **kwargs)

            with patch.object(native, 'set_model_assignment', fail_on_general):
                self.assertEqual(asyncio.run(bridge.request(command))['status'], 'unavailable')
            self.assertEqual(before, {name: (self.home / name).read_bytes().decode('utf-8') for name in before})
            self.assertFalse(self.models.profile_configuration_path().exists())
            saved = asyncio.run(bridge.request(command))
            self.assertEqual(saved['status'], 'ok', saved)
            self.assertEqual(saved['modelStatus']['selection'], {'connectionId': 'cloudflare', 'model': command['model']})
            self.assertEqual(asyncio.run(bridge.request(command))['status'], 'conflict')

        companion = yaml.safe_load((self.home / 'profiles/assistant-companion/config.yaml').read_text())
        self.assertEqual(companion['model']['default'], command['model'])
        self.assertEqual(companion['auxiliary']['vision']['model'], 'fixture-vision')
        self.assertEqual(self.models.profile_reference(profile)['model'], command['model'])
        general = yaml.safe_load((self.home / 'config.yaml').read_text())['auxiliary']
        self.assertEqual(general['goal_judge']['model'], 'fixture-planning')
        self.assertEqual(general['vision']['fallback_chain'], [{'provider': 'ollama', 'model': 'fixture-vision-fallback'}])
        for name in ('assistant-coder', 'assistant-researcher'):
            relative = f'profiles/{name}/config.yaml'
            self.assertEqual((self.home / relative).read_bytes().decode('utf-8'), before[relative])
        self.assertEqual(json.loads(old_file.read_text()), legacy)
        backup = json.loads((self.home / 'runtime/assistant-profile-models-before.json').read_text(encoding='utf-8'))
        self.assertEqual(backup, {name: before[name] for name in (
            'config.yaml', 'profiles/assistant-companion/config.yaml',
        )})

    def test_profile_model_configure_reads_live_inventory_for_a_just_prepared_local_model(self):
        """The host creates a local model right before configuring it; stale cached inventory must not reject it."""
        self.models.ensure_local_connection()
        bridge = self.models.ModelsBridge(native_idle=lambda: True)
        stale = [{'id': 'ollama', 'name': 'Ollama', 'provider': 'ollama', 'configured': True,
                  'authentication': 'local', 'models': ['gemma4:12b-it-qat']}]
        live = [{**stale[0], 'models': ['gemma4:12b-it-qat', 'avatar-gemma4-12b-it-qat:abc-64k']}]
        calls = []

        def inventory(refresh=False):
            calls.append(refresh)
            return live if refresh else stale

        with patch.object(self.models, 'connection_status', side_effect=inventory):
            status = asyncio.run(bridge.request({'operation': 'profile_model_status', 'profileId': 'default'}))
            command = {'operation': 'profile_model_configure', 'profileId': 'default', 'connectionId': 'ollama',
                       'model': 'avatar-gemma4-12b-it-qat:abc-64k',
                       'expectedRevision': status['modelStatus']['profileRevision']}
            saved = asyncio.run(bridge.request(command))
            self.assertEqual(saved['status'], 'ok', saved)
            self.assertIn(True, calls)
            missing = asyncio.run(bridge.request({**command, 'model': 'not-installed:1b',
                                                  'expectedRevision': saved['modelStatus']['profileRevision']}))
            self.assertNotEqual(missing.get('status'), 'ok', missing)
    def test_saving_a_profile_model_does_not_wait_for_the_whole_host_to_be_idle(self):
        """A fresh install is busy with its own startup when the first message saves a model."""
        self.models.ensure_local_connection()
        bridge = self.models.ModelsBridge(native_idle=lambda: False)
        catalog = [{'id': 'ollama', 'name': 'Ollama', 'provider': 'ollama', 'configured': True,
                    'authentication': 'local', 'models': ['qwen3.5:0.8b', 'qwen3.5:4b']},
                   {'id': 'llamacpp', 'name': 'Managed', 'provider': 'llamacpp', 'configured': True,
                    'authentication': 'local', 'models': ['local-variant']}]
        with patch.object(self.models, 'connection_status', return_value=catalog):
            status = asyncio.run(bridge.request({'operation': 'profile_model_status', 'profileId': 'default'}))
            command = {'operation': 'profile_model_configure', 'profileId': 'default', 'connectionId': 'ollama',
                       'model': 'qwen3.5:4b', 'expectedRevision': status['modelStatus']['profileRevision']}
            saved = asyncio.run(bridge.request(command))
            self.assertEqual(saved['status'], 'ok', saved)
            self.assertEqual(saved['modelStatus']['selection'], {'connectionId': 'ollama', 'model': 'qwen3.5:4b'})
            # Switching the shared local runtime would stop a reply in progress, so it still waits.
            before = (self.home / 'config.yaml').read_bytes()
            local = asyncio.run(bridge.request({**command, 'connectionId': 'llamacpp', 'model': 'local-variant',
                                                'expectedRevision': saved['modelStatus']['profileRevision']}))
            self.assertEqual(local['status'], 'busy', local)
            self.assertEqual((self.home / 'config.yaml').read_bytes(), before)

    def test_expired_nous_auth_projects_recovery_without_resolving_a_model(self):
        """Status/list stay available when Nous refresh is quarantined."""
        import json
        from hermes_cli.web_server_profiles import _config_profile_scope
        from hermes_cli.config import save_config
        auth = {
            'version': 1, 'active_provider': 'nous',
            'providers': {'nous': {
                'client_id': 'hermes-cli', 'portal_base_url': 'https://portal.nousresearch.com',
                'inference_base_url': 'https://inference-api.nousresearch.com/v1',
                'last_auth_error': {
                    'provider': 'nous', 'message': 'Invalid refresh token', 'reason': 'credential_pool_refresh_failure',
                    'relogin_required': True, 'code': 'invalid_grant', 'at': '2026-11-13T00:24:31.260221+00:00',
                },
            }},
        }
        (self.home / 'auth.json').write_text(json.dumps(auth))
        with _config_profile_scope('default'):
            save_config({'model': {'provider': 'nous', 'default': 'fixture-expired-model'}}, merge_existing=True)
        team = {
            'version': 2, 'feature': 'hermes_bot_team_v1', 'enabled': False,
            'assignments': {purpose: {'version': 1, 'provider': 'nous', 'connectionId': 'nous', 'model': 'fixture-expired-model'}
                            for purpose in ('conversation', 'planning', 'workers', 'vision')},
            'modelInheritance': {'planning': True, 'vision': True},
            'goalMaxTurns': 20, 'fallbacks': {}, 'automaticRemoteFallback': False,
        }
        self.models.configuration_path().write_text(json.dumps(team))
        nous = next(row for row in self.models.connection_status() if row['id'] == 'nous')
        self.assertEqual(nous['health'], 'expired')
        self.assertIn('Sign in again', nous['reason'])
        bridge = self.models.ModelsBridge(native_idle=lambda: True)
        status = asyncio.run(bridge.request({'operation': 'status'}))
        self.assertEqual(status['status'], 'ok', status)
        self.assertTrue(status.get('providerRecovery'))
        self.assertEqual(status['providerRecovery'][0]['health'], 'expired')
        self.assertIn('Sign in again', status['reason'])
        profiles = asyncio.run(bridge.request({'operation': 'profiles_list'}))
        self.assertEqual(profiles['status'], 'ok', profiles)
        self.assertEqual(profiles['profiles'][0].get('providerHealth'), 'expired')
        mapped = self.models.auth_error_result(type('AuthError', (RuntimeError,), {
            'provider': 'nous', 'code': 'invalid_grant', 'relogin_required': True,
        })('Invalid refresh token'))
        self.assertEqual(mapped['status'], 'unavailable')
        self.assertEqual(mapped['nextAction'], 'Sign in again')
        # Pin mismatch must not hide Nous recovery or OAuth start from Settings.
        from unittest.mock import patch
        with patch.object(self.models, 'qualified', return_value=False):
            degraded = asyncio.run(bridge.request({'operation': 'status'}))
            self.assertEqual(degraded['status'], 'ok', degraded)
            self.assertTrue(degraded.get('providerRecovery'))
            self.assertEqual(degraded['capability']['management'], False)
            self.assertIn('Sign in again', degraded['reason'])

    def test_native_oauth_completion_restores_assignment_without_a_ui_poll(self):
        from hermes_cli.web_routers import oauth
        from hermes_cli.web_server_oauth import _oauth_sessions, _oauth_sessions_lock
        from hermes_cli.web_server_profiles import _config_profile_scope
        from hermes_cli.config import load_config, save_config
        from utils import atomic_json_write
        class Companion:
            role = 'worker'; tasks = set(); offers = {}; runtime = {'attached': {}}
        bridge = self.models.ModelsBridge(Companion())
        original = load_config()['model']
        atomic_json_write(self.home / 'runtime/assistant-oauth-assignment.json', {'model': original}, mode=0o600)
        sid = 'disposable-oauth-session'
        with _oauth_sessions_lock:
            _oauth_sessions[sid] = {'provider': 'nous', 'profile': None, 'status': 'approved'}
        self.addCleanup(lambda: _oauth_sessions.pop(sid, None))
        bridge.oauth_sessions[sid] = {'provider': 'nous', 'connectionId': 'nous', 'status': 'pending', 'verificationUrl': 'https://portal.nousresearch.com/', 'userCode': 'fixture'}
        with _config_profile_scope('default'):
            save_config({'model': {'provider': 'nous', 'default': 'fixture-cloud-selection'}}, merge_existing=True)
        asyncio.run(bridge.reconcile_oauth())
        with _config_profile_scope('default'):
            self.assertEqual(load_config()['model'], original)
        self.assertEqual(bridge.oauth_sessions[sid]['status'], 'approved')
        self.assertFalse(bridge.oauth_pending)
        self.assertTrue(self.models.credential_revision())
        self.assertFalse((self.home / 'runtime/assistant-oauth-assignment.json').exists())

    def test_model_references_reject_secret_payloads_and_mismatched_connections(self):
        value = self.models.read_configuration()
        self.models.validate_configuration(value)
        with self.assertRaises(ValueError): self.models.validate_reference({'version': 1, 'model': 'x', 'provider': 'openai', 'connectionId': 'nvidia'})
        with self.assertRaises(ValueError): self.models.validate_reference(dict(value['assignments']['conversation'], apiKey='secret'))
        with self.assertRaises(ValueError): self.models.validate_configuration(dict(value, apiKey='secret'))

    def test_local_custom_endpoint_is_presented_as_the_ollama_connection(self):
        profile = 'qa-local-custom'
        path = self.home / 'profiles' / profile / 'config.yaml'
        path.parent.mkdir(parents=True)
        model = 'avatar-qwen3-5-4b:fixture-64k'
        config = lambda base: f"model:\n  provider: custom\n  default: '{model}'\n  base_url: {base}\n"
        path.write_text(config('http://127.0.0.1:11434/v1'))
        ref = self.models.profile_reference(profile, 'custom', model)
        self.assertEqual((ref['connectionId'], ref['provider'], ref['model']), ('ollama', 'ollama', model))
        # A remote compatible endpoint keeps its own identity.
        path.write_text(config('http://10.0.0.5:18435/inference/v1'))
        self.assertEqual(self.models.profile_reference(profile, 'custom', model)['connectionId'], 'custom')

    def test_a_running_strata_server_becomes_a_hermes_custom_endpoint_without_changing_models(self):
        from hermes_cli.config import load_config
        from hermes_cli.web_routers.config_env import list_custom_endpoints
        from hermes_cli.web_server_profiles import _config_profile_scope
        self.assertEqual(self.models.strata_status()['strata']['state'], 'not-installed')
        health = {'service': 'strata', 'model': 'inkling-2-mini', 'family': 'inkling2', 'max_context': 65536,
                  'loaded': True, 'api_key': False}
        with patch.object(self.models, '_strata_health', lambda base: health if base == 'http://127.0.0.1:8080' else None):
            status = self.models.strata_status()['strata']
            self.assertEqual(self.models.strata_status()['strata'], status)
        self.assertEqual((status['state'], status['family'], status['model'], status['contextTokens'], status['registered']),
                         ('ready', 'inkling-2-mini', 'inkling-2-mini', 65536, True))
        for profile in self.models.scoped_profiles():
            row = next(row for row in list_custom_endpoints(profile)['endpoints'] if row['id'] == 'strata')
            self.assertEqual(row['base_url'], 'http://127.0.0.1:8080/v1')
            with _config_profile_scope(profile):
                self.assertNotEqual(load_config()['model'].get('provider'), 'strata')
        # A model Strata unloaded while idle answers the next request; one still loading does not yet.
        for value, state in (('unloaded', 'ready'), ('loading', 'starting')):
            with patch.object(self.models, '_strata_health', lambda base: {**health, 'loaded': False}), \
                 patch.object(self.models, '_http_get_json', lambda url, **kwargs:
                              {'data': [{'id': 'inkling-2-mini', 'status': {'value': value}}]} if url.endswith('/v1/models') else None):
                self.assertEqual(self.models.strata_status()['strata']['state'], state)
        # A server saved on another port is found there.
        from hermes_cli.config import save_config
        with _config_profile_scope('default'):
            config = load_config()
            config['providers']['strata']['base_url'] = 'http://127.0.0.1:8090/v1'
            save_config(config)
        with patch.object(self.models, '_strata_health', lambda base: health if base == 'http://127.0.0.1:8090' else None):
            self.assertEqual(self.models.strata_status()['strata']['endpoint'], 'http://127.0.0.1:8090')
        # A server the user protected with a key is reported but not registered.
        with patch.object(self.models, '_strata_health', lambda base: {**health, 'api_key': True}):
            self.assertFalse(self.models.strata_status()['strata']['registered'])

    def test_strata_v0240_registers_context_vision_and_qualified_qwen4_across_profiles(self):
        from hermes_cli.config import load_config
        from hermes_cli.web_routers.config_env import list_custom_endpoints
        from hermes_cli.web_server_profiles import _config_profile_scope
        health = {'service': 'strata', 'model': 'qwen4-35b-a3b-gsq-rco-iq3_xxs', 'family': 'qwen4',
                  'max_context': 262144, 'images': True, 'loaded': True, 'api_key': False}
        meta = {'service': 'strata', 'engine': '0.1.89', 'concurrency': {'serving': 4, 'requested': 4}}
        with patch.object(self.models, '_strata_health', lambda base: health if base == 'http://127.0.0.1:8080' else None), \
             patch.object(self.models, '_strata_status_meta', lambda base: meta if base == 'http://127.0.0.1:8080' else None):
            status = self.models.strata_status()['strata']
        self.assertEqual(status['family'], 'qwen4-35b-a3b')
        self.assertEqual(status['contextTokens'], 262144)
        self.assertIs(status['vision'], True)
        self.assertEqual(status['engineVersion'], '0.1.89')
        self.assertEqual(status['parallel'], 4)
        self.assertIs(status['qualified'], True)
        row = next(r for r in list_custom_endpoints('default')['endpoints'] if r['id'] == 'strata')
        self.assertEqual((row['base_url'], row['context_length']), ('http://127.0.0.1:8080/v1', 262144))
        conn = next(c for c in self.models.connection_status() if c['id'] == 'strata')
        self.assertEqual(conn['authentication'], 'local')
        self.assertIn('qwen4-35b-a3b-gsq-rco-iq3_xxs', conn['models'])

    def test_plug_and_play_custom_local_engine_lifecycle_with_hermes(self):
        from hermes_cli.config import load_config, read_user_config_raw
        from hermes_cli.web_routers.config_env import list_custom_endpoints
        from hermes_cli.web_server_profiles import _config_profile_scope

        # Blocks cloud metadata SSRF and reserved built-in IDs.
        with self.assertRaises(self.models.AdapterValidationError):
            self.models.local_engine_probe({'baseUrl': 'http://169.254.169.254/v1'})
        with self.assertRaises(self.models.AdapterValidationError):
            self.models.local_engine_register({'id': 'openai', 'name': 'Fake', 'baseUrl': 'http://127.0.0.1:8000'})

        fake_probe = {
            'state': 'ready',
            'kind': 'qwengine',
            'endpoint': 'http://127.0.0.1:8000',
            'baseUrl': 'http://127.0.0.1:8000/v1',
            'models': ['Qwen4-35B-A3B-NVFP4'],
            'modelsMeta': {'Qwen4-35B-A3B-NVFP4': {'supports_vision': True}},
            'contextTokens': 262144,
            'supportsVision': True,
            'meetsHermes64k': True,
        }
        with patch.object(self.models, '_probe_local_engine', return_value=fake_probe):
            probed = self.models.local_engine_probe({'baseUrl': 'http://127.0.0.1:8000/v1', 'preset': 'qwengine'})
            self.assertEqual(probed['probe']['models'], ['Qwen4-35B-A3B-NVFP4'])
            self.assertTrue(probed['probe']['meetsHermes64k'])

            registered = self.models.local_engine_register({
                'name': 'qwengine',
                'kind': 'qwengine',
                'baseUrl': 'http://127.0.0.1:8000/v1',
                'apiKey': 'local-secret-token',
            })
        self.assertEqual(registered['status'], 'ok')
        self.assertEqual(registered['engine']['id'], 'qwengine')
        self.assertTrue(registered['engine']['hasApiKey'])
        # Secret must NEVER appear in the nonsecret registry file.
        registry_text = self.models.local_engines_path().read_text(encoding='utf-8')
        self.assertNotIn('local-secret-token', registry_text)
        self.assertTrue(self.models.managed_custom_endpoint('qwengine'))
        self.assertTrue(self.models.is_local_provider('qwengine'))

        # Registered across Hermes profiles with context length and vision, and listed as local connection.
        row = next(r for r in list_custom_endpoints('default')['endpoints'] if r['id'] == 'qwengine')
        self.assertEqual((row['base_url'], row['context_length']), ('http://127.0.0.1:8000/v1', 262144))
        conn = next(c for c in self.models.connection_status() if c['id'] == 'qwengine')
        self.assertEqual((conn['authentication'], conn['configured']), ('local', True))
        self.assertIn('Qwen4-35B-A3B-NVFP4', conn['models'])

        # Binding to the custom local engine disables compaction reasoning and clears stale ollama_num_ctx.
        self.models.ensure_local_connection()
        asyncio.run(self.models.apply_profile_models(
            'assistant-companion', {'model': self.models.model_ref('ollama', 'qwen3.5:4b', 'ollama')}))
        asyncio.run(self.models.apply_profile_models(
            'assistant-companion', {'model': self.models.model_ref('qwengine', 'Qwen4-35B-A3B-NVFP4', 'qwengine')}))
        with _config_profile_scope('assistant-companion'):
            bound = read_user_config_raw()['model']
            self.assertEqual(bound['provider'], 'qwengine')
            self.assertNotIn('ollama_num_ctx', bound)
            self.assertNotIn('context_length', bound)
            self.assertEqual(read_user_config_raw()['auxiliary']['compression']['reasoning_effort'], 'none')

        # Removal is blocked while a profile uses it, then succeeds once switched away.
        with self.assertRaises(self.models.AdapterValidationError):
            self.models.local_engine_remove('qwengine')
        asyncio.run(self.models.apply_profile_models(
            'assistant-companion', {'model': self.models.model_ref('ollama', 'qwen3.5:4b', 'ollama')}))
        with patch.object(self.models, '_probe_local_engine', return_value=fake_probe):
            removed = self.models.local_engine_remove('qwengine')
        self.assertEqual(removed['engines'], [])
        self.assertFalse(self.models.managed_custom_endpoint('qwengine'))

    def test_llamacpp_status_does_not_wait_for_a_runtime_with_nothing_to_serve(self):
        import hermes_local_runtime
        # Hermes never boots an empty runtime; resolving its endpoint would wait 8 s for that boot.
        self.enterContext(patch.object(self.models, 'qualified', return_value=True))
        self.enterContext(patch.object(hermes_local_runtime, 'qualified', return_value=True))
        self.enterContext(patch('hermes_cli.local_runtime.bootstrap.staged_model_ids', return_value=[]))
        endpoint = self.enterContext(patch.object(hermes_local_runtime, 'managed_endpoint', return_value=None))
        row = next(row for row in self.models.connection_status(refresh=True) if row['id'] == 'llamacpp')
        self.assertEqual((row['configured'], row['models']), (False, []))
        endpoint.assert_not_called()

    def test_avatar_llama_registers_its_served_window_and_a_bound_profile_follows_it(self):
        from hermes_cli.config import load_config, read_user_config_raw
        from hermes_cli.web_routers.config_env import list_custom_endpoints
        from hermes_cli.web_server_profiles import _config_profile_scope
        model = 'Qwen4-35B-A3B-GSQ-RCO-IQ3_XXS'
        for base_url, name, window in (('http://10.0.0.2:18480/v1', model, 262144), ('http://127.0.0.1:18480/v1', 'a b', 262144),
                                       ('http://127.0.0.1:18480/v1', model, 1024)):
            with self.assertRaises(self.models.AdapterValidationError):
                self.models.avatar_llama_register(base_url, name, window, True)
        with self.assertRaises(self.models.AdapterValidationError):
            self.models.avatar_llama_register('http://127.0.0.1:18480/v1', model, 262144, 'yes')
        self.models.avatar_llama_register('http://127.0.0.1:18480/v1', model, 262144, True)
        for profile in self.models.scoped_profiles():
            row = next(row for row in list_custom_endpoints(profile)['endpoints'] if row['id'] == 'avatar-llama')
            self.assertEqual((row['base_url'], row['context_length']), ('http://127.0.0.1:18480/v1', 262144))
            with _config_profile_scope(profile):
                self.assertNotEqual(load_config()['model'].get('provider'), 'avatar-llama')
        row = next(row for row in self.models.connection_status() if row['id'] == 'avatar-llama')
        self.assertEqual((row['authentication'], row['configured'], row['models']), ('local', True, [model]))
        # Hermes reads the served projector as the model's vision capability when it routes an image.
        from agent.image_routing import _supports_vision_override
        def sees_images(profile):
            with _config_profile_scope(profile):
                return _supports_vision_override(load_config(), 'avatar-llama', model)
        self.assertTrue(all(sees_images(profile) is True for profile in self.models.scoped_profiles()))

        # Binding drops a window left by Ollama, so the endpoint's registered window governs.
        self.models.ensure_local_connection()
        for connection, provider, name in (('ollama', 'ollama', 'qwen3.5:4b'), ('avatar-llama', 'avatar-llama', model)):
            asyncio.run(self.models.apply_profile_models(
                'assistant-companion', {'model': self.models.model_ref(provider, name, connection)}))
        with _config_profile_scope('assistant-companion'):
            bound = read_user_config_raw()['model']
            self.assertEqual(bound['default'], model)
            self.assertEqual((bound['provider'], bound['base_url']), ('avatar-llama', 'http://127.0.0.1:18480/v1'))
            self.assertNotIn('context_length', bound)
            self.assertNotIn('ollama_num_ctx', bound)
            self.assertEqual(read_user_config_raw()['auxiliary']['compression']['reasoning_effort'], 'none')

        # A smaller relaunch re-registers its window.
        self.models.avatar_llama_register('http://127.0.0.1:18481/v1', model, 131072, False)
        row = next(row for row in list_custom_endpoints('assistant-companion')['endpoints'] if row['id'] == 'avatar-llama')
        self.assertEqual((row['base_url'], row['context_length']), ('http://127.0.0.1:18481/v1', 131072))
        with _config_profile_scope('assistant-companion'):
            self.assertEqual(read_user_config_raw()['model']['base_url'], 'http://127.0.0.1:18481/v1')
        self.assertIs(sees_images('assistant-companion'), False)
        self.assertEqual(self.models.profile_reference('assistant-companion', 'avatar-llama', model),
                         self.models.model_ref('avatar-llama', model, 'avatar-llama'))

    def test_unsupported_upgrade_allows_only_team_rollback_and_preserves_native_state(self):
        from utils import atomic_json_write
        value = dict(self.models.read_configuration(), enabled=True)
        atomic_json_write(self.models.configuration_path(), value, mode=0o600)
        def native_state_snapshot():
            # Compare the native profile, config, credential, memory, session,
            # and runtime state the contract protects; ignore Hermes's own
            # ephemeral model-catalog caches and log/lock files.
            protected_dirs = {'profiles', 'runtime', 'memories', 'skills'}
            protected_files = {'config.yaml', 'SOUL.md', '.env', 'state.db', 'state.db-wal', 'state.db-shm'}
            return {
                str(p): p.read_bytes()
                for p in self.home.rglob('*')
                if p.is_file()
                and p.resolve() != self.models.configuration_path()
                and (
                    (len(p.relative_to(self.home).parts) == 1 and p.name in protected_files)
                    or p.relative_to(self.home).parts[0] in protected_dirs
                )
            }
        before = native_state_snapshot()
        class Companion:
            tasks = set(); offers = {}; runtime = {'attached': {}}
        bridge = self.models.ModelsBridge(Companion())
        with patch.object(self.models, 'qualified', return_value=False):
            status = asyncio.run(bridge.request({'operation': 'status'}))
            self.assertEqual(status['configuration'], value)
            self.assertFalse(status['capability']['management'])
            self.assertEqual(native_state_snapshot(), before)
            rejected = asyncio.run(bridge.request({'operation': 'configure', 'configuration': dict(value, enabled=False, goalMaxTurns=21)}))
            self.assertEqual(rejected['status'], 'unsupported')
            result = asyncio.run(bridge.request({'operation': 'configure', 'configuration': dict(value, enabled=False)}))
            self.assertEqual(result['status'], 'ok')
        self.assertFalse(self.models.read_configuration()['enabled'])
        if os.name == 'posix':
            self.assertEqual(self.models.configuration_path().stat().st_mode & 0o777, 0o600)
        self.assertEqual(native_state_snapshot(), before)

class LocalOllamaEndpointTests(unittest.TestCase):
    def test_only_the_loopback_ollama_api_is_local(self):
        import hermes_models
        for url in ('http://127.0.0.1:11434/v1', 'http://localhost:11434', 'http://[::1]:11434/v1/'):
            self.assertTrue(hermes_models.local_ollama_endpoint(url), url)
        for url in ('http://10.0.0.5:11434/v1', 'http://127.0.0.1:18435/inference/v1', 'http://127.0.0.1:11434/api', 'not a url', None):
            self.assertFalse(hermes_models.local_ollama_endpoint(url), url)


class ProviderErrorReasons(unittest.TestCase):
    """Pure classification: no Hermes install or network is needed."""
    def reason(self, **attrs):
        import hermes_models
        error = type('NotFoundError', (Exception,), {})('raw secret body')
        for key, value in attrs.items(): setattr(error, key, value)
        return hermes_models.provider_error_reason(error)

    def test_names_the_provider_failure_without_raw_text(self):
        self.assertIn('HTTP 404', self.reason(status_code=404))
        self.assertIn('Refresh models', self.reason(status_code=404))
        self.assertIn('Sign in again', self.reason(status_code=401))
        self.assertIn('server error', self.reason(status_code=503))
        self.assertNotIn('secret', self.reason(status_code=404))
        self.assertIsNone(self.reason())

    def test_relays_hermes_authored_http_exception_detail(self):
        import hermes_models
        error = type('HTTPException', (Exception,), {})('x')
        error.status_code = 400; error.detail = 'Model needs at least 64K context'
        self.assertEqual(hermes_models.provider_error_reason(error), 'Model needs at least 64K context')


if __name__ == '__main__': unittest.main()
