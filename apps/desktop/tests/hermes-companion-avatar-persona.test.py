"""Builtin Avatar persona defaults. Run with a Hermes release's Python; no profile or model is touched."""
import importlib.util
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

spec = importlib.util.spec_from_file_location(
    'hermes_companion', Path(__file__).parents[1] / 'src-tauri/src/hermes_companion.py')
companion = importlib.util.module_from_spec(spec)
spec.loader.exec_module(companion)


class AvatarPersonaDefaults(unittest.TestCase):
    def test_avatar_builtin_is_no_named_character_and_leaves_handoffs_to_the_contract(self):
        self.assertTrue(companion.COMPANION_PERSONA.startswith(
            'You are Avatar, a friendly desktop companion. Call yourself Avatar, not Hermes.'))
        # A character such as Teto is the owner's own choice, never a shipped default.
        self.assertNotIn('teto', json.dumps([companion.BUILTIN_PERSONAS, companion.BUILTIN_TITLES]).lower())
        self.assertIn('conversational companion, not the execution worker', companion.COMPANION_PERSONA)
        # The handoff rules live once, in the managed contract; a second copy in the
        # character repeated an example reply the model then said without calling the tool.
        self.assertNotIn('Tool Protocol', companion.COMPANION_PERSONA)
        self.assertNotIn('message_agent', companion.COMPANION_PERSONA)
        self.assertIn('Never say you sent, forwarded, queued, or messaged anyone',
                      companion.conversation_contract(companion.DEFAULT_REPLY_LENGTH))
        self.assertEqual(companion.BUILTIN_TITLES['avatar'], 'Avatar')
        self.assertEqual(companion.BUILTIN_TITLES['assistant'], 'Assistant')
        self.assertEqual(companion.builtin_persona(True), companion.COMPANION_PERSONA)
        self.assertEqual(companion.builtin_persona(False), companion.DEFAULT_ASSISTANT_PERSONA)

    def test_avatar_mode_pref_reads_app_data_file(self):
        with tempfile.TemporaryDirectory(prefix='avatar-pref-') as scratch:
            app_data = Path(scratch)
            home = app_data / 'hermes' / 'home'
            home.mkdir(parents=True)
            (app_data / 'avatar-mode.json').write_text('{"version":1,"enabled":true}')
            env = {'HERMES_HOME': str(home), 'ASSISTANT_HERMES_ROOT': str(home)}
            with patch.dict(os.environ, env, clear=False):
                os.environ.pop('ASSISTANT_AVATAR_MODE', None)
                self.assertTrue(companion.avatar_mode_pref())
            with patch.dict(os.environ, {**env, 'ASSISTANT_AVATAR_MODE': '0'}):
                self.assertFalse(companion.avatar_mode_pref())

    def test_reply_length_is_a_preference_on_both_prompt_surfaces(self):
        existing = {'agent': {'system_prompt': 'Custom profile overlay.'}}
        for length, guidance in (
            ('sentences-1-2', '1–2 short, natural conversational sentences'),
            ('sentences-3-4', '3–4 natural conversational sentences'),
            ('paragraph', 'a short conversational paragraph'),
            ('detailed', 'a detailed conversational reply'),
        ):
            with self.subTest(length=length):
                system = companion.conversation_system_prompt(existing, length)
                hints = companion.chat_surface_hints(existing, length)
                self.assertTrue(system.startswith('Custom profile overlay.'))
                self.assertIn('message_agent', system)
                for prompt in (system, hints['tui']['replace'], hints['cli']['replace']):
                    self.assertIn(guidance, prompt)
                    self.assertIn('This is a preference', prompt)
                    self.assertIn('asks for depth, an explanation, or to have something read out, answer fully', prompt)
                self.assertEqual(companion.conversation_system_prompt({'agent': {'system_prompt': system}}), system)

    @staticmethod
    def _hermes_config(scratch, configs, saved, reloaded=None):
        """Stand-in for Hermes' per-profile config edges, writing into ``configs``."""
        import contextlib
        import types
        for name in configs:
            (Path(scratch) / name).mkdir()
            (Path(scratch) / name / 'config.yaml').write_text('{}')
        scope = {}

        @contextlib.contextmanager
        def profile_scope(name):
            scope['name'] = name
            yield

        def save_config(updates, **_):
            saved.append((scope['name'], updates))
            configs[scope['name']]['agent'].update(updates.get('agent', {}))
            configs[scope['name']].update({key: value for key, value in updates.items() if key != 'agent'})

        reloads = [] if reloaded is None else reloaded
        return patch.dict('sys.modules', {
            'hermes_cli': types.ModuleType('hermes_cli'),
            'hermes_cli.plugins_activation': types.SimpleNamespace(reload_running_gateway=lambda: reloads.append(scope['name'])),
            'hermes_cli.config': types.SimpleNamespace(load_config_readonly=lambda: configs[scope['name']],
                                                       save_config=save_config),
            'hermes_cli.profiles': types.SimpleNamespace(get_profile_dir=lambda name: Path(scratch) / name),
            'hermes_cli.web_server_profiles': types.SimpleNamespace(_config_profile_scope=profile_scope),
        })

    def test_avatar_thinks_low_and_every_other_profile_thinks_high(self):
        with tempfile.TemporaryDirectory(prefix='effort-') as scratch:
            configs = {name: {'agent': {'reasoning_effort': 'none', 'reasoning_overrides': {'some-model': 'medium'}}}
                       for name in ('assistant-companion', 'builder', 'my-custom-profile')}
            saved = []
            with self._hermes_config(scratch, configs, saved):
                for name, effort in (('assistant-companion', 'low'), ('builder', 'high'), ('my-custom-profile', 'high')):
                    with self.subTest(profile=name):
                        self.assertTrue(companion.configure_profile_preferences(name, apply=True))
                        self.assertEqual(configs[name]['agent']['reasoning_effort'], effort)
                        # Hermes lets a per-model effort win, so those follow the profile default too.
                        self.assertEqual(configs[name]['agent']['reasoning_overrides'], {'some-model': effort})
                        self.assertFalse(companion.configure_profile_preferences(name, apply=True), 'already applied')
            self.assertEqual(len(saved), 3)

    def test_a_running_gateway_reloads_a_profile_only_when_its_status_plugin_changed(self):
        with tempfile.TemporaryDirectory(prefix='reload-') as scratch:
            configs, reloaded = {'builder': {'agent': {'reasoning_effort': 'high'}}}, []
            with self._hermes_config(scratch, configs, [], reloaded):
                companion.configure_profile_preferences('builder')
                self.assertEqual(reloaded, [], 'a check changes nothing')
                companion.configure_profile_preferences('builder', apply=True)
                self.assertEqual(reloaded, ['builder'])
                companion.configure_profile_preferences('builder', apply=True)
                self.assertEqual(reloaded, ['builder'], 'already applied')

    def test_every_teammate_gets_the_managed_reply_rule_and_keeps_its_own_prompt(self):
        # Hermes Bot Mode invites [SILENT] for FYI teammate messages; teammates must still answer requests.
        stale = '<!-- assistant-teammate-contract-v1 -->old<!-- /assistant-teammate-contract-v1 -->'
        with tempfile.TemporaryDirectory(prefix='teammate-') as scratch:
            configs = {'builder': {'agent': {'reasoning_effort': 'high'}},
                       'my-custom-profile': {'agent': {'reasoning_effort': 'high',
                                                       'system_prompt': 'Owner overlay.\n\n' + stale}},
                       'assistant-companion': {'agent': {'reasoning_effort': 'low'}}}
            saved = []
            with self._hermes_config(scratch, configs, saved):
                for name in ('builder', 'my-custom-profile'):
                    with self.subTest(profile=name):
                        self.assertTrue(companion.configure_profile_preferences(name, apply=True))
                        prompt = configs[name]['agent']['system_prompt']
                        self.assertEqual(prompt.count('never [SILENT], NO_REPLY or empty'), 1)
                        self.assertNotIn('>old<', prompt)
                        self.assertFalse(companion.configure_profile_preferences(name, apply=True), 'already applied')
                self.assertTrue(configs['my-custom-profile']['agent']['system_prompt'].startswith('Owner overlay.'))
                # Avatar's own contract carries its relay rule instead.
                saved.clear()
                companion.configure_profile_preferences('assistant-companion', apply=True)
                self.assertEqual([list(updates) for _, updates in saved], [['plugins']], 'only the status plugin every profile gets')
                self.assertNotIn('system_prompt', configs['assistant-companion']['agent'])
                self.assertFalse(companion.configure_profile_preferences('assistant-companion', apply=True), 'already applied')

    def test_a_cloned_teammate_loses_the_companions_old_name_and_others_gain_no_chat_guidance(self):
        old = '<!-- assistant-chat-surface-v1 -->deliver="bot-chat:assistant-teto"<!-- /assistant-chat-surface-v1 -->'
        with tempfile.TemporaryDirectory(prefix='hints-') as scratch:
            configs = {'builder': {'agent': {}, 'platform_hints': {'tui': {'replace': 'Mine.\n\n' + old}, 'cli': {'replace': old}}},
                       'my-custom-profile': {'agent': {}, 'platform_hints': {'tui': 'Mine.'}}}
            with self._hermes_config(scratch, configs, []):
                for name in configs:
                    self.assertTrue(companion.configure_profile_preferences(name, apply=True))
                    self.assertFalse(companion.configure_profile_preferences(name, apply=True), 'already applied')
            hints = configs['builder']['platform_hints']
            self.assertNotIn('teto', json.dumps(hints))
            self.assertIn('bot-chat:assistant-companion', hints['cli']['replace'])
            self.assertTrue(hints['tui']['replace'].startswith('Mine.'))
            self.assertEqual(configs['my-custom-profile']['platform_hints'], {'tui': 'Mine.'})

    def test_different_reply_length_invalidates_the_cached_conversation_prompt(self):
        # Ensure obsolete_chat_prompt detects a stale CONVERSATION_CONTRACT in cached sessions.
        import types
        with tempfile.TemporaryDirectory(prefix='stale-contract-') as scratch:
            home = Path(scratch) / 'assistant-companion'
            home.mkdir()
            (home / 'state.db').write_bytes(b'')
            fake_session = types.SimpleNamespace(
                session_id='sess-1',
                system_prompt='<!-- assistant-conversation-contract-v1 -->old contract<!-- /assistant-conversation-contract-v1 -->',
            )
            fake_store = types.SimpleNamespace(
                sessions=types.SimpleNamespace(
                    get_by_title=lambda _title: fake_session,
                    get=lambda _sid: fake_session,
                ),
                lineage=types.SimpleNamespace(tip=lambda sid: sid),
                close=lambda: None,
            )
            fake_mod = types.ModuleType('persistence_assembly')
            fake_mod.open_persistence = lambda _scope: fake_store
            fake_mod.profile_scope = lambda home: home
            with patch.dict('sys.modules', {'persistence_assembly': fake_mod}):
                self.assertEqual(companion.obsolete_chat_prompt(home, 'paragraph'), 'sess-1')
                fake_session.system_prompt = (companion.conversation_system_prompt({}, 'paragraph') + '\n'
                                              + companion.chat_surface_hints({}, 'paragraph')['tui']['replace'])
                self.assertIsNone(companion.obsolete_chat_prompt(home, 'paragraph'))
                self.assertEqual(companion.obsolete_chat_prompt(home, 'detailed'), 'sess-1')

    def test_a_chat_that_exists_gets_the_tools_this_build_describes(self):
        import types
        def pin(version='1.0.0', **changed):
            # Hermes adds an empty "required" when it cleans a schema; that is not a change.
            tools = [{**tool, 'parameters': {'required': [], **tool['parameters']}, **changed.get(name, {})}
                     for name, tool in companion.managed_tools().items()]
            return {'version': version, 'tools': [{'type': 'function', 'function': tool}
                                                  for tool in [*tools, {'name': 'memory', 'description': 'Hermes owns this.'}]]}
        with tempfile.TemporaryDirectory(prefix='stale-tools-') as scratch:
            home = Path(scratch)
            self.assertIsNone(companion.obsolete_chat_tools(home), 'no chat yet')
            (home / 'state.db').write_bytes(b'')
            row = types.SimpleNamespace(session_id='sess-1', tool_pin=pin())
            store = types.SimpleNamespace(close=lambda: None, lineage=types.SimpleNamespace(tip=lambda sid: sid),
                                          sessions=types.SimpleNamespace(get_by_title=lambda _title: row, get=lambda _sid: row))
            fake = types.SimpleNamespace(open_persistence=lambda _scope: store, profile_scope=lambda home: home)
            with patch.dict('sys.modules', {'persistence_assembly': fake}):
                self.assertIsNone(companion.obsolete_chat_tools(home))
                for change in ({'description': 'Call it for anything running.'}, {'parameters': {'type': 'object', 'properties': {}}}):
                    row.tool_pin = pin(**{companion.STATUS_TOOL: change})
                    self.assertEqual(companion.obsolete_chat_tools(home), ('sess-1', row.tool_pin))
                row.tool_pin = {**row.tool_pin, 'version': None}
                self.assertIsNone(companion.obsolete_chat_tools(home), 'already handed to Hermes')


if __name__ == '__main__':
    unittest.main()
