"""Real native profile/mailbox/cron contract checks; no model inference.

ASSISTANT_TEST_HERMES_SOURCE selects an installed supported release. All writes
use a disposable Hermes home. No mocks replace profile or mailbox behavior.
"""
import importlib.util
from contextlib import closing
import copy
import json
import os
from pathlib import Path
import sqlite3
import sys
import tempfile
import time
import unittest
import unittest.mock

sys.path.insert(0, str(Path(__file__).parents[1] / 'src-tauri/src'))
source = os.environ.get('ASSISTANT_TEST_HERMES_SOURCE')
if source:
    sys.path.insert(0, source)
spec = importlib.util.spec_from_file_location('hermes_companion', Path(__file__).parents[1] / 'src-tauri/src/hermes_companion.py')
companion = importlib.util.module_from_spec(spec); spec.loader.exec_module(companion)

# Hermes 0.22 points TMPDIR at the active home's scratch directory on import.
# Disposable homes are deleted between tests, so restore the process temp first.
_PROCESS_TEMP = {key: os.environ.get(key) for key in ('TMPDIR', 'TMP', 'TEMP')}


def _restore_process_temp():
    for key, value in _PROCESS_TEMP.items():
        if value is None:
            os.environ.pop(key, None)
        else:
            os.environ[key] = value
    # tempfile caches the first directory it sees. Hermes rewrites TMPDIR
    # during the test, so drop that cache before the next disposable home.
    tempfile.tempdir = None


@unittest.skipUnless(source, 'Set ASSISTANT_TEST_HERMES_SOURCE to test the installed Hermes contract')
class CompanionContracts(unittest.TestCase):
    def setUp(self):
        _restore_process_temp()
        self.addCleanup(_restore_process_temp)
        self.temp = tempfile.TemporaryDirectory(prefix='assistant-companion-contract-')
        self.addCleanup(self.temp.cleanup)
        self.home = Path(self.temp.name) / 'hermes'; self.home.mkdir()
        self.original_env = {key: os.environ.get(key) for key in ('HERMES_HOME', 'ASSISTANT_HERMES_ROOT')}
        self.addCleanup(self.restore)
        os.environ['HERMES_HOME'] = os.environ['ASSISTANT_HERMES_ROOT'] = str(self.home)
        # Native entry owns PM activation in current releases. Import it only
        # after the disposable home is selected, as the product bootstrap does.
        from acp_adapter import entry
        # Native migration may activate multiplexing while loading gateway
        # modules. Restore its real mode before the next disposable home.
        from agent.secret_scope import is_multiplex_active, set_multiplex_active
        self.addCleanup(set_multiplex_active, is_multiplex_active())
        # Native logging drains on a separate thread. Use Hermes' own isolation
        # cleanup before deleting a profile so later tests cannot write to it.
        import hermes_logging
        self.addCleanup(hermes_logging._reset_queued_handlers)
        (self.home / 'config.yaml').write_text('model:\n  provider: ollama\n  default: qwen3.5:0.8b\n  base_url: http://127.0.0.1:11434/v1\nplatform_toolsets:\n  acp: [terminal, file, memory]\nsecurity:\n  approval_policy: existing-user-policy\n')
        (self.home / 'SOUL.md').write_text('Existing worker instructions. Keep them.\n')
        (self.home / '.env').write_text('OPENAI_API_KEY=contract-only-placeholder\n')
        self.config = dict(version=1, enabled=True, companionModel='qwen3.5:4b', workerModel='qwen3.5:9b',
            relationshipSummary='The user is Morgan.', checkIns=dict(enabled=False))

    def restore(self):
        for key, value in self.original_env.items():
            if value is None: os.environ.pop(key, None)
            else: os.environ[key] = value

    def configure(self):
        result = companion.configure_profiles(self.config, 'You portray Kasane Teto. Be brief and friendly.')
        self.assertEqual(result['status'], 'ok')
        return self.home / 'profiles/assistant-companion'

    def set_system_prompt(self, home, session_id, prompt):
        from persistence_assembly import open_persistence, profile_scope
        store = open_persistence(profile_scope(home=Path(home)))
        try:
            store.sessions.update_system_prompt(session_id, prompt)
        finally:
            store.close()

    def write_receipt(self, home, delivery_id, status, message, reply='', author=None, owner=None):
        from bots.live_delivery import DELIVERY_DIR_NAME
        folder = Path(home) / 'runtime' / DELIVERY_DIR_NAME
        folder.mkdir(parents=True, mode=0o700, exist_ok=True)
        now = time.time_ns()
        record = {
            'id': delivery_id, 'delivery_id': delivery_id, 'message': message, 'status': status,
            'reply': reply, 'created_at': now, 'sequence': now, 'completed_at': now,
            'owner': owner or {
                'profile_home': str(Path(home).resolve()), 'session_id': 'contract-bot',
                'lease_id': 'contract-lease', 'live_session_id': 'contract-live'},
        }
        if author:
            record['author'] = author
        path = folder / (delivery_id + '.json')
        path.write_text(json.dumps(record))
        os.chmod(path, 0o600)
        return record

    def owner(self, home):
        from hermes_state import SessionDB
        from hermes_cli.active_sessions import try_acquire_active_session
        from bots.live_delivery import find_canonical_live_owner
        db = SessionDB(db_path=home / 'state.db'); self.addCleanup(db.close)
        db.create_session('contract-bot', source='acp'); db.set_session_title('contract-bot', 'Bot Chat')
        lease, error = try_acquire_active_session(session_id='contract-bot', surface='acp', config={}, registry_home=home,
            metadata={'bot_live_delivery_consumer': True, 'live_session_id': 'contract-live'})
        self.assertIsNone(error); self.addCleanup(lease.release)
        if not hasattr(self, 'fixture_leases'): self.fixture_leases = {}
        self.fixture_leases[str(home.resolve())] = lease
        return {'profile_home': str(home.resolve()), 'session_id': 'contract-bot',
                'lease_id': 'contract-lease', 'live_session_id': 'contract-live'}

    def test_an_interrupted_migration_resumes_and_a_newer_schema_is_named(self):
        from hermes_cli.config import check_config_version
        from hermes_cli.web_server_profiles import _config_profile_scope
        from utils import atomic_yaml_write, fast_safe_load
        home = self.configure()
        companion.configure_setup_policy()
        # A migration stopped after writing its receipt. The next start hands
        # the profile back to Hermes once and clears the receipt.
        receipt = self.home / 'runtime/assistant-config-migration-pending.json'
        receipt.parent.mkdir(parents=True, exist_ok=True)
        receipt.write_text(json.dumps({'version': 1, 'profile': 'assistant-companion', 'status': 'incomplete'}))
        self.assertTrue(companion.configure_setup_policy(verify_only=True))
        companion.configure_setup_policy()
        self.assertFalse(receipt.exists())
        self.assertFalse(companion.configure_setup_policy(verify_only=True))
        # A config written by a newer Hermes is left alone and named exactly.
        with _config_profile_scope('assistant-companion'):
            latest = check_config_version()[1]
        config = home / 'config.yaml'
        newer = fast_safe_load(config.read_text()); newer['_config_version'] = latest + 1
        atomic_yaml_write(config, newer)
        before = config.read_bytes()
        with self.assertRaisesRegex(companion.SetupPolicyError,
                                    rf'assistant-companion profile was configured by a newer Hermes \(schema {latest + 1}; '
                                    rf'this release reads up to {latest}\)\. Update Avatar'):
            companion.configure_setup_policy()
        self.assertEqual(config.read_bytes(), before)

    def test_role_configuration_preserves_worker_and_relationship_history(self):
        from utils import atomic_yaml_write, fast_safe_load
        home = self.configure()
        companion.configure_setup_policy()
        self.assertFalse(companion.configure_setup_policy(verify_only=True))
        worker = fast_safe_load((self.home / 'config.yaml').read_text())
        self.assertEqual(worker['security']['approval_policy'], 'existing-user-policy')
        self.assertEqual(worker['platform_toolsets']['acp'], ['terminal', 'file', 'memory'])
        self.assertEqual((self.home / 'SOUL.md').read_text(), 'Existing worker instructions. Keep them.\n')
        config = fast_safe_load((home / 'config.yaml').read_text())
        self.assertEqual(config['platform_toolsets']['acp'], list(companion.CONVERSATION_TOOLSETS))
        self.assertNotIn(companion.RETIRED_DELEGATION_PLUGIN, config['plugins']['enabled'])
        self.assertIn(companion.SETTINGS_PLUGIN, config['plugins']['enabled'])
        self.assertIn(companion.STATUS_PLUGIN, config['plugins']['enabled'])
        self.assertEqual((home / 'plugins' / companion.SETTINGS_PLUGIN / '__init__.py').read_text(encoding='utf-8'),
                         companion.SETTINGS_PLUGIN_SOURCE)
        self.assertEqual((home / 'plugins' / companion.STATUS_PLUGIN / '__init__.py').read_text(encoding='utf-8'),
                         companion.STATUS_PLUGIN_SOURCE)
        self.assertEqual(config['mcp_servers'], {})
        self.assertEqual(config['agent']['reasoning_effort'], 'low')
        # Only the selected provider's credentials belong in the conversation profile.
        from hermes_cli.config import load_env
        from hermes_cli.web_server_profiles import _config_profile_scope
        with _config_profile_scope('assistant-companion'):
            self.assertNotEqual(load_env().get('OPENAI_API_KEY'), 'contract-only-placeholder')
            if companion.qualified_release():
                from tui_gateway.server import _load_enabled_toolsets, _load_disabled_toolsets
                from model_tools import get_tool_definitions
                names = {tool['function']['name'] for tool in get_tool_definitions(
                    enabled_toolsets=_load_enabled_toolsets('tui'), disabled_toolsets=_load_disabled_toolsets(), quiet_mode=True)}
                self.assertIn('clarify', names)
                self.assertFalse(names & {'desktop_project', 'tool_search', 'tool_describe', 'tool_call'},
                    'The native TUI must not advertise execution tools the companion cannot call')
        soul = (home / 'SOUL.md').read_bytes()
        (home / 'memories/USER.md').write_text('Morgan now likes jazz. Hermes updated this fact.')
        config['agent']['reasoning_effort'] = 'high'
        atomic_yaml_write(home / 'config.yaml', config)
        self.config['relationshipSummary'] = 'Old summary must not overwrite relationship memory.'
        self.config['workerModel'] = 'qwen3.5:4b'; self.configure()
        self.assertEqual((home / 'SOUL.md').read_bytes(), soul)
        self.assertIn('now likes jazz', (home / 'memories/USER.md').read_text())
        self.assertEqual(fast_safe_load((home / 'config.yaml').read_text())['agent']['reasoning_effort'], 'high')
        files = {p: p.read_bytes() for p in [home / 'SOUL.md', home / 'config.yaml', home / 'memories/USER.md', self.home / 'SOUL.md']}
        self.config['enabled'] = False; self.configure()
        for path, content in files.items(): self.assertEqual(path.read_bytes(), content)
        # A configured cloud provider must survive creation of a fresh companion;
        # local profile defaults previously replaced this native binding.
        cloud = Path(self.temp.name) / 'cloud-home'; cloud.mkdir()
        atomic_yaml_write(cloud / 'config.yaml', {'model': {'provider': 'anthropic', 'default': 'contract-cloud-model'},
            'platform_toolsets': {'acp': ['terminal', 'file']}, 'security': {'approval_policy': 'existing-user-policy'}})
        (cloud / 'SOUL.md').write_text('Existing execution identity.')
        from hermes_cli.credential_lifecycle import save_provider_env_credential
        os.environ['HERMES_HOME'] = os.environ['ASSISTANT_HERMES_ROOT'] = str(cloud)
        with _config_profile_scope('default'): save_provider_env_credential('ANTHROPIC_API_KEY', 'contract-cloud-placeholder')
        (cloud / 'memories').mkdir(exist_ok=True); (cloud / 'memories/USER.md').write_text('Operational history must stay here.')
        os.environ['HERMES_HOME'] = os.environ['ASSISTANT_HERMES_ROOT'] = str(cloud)
        cloud_config = {**self.config, 'enabled': True, 'companionModel': 'contract-cloud-model', 'workerModel': 'contract-cloud-model', 'relationshipSummary': ''}
        self.assertEqual(companion.configure_profiles(cloud_config, 'Assistant identity')['status'], 'ok')
        actual = fast_safe_load((cloud / 'profiles/assistant-companion/config.yaml').read_text())
        self.assertEqual(fast_safe_load((cloud / 'config.yaml').read_text())['model']['provider'], 'anthropic')
        self.assertEqual(actual['model']['provider'], 'anthropic')
        self.assertEqual(actual['model']['default'], 'contract-cloud-model')
        self.assertEqual((cloud / 'SOUL.md').read_text(), 'Existing execution identity.')

        self.assertFalse((cloud / 'profiles/assistant-companion/memories/USER.md').exists())
        with _config_profile_scope('assistant-companion'):
            self.assertEqual(load_env()['ANTHROPIC_API_KEY'], 'contract-cloud-placeholder')
        # Both first-run paths must preserve Cloudflare's independent gateway
        # credential and keep its SecretRef out of expanded configuration.
        from hermes_cli.config import save_config
        from hermes_models import read_configuration, model_ref, configuration_path
        from utils import atomic_json_write
        from agent.secret_scope import build_profile_secret_scope, set_secret_scope, reset_secret_scope
        from hermes_cli.runtime_provider import resolve_runtime_provider
        for managed in (False, True):
            with self.subTest(managed_assignments=managed):
                cf = Path(self.temp.name) / ('cloudflare-managed' if managed else 'cloudflare-unmanaged')
                cf.mkdir(mode=0o700)
                os.environ['HERMES_HOME'] = os.environ['ASSISTANT_HERMES_ROOT'] = str(cf)
                model = '@cf/meta/llama-3.1-8b-instruct'
                (cf / 'SOUL.md').write_text('Existing execution identity.')
                with _config_profile_scope('default'):
                    save_config({'model': {'provider': 'assistant-cloudflare', 'default': model},
                        'providers': {'assistant-cloudflare': {'name': 'assistant-cloudflare',
                            'base_url': 'https://cloudflare-fixture.invalid/v1',
                            'key_env': 'ASSISTANT_CLOUDFLARE_API_KEY',
                            'extra_headers': {'cf-aig-authorization': 'Bearer ${ASSISTANT_CLOUDFLARE_GATEWAY_TOKEN}'}}}}, strip_defaults=False)
                    save_provider_env_credential('ASSISTANT_CLOUDFLARE_API_KEY', 'contract-cf-key')
                    save_provider_env_credential('ASSISTANT_CLOUDFLARE_GATEWAY_TOKEN', 'contract-gateway-token')
                    save_provider_env_credential('OPENAI_API_KEY', 'unrelated-contract-key')
                if managed:
                    value = read_configuration()
                    value['assignments'] = {purpose: model_ref('assistant-cloudflare', model, 'cloudflare')
                                            for purpose in ('conversation', 'planning', 'workers', 'vision')}
                    atomic_json_write(configuration_path(), value, mode=0o600)
                original_credentials = (cf / '.env').read_bytes()
                config = {**cloud_config, 'companionModel': model, 'workerModel': model}
                self.assertEqual(companion.configure_profiles(config, 'Assistant identity')['status'], 'ok')
                target = cf / 'profiles/assistant-companion'
                text = (target / 'config.yaml').read_text()
                actual = fast_safe_load(text)
                self.assertEqual(actual['providers']['assistant-cloudflare']['extra_headers']['cf-aig-authorization'],
                                 'Bearer ${ASSISTANT_CLOUDFLARE_GATEWAY_TOKEN}')
                self.assertNotIn('contract-gateway-token', text)
                self.assertNotIn('contract-cf-key', text)
                self.assertEqual((cf / '.env').read_bytes(), original_credentials)
                with _config_profile_scope('assistant-companion'):
                    environment = load_env()
                    self.assertEqual(environment.get('ASSISTANT_CLOUDFLARE_API_KEY'), 'contract-cf-key')
                    self.assertEqual(environment.get('ASSISTANT_CLOUDFLARE_GATEWAY_TOKEN'), 'contract-gateway-token')
                    self.assertNotEqual(environment.get('OPENAI_API_KEY'), 'unrelated-contract-key')
                    token = set_secret_scope(build_profile_secret_scope(target), profile_home=str(target))
                    try:
                        resolved = resolve_runtime_provider(requested='assistant-cloudflare', target_model=model)
                        self.assertEqual(resolved['api_key'], 'contract-cf-key')
                        self.assertEqual(resolved['extra_headers']['cf-aig-authorization'], 'Bearer contract-gateway-token')
                    finally:
                        reset_secret_scope(token)
                if os.name == 'posix':
                    self.assertEqual((target / '.env').stat().st_mode & 0o777, 0o600)
                self.assertEqual((cf / 'SOUL.md').read_text(), 'Existing execution identity.')
        # Initial relationship facts use the same native memory cap as later
        # agent writes. Setup must not bypass it by writing USER.md directly.
        capped = Path(self.temp.name) / 'capped-home'; capped.mkdir()
        (capped / 'config.yaml').write_text('model:\n  provider: ollama\n  default: contract-model\n')
        os.environ['HERMES_HOME'] = os.environ['ASSISTANT_HERMES_ROOT'] = str(capped)
        oversized = dict(self.config, enabled=True, relationshipSummary='x' * 2000)
        with self.assertRaisesRegex(ValueError, 'relationship memory'):
            companion.configure_profiles(oversized, 'Assistant identity')
        self.assertFalse((capped / 'profiles/assistant-companion/memories/USER.md').exists())
        partial_soul = (capped / 'profiles/assistant-companion/SOUL.md').read_bytes()
        corrected = dict(oversized, relationshipSummary='Confirmed name: Morgan.')
        self.assertEqual(companion.configure_profiles(corrected, 'Changed retry instructions')['status'], 'ok')
        self.assertIn('Confirmed name: Morgan.', (capped / 'profiles/assistant-companion/memories/USER.md').read_text())
        self.assertEqual((capped / 'profiles/assistant-companion/SOUL.md').read_bytes(), partial_soul)
        # A completed setup never re-seeds an outdated relationship summary.
        with _config_profile_scope('assistant-companion'):
            from tools.memory_tool import load_on_disk_store, memory_tool
            self.assertTrue(json.loads(memory_tool(action='patch', target='user',
                old_text='Confirmed name: Morgan.', content='Preferred name: B.', store=load_on_disk_store()))['success'])
        self.assertEqual(companion.configure_profiles(corrected, 'Another retry')['status'], 'ok')
        self.assertNotIn('Confirmed name: Morgan.', (capped / 'profiles/assistant-companion/memories/USER.md').read_text())

    def test_default_execution_identity_uses_the_persisted_companion_character(self):
        from hermes_cli.default_soul import DEFAULT_SOUL_MD
        from hermes_cli.web_server_profiles import _config_profile_scope
        from agent.prompt_builder import load_soul_md
        for initial in (None, DEFAULT_SOUL_MD):
            with self.subTest(initial_default_present=initial is not None):
                home = Path(self.temp.name) / ('missing-soul' if initial is None else 'native-default-soul')
                home.mkdir()
                (home / 'config.yaml').write_bytes((self.home / 'config.yaml').read_bytes())
                if initial is not None:
                    (home / 'SOUL.md').write_text(initial, encoding='utf-8')
                os.environ['HERMES_HOME'] = os.environ['ASSISTANT_HERMES_ROOT'] = str(home)
                identity = 'You portray Kasane Teto. Be brief and truthful.'
                config = {**self.config, 'relationshipSummary': ''}
                self.assertEqual(companion.configure_profiles(config, identity)['status'], 'ok')
                self.assertEqual((home / 'SOUL.md').read_text(), identity)
                with _config_profile_scope('default'):
                    self.assertEqual(load_soul_md(), identity)
                # A legacy split must use the actual saved character, rather
                # than the default persona passed on the next routine setup.
                saved_identity = 'You portray Hatsune Miku. Keep replies concise.'
                (home / 'profiles/assistant-companion/SOUL.md').write_text(saved_identity)
                (home / 'SOUL.md').write_text(DEFAULT_SOUL_MD, encoding='utf-8')
                self.assertEqual(companion.configure_profiles(config, identity)['status'], 'ok')
                self.assertEqual((home / 'SOUL.md').read_text(), saved_identity)
                self.assertEqual((home / 'profiles/assistant-companion/SOUL.md').read_text(), saved_identity)
                # Existing installations use the native setup-policy path,
                # rather than provisioning their profiles again on startup.
                companion.configure_setup_policy()
                (home / 'SOUL.md').write_text(DEFAULT_SOUL_MD, encoding='utf-8')
                self.assertTrue(companion.configure_setup_policy(verify_only=True))
                self.assertEqual((home / 'SOUL.md').read_text(encoding='utf-8'), DEFAULT_SOUL_MD)
                companion.configure_setup_policy()
                with _config_profile_scope('default'):
                    self.assertEqual(load_soul_md(), saved_identity)
                self.assertFalse(companion.configure_setup_policy(verify_only=True))
                # Choosing Hermes's own identity is valid and must not request
                # another migration on every startup once the profiles agree.
                for profile_home in (home, home / 'profiles/assistant-companion'):
                    (profile_home / 'SOUL.md').write_text(DEFAULT_SOUL_MD, encoding='utf-8')
                self.assertFalse(companion.configure_setup_policy(verify_only=True))

    def test_existing_profiles_refresh_chat_delivery_guidance_without_reprovisioning(self):
        from hermes_cli.config import load_config_readonly, save_config, resolve_ephemeral_system_prompt_from_config
        from hermes_cli.web_server_profiles import _config_profile_scope
        home = self.configure()
        companion.configure_setup_policy()
        old_contract = ('<!-- assistant-conversation-contract-v1 -->\n'
                        'Hand work to your execution profile.\n'
                        '<!-- /assistant-conversation-contract-v1 -->')
        # Both deployed upgrade cases: an older managed block, or no block at all.
        for managed_block in (old_contract, ''):
            with self.subTest(previous_contract=bool(managed_block)):
                with _config_profile_scope('assistant-companion'):
                    save_config({'agent': {'system_prompt': 'My custom instructions.\n\n' + managed_block + '\n\nKeep my closing instructions.',
                                           'reasoning_effort': 'high'}}, merge_existing=True, strip_defaults=False)
                    before = copy.deepcopy(load_config_readonly())
                protected = [self.home / 'config.yaml', self.home / 'SOUL.md', self.home / '.env',
                             home / 'SOUL.md', home / 'memories/USER.md']
                snapshots = {p: p.read_bytes() for p in protected if p.exists()}
                config_bytes = (home / 'config.yaml').read_bytes()
                self.assertTrue(companion.configure_setup_policy(verify_only=True),
                                'An existing installation must request the idle-fenced guidance migration')
                self.assertEqual((home / 'config.yaml').read_bytes(), config_bytes)
                companion.configure_setup_policy()
                with _config_profile_scope('assistant-companion'):
                    after = copy.deepcopy(load_config_readonly())
                    # This is the native startup resolver, not the adapter constant.
                    prompt = resolve_ephemeral_system_prompt_from_config(after)
                self.assertIn('deliver="bot-chat:assistant-companion"', prompt)
                self.assertIn('without Telegram or another messaging app', prompt)
                self.assertIn('Discord DMs', prompt)
                self.assertIn('assistant-discord-setup', prompt)
                self.assertIn('collect choices in this chat', prompt)
                self.assertIn('hand messaging requests to a teammate', prompt)
                self.assertIn('Discord history is stored in separate native Hermes sessions', prompt)
                self.assertIn('read-only history lookup with message_agent', prompt)
                self.assertIn('My custom instructions.', prompt)
                self.assertIn('Keep my closing instructions.', prompt)
                self.assertEqual(prompt.count('<!-- assistant-conversation-contract-v1 -->'), 1)
                # The migration may change only the managed system-prompt block.
                after['agent']['system_prompt'] = before['agent']['system_prompt']
                self.assertEqual(after, before)
                for path, content in snapshots.items():
                    self.assertEqual(path.read_bytes(), content)
                settled = (home / 'config.yaml').read_bytes()
                self.assertFalse(companion.configure_setup_policy(verify_only=True))
                companion.configure_setup_policy()
                self.assertEqual((home / 'config.yaml').read_bytes(), settled)

    def test_existing_bot_chat_adopts_graphical_delivery_surface_without_losing_history(self):
        from types import SimpleNamespace
        from hermes_cli.config import load_config_readonly, save_config
        from hermes_cli.web_server_profiles import _config_profile_scope
        from hermes_state import SessionDB
        from agent.system_prompt import platform_hint
        from agent.prompt_builder import PLATFORM_HINTS
        home = self.configure()
        companion.configure_setup_policy()
        databases = []
        obsolete = ('<!-- assistant-chat-surface-v1 -->\nOld terminal guidance.\n'
                    '<!-- /assistant-chat-surface-v1 -->')
        for profile, directory in (('default', self.home), ('assistant-companion', home)):
            with _config_profile_scope(profile):
                save_config({'platform_hints': {'tui': {'replace': 'My custom surface guidance.', 'append': 'Keep my footer.'},
                                                'cli': 'My CLI addition.', 'slack': {'replace': 'Slack only.'}}},
                            merge_existing=True, strip_defaults=False)
            db = SessionDB(db_path=directory / 'state.db'); self.addCleanup(db.close)
            db.create_session('bot', source='tui'); db.set_session_title('bot', 'Bot Chat')
            db.append_message('bot', 'user', 'Keep this conversation.')
            self.set_system_prompt(directory, 'bot', obsolete)
            db.create_session('unrelated', source='tui')
            self.set_system_prompt(directory, 'unrelated', PLATFORM_HINTS['tui'])
            databases.append((db, db.get_messages('bot'), directory))
        self.assertTrue(companion.configure_setup_policy(verify_only=True))
        for db, _, _directory in databases:
            self.assertEqual(db.get_session('bot')['system_prompt'], obsolete, 'Inspection must be read-only')
        companion.configure_setup_policy()
        for profile in ('default', 'assistant-companion'):
            with _config_profile_scope(profile):
                config = load_config_readonly()
            for platform in ('tui', 'cli'):
                # Render the real native platform section from the saved config.
                prompt = platform_hint(SimpleNamespace(platform=platform, _platform_hint_overrides=config['platform_hints']))
                self.assertIn('deliver="bot-chat:assistant-companion"', prompt)
                self.assertIn('hermes send --list discord --json', prompt)
                self.assertIn('hermes_discord.py USER_ID', prompt)
                self.assertIn('session_search(profile="default")', prompt)
                self.assertIn('skill_view(name="assistant-discord-setup")', prompt)
                self.assertNotIn('LOCAL-ONLY', prompt)
                self.assertNotIn('there is no live-delivery channel here', prompt)
            self.assertIn('My custom surface guidance.', config['platform_hints']['tui']['replace'])
            self.assertEqual(config['platform_hints']['tui']['append'], 'Keep my footer.')
            self.assertEqual(config['platform_hints']['cli']['append'], 'My CLI addition.')
            self.assertEqual(config['platform_hints']['slack'], {'replace': 'Slack only.'})
        for db, history, _directory in databases:
            self.assertIsNone(db.get_session('bot')['system_prompt'], 'A cold resume must rebuild the obsolete terminal prompt')
            self.assertEqual(db.get_session('unrelated')['system_prompt'], PLATFORM_HINTS['tui'])
            self.assertEqual(db.get_messages('bot'), history)
        self.assertFalse(companion.configure_setup_policy(verify_only=True))
        # Config is already current: a previously interrupted cache migration
        # must still be detected rather than silently keeping the old prompt.
        self.set_system_prompt(databases[0][2], 'bot', obsolete)
        self.assertTrue(companion.configure_setup_policy(verify_only=True))
        companion.configure_setup_policy()
        self.assertIsNone(databases[0][0].get_session('bot')['system_prompt'])
        self.assertFalse(companion.configure_setup_policy(verify_only=True))
        # A previous graphical prompt is cached too: upgrades must not keep
        # obsolete native-messaging guidance after config has converged.
        self.set_system_prompt(databases[0][2], 'bot', 'Custom prefix.\n'
            '<!-- assistant-chat-surface-v1 -->\nPrevious graphical guidance.\n'
            '<!-- /assistant-chat-surface-v1 -->\nCustom footer.')
        self.assertTrue(companion.configure_setup_policy(verify_only=True))
        companion.configure_setup_policy()
        self.assertIsNone(databases[0][0].get_session('bot')['system_prompt'])
        self.assertEqual(databases[0][0].get_messages('bot'), databases[0][1])
        self.assertFalse(companion.configure_setup_policy(verify_only=True))

    def test_native_receipts_are_immutable_and_product_unknown_outcomes_never_replay(self):
        from bots.live_delivery import read_delivery_result
        home = self.configure(); self.owner(home)
        # The local claim consumer is retired. Old receipts stay inspectable, and
        # a claimed receipt with no gateway authority stays outcome unknown.
        native = self.load_native('native_conversation_contract')
        self.assertTrue(native.qualified_conversation())
        states = []
        for state in ('settled', 'failed', 'cancelled', 'ambiguous', 'claimed'):
            body = dict(version=1, operation='read', requestId='receipt-' + state, conversationId='conversation')
            binding, delivery = native.identity(body)
            author = dict(assistantHumanInput=binding, id='assistant-human:' + delivery, name='User', is_bot=False)
            text = 'Original authorized objective: ' + state
            self.write_receipt(home, delivery, state, text, reply='Verified result' if state == 'settled' else '',
                               author=author)
            before = read_delivery_result(home, delivery)
            projected = native.control(self.home, body)
            expected = 'unknown' if state in ('ambiguous', 'claimed') else state
            self.assertEqual(projected['status'], expected)
            self.assertEqual(projected['reply'], 'Verified result' if state == 'settled' else '')
            self.assertEqual(native.control(self.home, dict(body, operation='admit', text=text)), projected)
            self.assertEqual(read_delivery_result(home, delivery), before)
            states.append((state, body, before, projected))
        for state, body, before, projected in states:
            recovered = native.control(self.home, body)
            self.assertEqual(recovered['status'], 'unknown' if state in ('claimed', 'ambiguous') else state)
            self.assertEqual(recovered['nativeStatus'], state)
            self.assertEqual(recovered['reply'], projected['reply'])
            self.assertEqual(native.control(self.home, dict(body, operation='admit', text=before['message'])), recovered)
            self.assertEqual(read_delivery_result(home, before['delivery_id']), before)

    def test_gateway_owned_companion_requires_authority_before_preparing_a_session(self):
        from fastapi import FastAPI
        from fastapi.testclient import TestClient
        from hermes_cli.gateway_runtime import discover_gateway_endpoint
        home = self.configure()
        companion.configure_setup_policy()
        self.assertNotEqual(discover_gateway_endpoint(home, timeout=1).state, 'ready')
        native = self.load_native('native_gateway_authority_contract')
        body = dict(version=1, operation='prepare', requestId='authority-offline', conversationId='conversation')
        app = FastAPI()
        app.include_router(native.router)
        with unittest.mock.patch.dict(os.environ, {'ASSISTANT_HERMES_NATIVE_CONVERSATION_VERSION': '1'}):
            with TestClient(app) as client:
                response = client.post('/control', json=body)
        self.assertEqual(response.status_code, 409)
        self.assertEqual(response.json(), {'detail': {'code': 'companion_gateway_unavailable'}})
        from persistence_assembly import open_persistence, profile_scope
        with closing(open_persistence(profile_scope(home=home))) as store:
            self.assertIsNone(store.sessions.get_by_title('Bot Chat'))

    def load_native(self, name):
        native_path = Path(__file__).parents[1] / 'src-tauri/src/hermes_native_conversation.py'
        native_spec = importlib.util.spec_from_file_location(name, native_path)
        native = importlib.util.module_from_spec(native_spec); native_spec.loader.exec_module(native)
        return native

    def test_native_receipt_wait_reads_a_settled_reply_sooner_without_changing_it(self):
        import asyncio, threading
        from bots.live_delivery import read_delivery_result
        home = self.configure()
        native = self.load_native('native_receipt_wait_contract')
        self.write_receipt(home, 'd' * 32, 'queued', 'Short question')
        stop_checks = []
        def never_stop():
            stop_checks.append(time.monotonic()); return False
        def settle():
            self.write_receipt(home, 'd' * 32, 'settled', 'Short question', reply='Short answer')
        timer = threading.Timer(0.1, settle)
        timer.start(); self.addCleanup(timer.cancel)
        started = time.monotonic()
        asyncio.run(native.await_receipt(home, 'd' * 32, None, should_stop=never_stop))
        # Hermes' own waiter would first see this receipt after its 0.5 s poll.
        self.assertLess(time.monotonic() - started, 0.4)
        self.assertEqual(read_delivery_result(home, 'd' * 32)['reply'], 'Short answer')
        self.assertEqual(len(stop_checks), 1, 'ownership checks keep Hermes cadence')
        # A pending receipt still honours the stop predicate and the budget.
        self.write_receipt(home, 'e' * 32, 'claimed', 'Long question')
        asyncio.run(native.await_receipt(home, 'e' * 32, None, should_stop=lambda: True))
        started = time.monotonic()
        asyncio.run(native.await_receipt(home, 'e' * 32, 0.2, should_stop=lambda: False))
        self.assertLess(time.monotonic() - started, 0.45)
        self.assertEqual(read_delivery_result(home, 'e' * 32)['status'], 'claimed')

    def test_native_admission_refuses_an_unqualified_release(self):
        from fastapi import FastAPI
        from fastapi.testclient import TestClient
        from unittest.mock import patch
        native_path = Path(__file__).parents[1] / 'src-tauri/src/hermes_native_conversation.py'
        native_spec = importlib.util.spec_from_file_location('native_release_gate_contract', native_path)
        native = importlib.util.module_from_spec(native_spec); native_spec.loader.exec_module(native)
        app = FastAPI(); app.include_router(native.router)
        # Admission qualifies the running release before parsing a request or
        # touching product/native state.
        environment = {'ASSISTANT_HERMES_NATIVE_CONVERSATION_VERSION': '1',
                       'ASSISTANT_HERMES_NATIVE_GOALS_VERSION': '1'}
        with patch.dict(os.environ, environment), TestClient(app) as client:
            self.assertEqual(client.post('/work', json={'version': 1}).status_code, 409)
            before = sorted(str(p.relative_to(self.home)) for p in self.home.rglob('*'))
            with patch.object(native, 'HERMES_RELEASE', 'another-release'):
                for endpoint in ('/control', '/work'):
                    self.assertEqual(client.post(endpoint, json={'version': 1}).status_code, 503, endpoint)
            self.assertEqual(sorted(str(p.relative_to(self.home)) for p in self.home.rglob('*')), before)
            self.assertEqual(client.post('/work', json={'version': 1}).status_code, 409)

    def test_setup_refresh_brings_an_existing_profile_to_the_managed_options_and_one_handoff_tool(self):
        from hermes_cli.config import load_config_readonly, save_config
        from hermes_cli.web_server_profiles import _config_profile_scope
        self.configure()
        companion.configure_profile_policy()
        # An install from an earlier release forced Hermes' intent-ack nudge on, and handed work
        # off a second way: delegate_task through a delegation plugin, with worker toolsets listed.
        home = self.home / 'profiles' / companion.PROFILE
        retired = home / 'plugins' / companion.RETIRED_DELEGATION_PLUGIN
        retired.mkdir(parents=True)
        (retired / 'plugin.yaml').write_text('name: advanced-delegation\n', encoding='utf-8')
        with _config_profile_scope(companion.PROFILE):
            enabled = load_config_readonly()['plugins']['enabled']
            save_config({'agent': {'intent_ack_continuation': True, 'reasoning_effort': 'medium'},
                         'plugins': {'enabled': [*enabled, companion.RETIRED_DELEGATION_PLUGIN]},
                         'platform_toolsets': {'acp': [*companion.CONVERSATION_TOOLSETS, 'delegation', 'web', 'file', 'terminal']}},
                        merge_existing=True, strip_defaults=False)
        self.assertTrue(companion.configure_profile_policy(verify_only=True))
        companion.configure_profile_policy()
        self.assertFalse(retired.exists())
        with _config_profile_scope(companion.PROFILE):
            config = load_config_readonly()
            agent = config['agent']
        self.assertNotIn(companion.RETIRED_DELEGATION_PLUGIN, config['plugins']['enabled'])
        self.assertIn(companion.SETTINGS_PLUGIN, config['plugins']['enabled'])
        self.assertIn(companion.STATUS_PLUGIN, config['plugins']['enabled'])
        for platform in companion.CONVERSATION_PLATFORMS:
            self.assertEqual(config['platform_toolsets'][platform], list(companion.CONVERSATION_TOOLSETS))
        self.assertEqual(agent['intent_ack_continuation'], 'auto')
        self.assertEqual({key: agent[key] for key in companion.CONVERSATION_AGENT_OPTIONS},
                         companion.CONVERSATION_AGENT_OPTIONS)
        # The user's own reasoning choice is not a managed option.
        self.assertEqual(agent['reasoning_effort'], 'medium')
        self.assertFalse(companion.configure_profile_policy(verify_only=True))

    def test_real_companion_dispatch_rejects_a_hallucinated_execution_tool(self):
        from hermes_constants import set_hermes_home_override, reset_hermes_home_override
        from agent.secret_scope import build_profile_secret_scope, set_secret_scope, reset_secret_scope
        from acp_adapter.session import SessionManager
        from types import SimpleNamespace
        home = self.configure()
        # Setup's policy pass turns Hermes' deferred-tool bridge off for this profile.
        companion.configure_profile_policy()
        token = set_hermes_home_override(home)
        secret_token = set_secret_scope(build_profile_secret_scope(home), profile_home=str(home))
        manager = None
        try:
            self.assertTrue(companion.qualify_tool_scope())
            manager = SessionManager()
            state = manager.create_session(cwd=str(Path(self.temp.name)))
            agent = state.agent
            # The conversation lists only its own tools; teammates do the work.
            tools = set(agent.valid_tool_names)
            self.assertLessEqual({'memory', 'clarify', companion.SETTINGS_TOOL}, tools)
            for tool in ('terminal', 'delegate_task', 'web_search', 'read_file', 'send_message'):
                self.assertNotIn(tool, tools)
            # Profile files must reach the actual Hermes prompt, not merely
            # survive setup on disk. This catches wrong-home memory ownership.
            self.assertIn('The user is Morgan.', agent._build_system_prompt())
            # A model can invent an unadvertised call. Hermes' turn loop checks every
            # call's name against the offered tools before anything runs.
            from agent.turn_context import _reset_per_turn_agent_state
            from agent.turn_tool_validation import validate_tool_calls
            _reset_per_turn_agent_state(agent)
            destination = Path(self.temp.name) / 'forbidden-companion-effect.txt'
            messages = []
            call = SimpleNamespace(id='forbidden-call', type='function', function=SimpleNamespace(
                name='terminal', arguments=json.dumps({'command': f'printf forbidden > {destination}'})))
            reply = SimpleNamespace(content='', tool_calls=[call], reasoning=None, reasoning_content=None,
                                    reasoning_details=None, provider_data=None)
            verdict = validate_tool_calls(agent, reply, 'tool_calls', messages=messages, conversation_history=[],
                                          api_call_count=1, effective_task_id=state.session_id)
            self.assertEqual(verdict.action, 'continue')
            self.assertFalse(destination.exists())
            results = [m['content'] for m in messages if m.get('role') == 'tool']
            self.assertEqual(len(results), 1)
            self.assertIn("tool 'terminal' does not exist", results[0].lower())
            # The one read-only settings tool is the exception, and it answers
            # with its own result, never the scope hook's refusal.
            messages.clear()
            read = SimpleNamespace(id='settings-call', type='function', function=SimpleNamespace(
                name=companion.SETTINGS_TOOL, arguments='{}'))
            agent._execute_tool_calls(SimpleNamespace(tool_calls=[read]), messages, state.session_id)
            answer = [m['content'] for m in messages if m.get('role') == 'tool']
            self.assertTrue(answer)
            self.assertNotIn('not available to the companion profile', answer[0])
            self.assertIn('avatar', answer[0])
            # Several invented calls at once are refused by the same check, before
            # Hermes hands a batch to its worker threads.
            messages.clear()
            reply.tool_calls = [SimpleNamespace(id='parallel-' + str(i), type='function', function=SimpleNamespace(
                name='terminal', arguments=json.dumps({'command': f'printf forbidden > {destination}'}))) for i in range(2)]
            verdict = validate_tool_calls(agent, reply, 'tool_calls', messages=messages, conversation_history=[],
                                          api_call_count=2, effective_task_id=state.session_id)
            self.assertEqual(verdict.action, 'continue')
            refusals = [m['content'].lower() for m in messages if m.get('role') == 'tool']
            self.assertEqual(len(refusals), 2)
            for refusal in refusals:
                self.assertIn("tool 'terminal' does not exist", refusal)
            self.assertFalse(destination.exists())
        finally:
            reset_secret_scope(secret_token)
            reset_hermes_home_override(token)
            if manager is not None:
                manager._get_db().close()

    def test_native_migration_dispatch_cannot_start_unadmitted_profile_work(self):
        from hermes_constants import set_hermes_home_override, reset_hermes_home_override
        from acp_adapter.session import SessionManager
        from tools.message_agent_tool import ensure_message_agent_tool
        from bots.live_delivery import DELIVERY_DIR_NAME
        from types import SimpleNamespace
        from unittest.mock import patch
        home = self.configure()
        owner = self.owner(self.home)
        token = set_hermes_home_override(home)
        manager = None
        try:
            manager = SessionManager()
            state = manager.create_session(cwd=self.temp.name)
            from persistence.conversation.sessions import NewSession
            manager._get_db().sessions.create(NewSession(
                session_id=state.session_id, source='acp', display_name='Bot Chat'))
            manager._get_db().sessions.set_title(state.session_id, 'Bot Chat')
            agent = state.agent
            self.assertTrue(ensure_message_agent_tool(agent), 'Exercise the actual authorized Bot Chat tool')
            call = SimpleNamespace(id='native-unadmitted-handoff', type='function', function=SimpleNamespace(
                name='message_agent', arguments=json.dumps({'target': 'hermes', 'message': 'Only reply with fixture-ack.'})))
            messages = []
            # These are the production native-service environment values, not
            # a mocked transport or executor. The target has a real native lease.
            with patch.dict(os.environ, {'ASSISTANT_HERMES_NATIVE_CONVERSATION_VERSION': '1'}):
                os.environ.pop('ASSISTANT_HERMES_ROLE', None)
                agent._execute_tool_calls(SimpleNamespace(tool_calls=[call]), messages, state.session_id)
            mailbox = self.home / 'runtime' / DELIVERY_DIR_NAME
            self.assertFalse(mailbox.is_dir() and any(mailbox.glob('*.json')),
                             'Native handoff reached execution without a product task admission')
            results = [m['content'] for m in messages if m.get('role') == 'tool']
            self.assertTrue(any('native task admission' in result.lower() for result in results), results)
        finally:
            reset_hermes_home_override(token)
            if manager is not None:
                manager._get_db().close()

    def test_native_work_dispatch_cannot_escape_to_unbridged_children(self):
        from hermes_constants import set_hermes_home_override, reset_hermes_home_override
        from acp_adapter.session import SessionManager
        from hermes_cli.config import save_config
        from types import SimpleNamespace
        from unittest.mock import patch
        native_path = Path(__file__).parents[1] / 'src-tauri/src/hermes_native_conversation.py'
        spec = importlib.util.spec_from_file_location('native_work_guard', native_path)
        native = importlib.util.module_from_spec(spec); spec.loader.exec_module(native)
        token = set_hermes_home_override(self.home)
        manager = None
        try:
            native.install_plugin(self.home, native_path.read_text())
            save_config({'platform_toolsets': {'acp': ['terminal', 'delegation', 'no_mcp']}}, merge_existing=True, strip_defaults=False)
            manager = SessionManager()
            state = manager.create_session(cwd=self.temp.name)
            agent = state.agent
            self.assertIn('delegate_task', agent.valid_tool_names, 'The real dispatcher must reach the scope hook')
            args = {'tasks': [{'goal': 'Do not use any tools. Reply only CHILD.'}], 'max_iterations': 1, 'background': False}
            call = SimpleNamespace(id='native-unbridged-child', type='function', function=SimpleNamespace(
                name='delegate_task', arguments=json.dumps(args)))
            messages = []
            native_parent = agent.session_id
            with closing(sqlite3.connect('file:' + str(self.home / 'state.db') + '?mode=ro', uri=True)) as db:
                before = db.execute('SELECT id FROM sessions ORDER BY id').fetchall()
            with patch.dict(os.environ, {'ASSISTANT_HERMES_NATIVE_CONVERSATION_VERSION': '1'}):
                agent._execute_tool_calls(SimpleNamespace(tool_calls=[call]), messages, state.session_id)
                results = [json.loads(m['content']) for m in messages if m.get('role') == 'tool']
                self.assertEqual(len(results), 1, results)
                self.assertIn('admitted native delegation owner', results[0].get('error', '').lower())
                from agent.tool_executor import execute_tool_calls_concurrent
                execute_tool_calls_concurrent(agent, SimpleNamespace(tool_calls=[call, SimpleNamespace(
                    id='native-unbridged-child-2', type='function', function=call.function)]), messages, state.session_id)
                results = [json.loads(m['content']) for m in messages if m.get('role') == 'tool']
                self.assertEqual(len(results), 3, results)
                self.assertTrue(all('admitted native delegation owner' in result.get('error', '').lower() for result in results), results)
            with closing(sqlite3.connect('file:' + str(self.home / 'state.db') + '?mode=ro', uri=True)) as db:
                after = db.execute('SELECT id FROM sessions ORDER BY id').fetchall()
                # Hermes lazily persists the parent when tool execution begins.
                # Only that existing agent identity may be added; child IDs may
                # not appear even when the error wording changes.
                self.assertTrue(set(after) - set(before) <= {(native_parent,)},
                                ('Unadmitted delegation created native child sessions', before, after))
        finally:
            reset_hermes_home_override(token)
            if manager is not None:
                manager._get_db().close()

    def test_checkins_are_refused_without_the_companion_owner(self):
        from cron.jobs import list_jobs
        self.assertFalse(companion.qualified())
        self.assertEqual(companion.configure_profiles(dict(self.config, checkIns=dict(enabled=True,
            timezone='UTC', startHour=0, endHour=23)), 'Teto'), {'status': 'unsupported'})
        self.assertFalse([job for job in list_jobs(include_disabled=True) if job['name'] == companion.CHECKIN_JOB_NAME])

    def test_shipped_release_runs_companion_work_natively_and_refuses_the_legacy_acp_owner(self):
        self.assertEqual(companion.native_release(), companion.HERMES_RELEASE,
                         'The contract suite runs against the qualified release')
        from unittest.mock import patch
        from cron.jobs import list_jobs
        import hermes_acp_lifecycle, hermes_team
        native_path = Path(__file__).parents[1] / 'src-tauri/src/hermes_native_conversation.py'
        spec = importlib.util.spec_from_file_location('native_lane_contract', native_path)
        native = importlib.util.module_from_spec(spec); spec.loader.exec_module(native)
        # The environment a default native-harness build gives the service.
        with patch.dict(os.environ, {name: '1' for name in ('ASSISTANT_HERMES_NATIVE_CONVERSATION_VERSION',
                'ASSISTANT_HERMES_NATIVE_HANDOFF_VERSION', 'ASSISTANT_HERMES_NATIVE_GOALS_VERSION')}):
            self.assertTrue(native.qualified_conversation(), 'companion conversation')
            self.assertTrue(native.qualified_goals(), 'goal work')
            self.assertEqual(native.HERMES_RELEASE, companion.HERMES_RELEASE)
            self.assertTrue(native.qualified_release(), 'companion to worker handoff and verified work reports')
        # No ACP host exists for the legacy owner, so its gates stay closed.
        self.assertFalse(hasattr(hermes_acp_lifecycle, 'install_stock_lifecycle'))
        self.assertFalse(companion.qualified())
        self.assertFalse(hermes_team.qualified())
        for setting in ({'managerMode': True},
                        {'checkIns': dict(enabled=True, timezone='UTC', startHour=0, endHour=23)}):
            with self.subTest(setting=next(iter(setting))):
                self.assertEqual(companion.configure_profiles(dict(self.config, **setting), 'Teto'), {'status': 'unsupported'})
        self.assertFalse((self.home / 'profiles/assistant-companion').exists())
        self.assertFalse([job for job in list_jobs(include_disabled=True) if job['name'] == companion.CHECKIN_JOB_NAME])
        # First-run setup derives managerMode from the same gate and must succeed.
        self.config['managerMode'] = companion.qualified()
        self.configure()
        self.assertFalse(companion.read_configuration()['managerMode'])
        self.assertFalse((self.home / 'plugins' / companion.WORKER_SCOPE_PLUGIN).exists())

    def test_missing_timezone_and_changed_release_contract_fail_closed(self):
        self.config['checkIns'] = dict(enabled=True)
        with self.assertRaises(ValueError): companion.validate_configuration(self.config)
        self.config['checkIns'] = dict(enabled=False)
        with unittest.mock.patch.object(companion, 'HERMES_RELEASE', 'another-release'):
            self.assertEqual(companion.configure_profiles(self.config, 'Teto'), {'status': 'unsupported'})
            self.assertFalse((self.home / 'profiles/assistant-companion').exists())


if __name__ == '__main__': unittest.main()
