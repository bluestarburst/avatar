"""Actual Hermes profile APIs in disposable homes; no inference or real credentials."""
import asyncio
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch
import uuid

source = os.environ.get('ASSISTANT_TEST_HERMES_SOURCE')
sys.path.insert(0, str(Path(__file__).parents[1] / 'src-tauri/src'))
if source:
    sys.path.insert(0, source)


@unittest.skipUnless(source, 'Set ASSISTANT_TEST_HERMES_SOURCE to the installed Hermes source')
class ProfileContracts(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='avatar-profiles-')
        self.addCleanup(self.temp.cleanup)
        self.home = Path(self.temp.name) / 'hermes'
        self.home.mkdir()
        keys = ('HERMES_HOME', 'ASSISTANT_HERMES_ROOT', 'HERMES_KANBAN_HOME', 'HERMES_PROFILE')
        previous = {key: os.environ.get(key) for key in keys}
        def restore():
            for key, value in previous.items():
                if value is None:
                    os.environ.pop(key, None)
                else:
                    os.environ[key] = value
        self.addCleanup(restore)
        for key in keys:
            os.environ.pop(key, None)
        for key in keys[:3]:
            os.environ[key] = str(self.home)
        (self.home / 'config.yaml').write_text('model:\n  provider: ollama\n  default: fixture-model\n')
        (self.home / 'SOUL.md').write_text('You are Teto. Speak briefly and truthfully.\n')
        (self.home / '.env').write_text('OPENAI_API_KEY=fixture-provider-key\nTELEGRAM_BOT_TOKEN=fixture-channel-key\n')
        (self.home / 'memories').mkdir()
        (self.home / 'memories/MEMORY.md').write_text('A durable workflow lesson.\n')
        skill = self.home / 'skills/my-workflow/SKILL.md'
        skill.parent.mkdir(parents=True)
        skill.write_text('---\nname: my-workflow\ndescription: A learned workflow\n---\nKeep this learned procedure.\n')
        # Profile CRUD does not exercise network capability discovery. Its
        # background cache writer can outlive the temporary home on Windows.
        warm = patch('hermes_cli.models_reasoning_caps._warm_reasoning_caps_async')
        warm.start()
        self.addCleanup(warm.stop)
        import hermes_models
        self.models = hermes_models
        self.busy = False
        self.bridge = hermes_models.ModelsBridge(None, native_idle=lambda: not self.busy)
        self.id = 'qa-' + uuid.uuid4().hex[:12]

    def request(self, **params):
        return asyncio.run(self.bridge.request(params))

    def create(self, template='research'):
        result = self.request(operation='profile_create', profileId=self.id, template=template)
        self.assertEqual(result['status'], 'ok', result)
        return result['profile']

    def test_materialized_teammates_are_in_the_real_hermes_roster(self):
        from hermes_cli.profiles import create_profile
        from bots.roster_probe import get_bot_mode_protocol_section

        create_profile('assistant-companion', clone_from='default', clone_config=True, clone_channels=False, no_alias=True)
        self.models._ensure_bot_mode_meta(self.home / 'profiles' / 'assistant-companion', 'Avatar')
        for profile_id in ('builder', 'researcher', 'orchestrator'):
            result = self.request(operation='profile_create', profileId=profile_id, template='general')
            self.assertEqual(result['status'], 'ok', result)
        for me in ('assistant-companion', 'builder', 'researcher', 'orchestrator'):
            section = get_bot_mode_protocol_section(self.home / 'profiles' / me, force_refresh=True)
            for other in set(('assistant-companion', 'builder', 'researcher', 'orchestrator')) - {me}:
                self.assertIn('@' + other, section)

    def test_native_clone_edit_reopen_and_delete_preserve_source_and_independent_learning(self):
        profile = self.create()
        clone = self.home / 'profiles' / self.id
        self.assertEqual(profile['model'], 'fixture-model')
        self.assertIn('primary sources', profile['instructions'])
        self.assertEqual(profile['displayName'], 'Research')
        self.assertEqual((clone / 'memories/MEMORY.md').read_text(), 'A durable workflow lesson.\n')
        self.assertTrue((clone / 'skills/my-workflow/SKILL.md').exists())
        self.assertIn('fixture-provider-key', (clone / '.env').read_text())
        self.assertNotIn('fixture-channel-key', (clone / '.env').read_text())
        self.assertNotIn('fixture-provider-key', json.dumps(profile))
        (clone / 'memories/MEMORY.md').write_text('This profile learned a specialty.\n')
        self.assertEqual((self.home / 'memories/MEMORY.md').read_text(), 'A durable workflow lesson.\n')
        saved = self.request(operation='profile_save', profileId=self.id, displayName='Literature review',
                             description='Compare papers carefully.', instructions='My specialized instructions.',
                             expectedRevision=profile['revision'])
        self.assertEqual(saved['status'], 'ok', saved)
        reopened = self.models.ModelsBridge(None, native_idle=lambda: True)
        restored = asyncio.run(reopened.request({'operation': 'profile_read', 'profileId': self.id}))['profile']
        self.assertEqual(restored['displayName'], 'Literature review')
        self.assertEqual(restored['instructions'], 'My specialized instructions.')
        self.assertEqual((clone / 'memories/MEMORY.md').read_text(), 'This profile learned a specialty.\n')
        copy_id = self.id + '-copy'
        copied = self.request(operation='profile_create', profileId=copy_id, sourceProfileId=self.id, template='general')
        self.assertEqual(copied['status'], 'ok', copied)
        self.assertEqual(copied['profile']['instructions'], 'My specialized instructions.')
        self.assertEqual(copied['profile']['description'], 'Compare papers carefully.')
        self.assertEqual((self.home / 'profiles' / copy_id / 'memories/MEMORY.md').read_text(), 'This profile learned a specialty.\n')
        result = self.request(operation='profile_delete', profileId=self.id, confirmation=self.id,
                              expectedRevision=restored['revision'])
        self.assertEqual(result['status'], 'ok', result)
        self.assertFalse(clone.exists())
        self.assertTrue((self.home / 'skills/my-workflow/SKILL.md').exists())
        self.assertEqual((self.home / 'SOUL.md').read_text(), 'You are Teto. Speak briefly and truthfully.\n')

    def test_execution_profiles_never_inherit_the_chat_companion_role(self):
        # A specialist told it is "the conversational companion, not the execution
        # worker" acknowledges its brief and sends it back instead of doing it.
        import hermes_companion as companion
        from hermes_cli.default_soul import DEFAULT_SOUL_MD
        mark = 'You are the conversational companion, not the execution worker.'
        character = self.home / 'profiles' / companion.PROFILE
        character.mkdir(parents=True)
        (character / 'SOUL.md').write_text(companion.COMPANION_PERSONA, encoding='utf-8')
        (self.home / 'SOUL.md').write_text(DEFAULT_SOUL_MD, encoding='utf-8')
        companion.configure_default_identity()
        execution = (self.home / 'SOUL.md').read_text(encoding='utf-8')
        self.assertIn('You are Avatar', execution)
        self.assertNotIn(mark, execution)
        self.assertIn(mark, (character / 'SOUL.md').read_text(encoding='utf-8'))
        for template in ('research', 'general'):
            with self.subTest(template=template):
                (self.home / 'SOUL.md').write_text(companion.COMPANION_PERSONA, encoding='utf-8')
                self.id = 'qa-' + uuid.uuid4().hex[:12]
                created = self.create(template)
                self.assertIn('You are Avatar', created['instructions'])
                self.assertNotIn(mark, created['instructions'])
                if template == 'research':
                    self.assertIn('primary sources', created['instructions'])

    def test_installed_specialists_lose_only_the_copied_companion_role(self):
        import hermes_companion as companion
        mark = 'You are the conversational companion, not the execution worker.'
        character = self.home / 'profiles' / companion.PROFILE
        character.mkdir(parents=True)
        (character / 'SOUL.md').write_text(companion.COMPANION_PERSONA, encoding='utf-8')
        (self.home / 'SOUL.md').write_text(companion.COMPANION_PERSONA, encoding='utf-8')
        research = self.home / 'profiles' / 'research'
        research.mkdir(parents=True)
        template = 'For research, cite sources.'
        (research / 'SOUL.md').write_text(f'{companion.COMPANION_PERSONA}{chr(10)}{template}{chr(10)}', encoding='utf-8')
        custom = self.home / 'profiles' / 'mine'
        custom.mkdir()
        edited = f'{mark} But I rewrote the rest of this myself.'
        (custom / 'SOUL.md').write_text(edited, encoding='utf-8')
        self.assertTrue(companion.configure_default_identity(verify_only=True))
        companion.configure_default_identity()
        self.assertNotIn(mark, (self.home / 'SOUL.md').read_text(encoding='utf-8'))
        repaired = (research / 'SOUL.md').read_text(encoding='utf-8')
        self.assertNotIn(mark, repaired)
        self.assertIn('You are Avatar', repaired)
        self.assertTrue(repaired.endswith(f'{chr(10) * 2}{template}{chr(10)}'), repaired[-120:])
        self.assertEqual((custom / 'SOUL.md').read_text(encoding='utf-8'), edited)
        self.assertIn(mark, (character / 'SOUL.md').read_text(encoding='utf-8'))
        self.assertFalse(companion.configure_default_identity(verify_only=True))

    def test_stale_edits_confirmation_and_busy_owner_do_not_change_native_state(self):
        profile = self.create('coding')
        clone = self.home / 'profiles' / self.id
        (clone / 'SOUL.md').write_text('An independent Hermes edit.\n')
        stale = self.request(operation='profile_save', profileId=self.id, displayName='Wrong', description='',
                             instructions='Must not replace the independent edit.', expectedRevision=profile['revision'])
        self.assertEqual(stale['status'], 'unavailable', stale)
        self.assertIn('changed in Hermes', stale['reason'])
        current = self.request(operation='profile_read', profileId=self.id)['profile']
        wrong = self.request(operation='profile_delete', profileId=self.id, confirmation='wrong',
                             expectedRevision=current['revision'])
        self.assertEqual(wrong['status'], 'unavailable', wrong)
        self.busy = True
        busy = self.request(operation='profile_delete', profileId=self.id, confirmation=self.id,
                            expectedRevision=current['revision'])
        self.assertEqual(busy['status'], 'busy', busy)
        self.assertEqual((clone / 'SOUL.md').read_text(), 'An independent Hermes edit.\n')
        self.busy = False
        from hermes_cli.active_sessions import try_acquire_active_session, release_active_session
        lease, refusal = try_acquire_active_session(session_id='qa-active', surface='cli', config={}, registry_home=clone, track_liveness=True)
        self.assertIsNone(refusal)
        self.assertIsNotNone(lease)
        try:
            leased = self.request(operation='profile_delete', profileId=self.id, confirmation=self.id,
                                   expectedRevision=current['revision'])
            self.assertEqual(leased['status'], 'busy', leased)
            self.assertTrue(clone.exists())
        finally:
            release_active_session(lease)

    def test_builtins_traversal_unknown_fields_and_conversation_cloning_are_rejected(self):
        for command in (
            {'operation': 'profile_delete', 'profileId': 'DEFAULT', 'confirmation': 'DEFAULT', 'expectedRevision': ''},
            {'operation': 'profile_save', 'profileId': 'assistant-companion'},
            {'operation': 'profile_create', 'profileId': '../escape'},
            {'operation': 'profile_create', 'profileId': self.id, 'clone_channels': True},
            {'operation': 'profile_create', 'profileId': self.id, 'sourceProfileId': 'assistant-companion'},
        ):
            with self.subTest(command=command):
                result = self.request(**command)
                self.assertEqual(result['status'], 'unavailable', result)
        self.assertEqual([row['profileId'] for row in self.request(operation='profiles_list')['profiles']], ['default'])


if __name__ == '__main__':
    unittest.main()
