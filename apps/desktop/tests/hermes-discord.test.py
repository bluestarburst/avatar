"""Exercise the pinned Hermes messaging API in an isolated home, without Discord I/O."""
import os
import importlib.util
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

source = os.environ.get('ASSISTANT_TEST_HERMES_SOURCE')
if source:
    sys.path.insert(0, source)


@unittest.skipUnless(source, 'Set ASSISTANT_TEST_HERMES_SOURCE to the installed Hermes source')
class DiscordGatewayContracts(unittest.TestCase):
    def test_native_configuration_redacts_and_preserves_tokens_and_unrelated_profile_settings(self):
        with tempfile.TemporaryDirectory(prefix='assistant-discord-contract-') as directory:
            home = Path(directory)
            with patch.dict(os.environ, HERMES_HOME=directory, ASSISTANT_HERMES_ROOT=directory):
                from acp_adapter import entry
                from hermes_constants import set_hermes_home_override, reset_hermes_home_override
                from hermes_cli.web_routers.messaging import router
                from fastapi import FastAPI
                from fastapi.testclient import TestClient
                import hermes_yaml as yaml
                import hermes_logging
                token = set_hermes_home_override(home)
                try:
                    (home / 'config.yaml').write_text('model: fixture-model\nplatforms:\n  slack:\n    enabled: false\n')
                    env = home / '.env'
                    env.write_text('UNRELATED_PRIVATE_SETTING=keep-this\n'); env.chmod(0o600)
                    app = FastAPI(); app.include_router(router)
                    with TestClient(app) as client:
                        def channel():
                            response = client.get('/api/messaging/platforms?profile=default')
                            self.assertEqual(response.status_code, 200)
                            self.assertNotIn('fixture.discord.secret', response.text)
                            return next(p for p in response.json()['platforms'] if p['id'] == 'discord')
                        self.assertFalse(channel()['configured'])
                        response = client.put('/api/messaging/platforms/discord?profile=default', json={
                            'enabled': False, 'env': {'DISCORD_BOT_TOKEN': 'fixture.discord.secret',
                                'DISCORD_ALLOWED_USERS': '123456789012345678'}})
                        self.assertEqual(response.status_code, 200)
                        saved = channel()
                        self.assertFalse(saved['enabled'])
                        self.assertTrue(next(f for f in saved['env_vars'] if f['key'] == 'DISCORD_BOT_TOKEN')['is_set'])
                        self.assertIsNone(next(f for f in saved['env_vars'] if f['key'] == 'DISCORD_BOT_TOKEN')['value'])
                        for enabled in (True, False):
                            response = client.put('/api/messaging/platforms/discord?profile=default', json={'enabled': enabled, 'env': {}})
                            self.assertEqual(response.status_code, 200)
                            self.assertEqual(channel()['enabled'], enabled)
                            self.assertIn('fixture.discord.secret', env.read_text())
                            self.assertIn('UNRELATED_PRIVATE_SETTING=keep-this', env.read_text())
                            if os.name == 'nt':
                                native_path = Path(__file__).parents[1] / 'src-tauri/src/hermes_native_conversation.py'
                                spec = importlib.util.spec_from_file_location('discord_privacy_check', native_path)
                                native = importlib.util.module_from_spec(spec); spec.loader.exec_module(native)
                                self.assertTrue(native._private_owned_file(env, env.lstat()), 'Discord credentials must remain owner-only')
                            else:
                                self.assertEqual(env.stat().st_mode & 0o777, 0o600)
                        config = yaml.safe_load((home / 'config.yaml').read_text())
                        self.assertEqual(config['model'], 'fixture-model')
                        self.assertEqual(config['platforms']['slack'], {'enabled': False})
                        checked = client.post('/api/messaging/platforms/discord/test?profile=default')
                        self.assertEqual(checked.status_code, 200)
                        self.assertFalse(checked.json()['ok'])
                finally:
                    reset_hermes_home_override(token)
                    hermes_logging._reset_queued_handlers()


if __name__ == '__main__':
    unittest.main()
