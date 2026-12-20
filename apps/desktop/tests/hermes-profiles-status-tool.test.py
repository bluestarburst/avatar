"""Live profiles-status tool: its summary, CLI wiring and plugin install."""
import importlib.util
import json
import os
import stat
import sys
import tempfile
import unittest

SRC = Path(__file__).parents[1] / 'src-tauri/src'
spec = importlib.util.spec_from_file_location('hermes_companion', SRC / 'hermes_companion.py')
companion = importlib.util.module_from_spec(spec)
spec.loader.exec_module(companion)

STATUS = {
    'asOfMs': 1,
    'desktop': {
        'idleSeconds': 40,
        'backgroundClaim': {'profile': 'curiosity', 'untilMs': 99},
        'priorityRunning': False,
        'blocking': ['curiosity is already working in the background'],
    },
    'window': {'openRuns': 1, 'streaming': 1, 'approvals': 0, 'voiceActive': False},
    'profiles': [
        {'profileId': 'assistant-companion', 'displayName': 'Avatar', 'busy': True,
         'reasons': ['streaming'], 'openRuns': 1},
        {'profileId': 'curiosity', 'displayName': 'Curiosity', 'busy': True,
         'reasons': ['background_claim'], 'openRuns': 0},
        {'profileId': 'builder', 'displayName': 'Builder', 'busy': False, 'reasons': [], 'openRuns': 0},
    ],
    'conversations': [
        {'conversationId': 'assistant-companion', 'profileId': 'assistant-companion', 'busy': True,
         'reasons': ['streaming']},
    ],
    'next': 'Answer from this snapshot only; do not infer busy state from settings.',
}


def load_plugin():
    namespace = {'__name__': 'assistant_status_plugin'}
    exec(companion.STATUS_PLUGIN_SOURCE, namespace)
    return namespace


class FakeContext:
    def __init__(self):
        self.tools = []

    def register_tool(self, **kwargs):
        self.tools.append(kwargs)


class ProfilesStatusToolTest(unittest.TestCase):
    def stub_ctl(self, body, code=0):
        directory = tempfile.TemporaryDirectory(prefix='avatar-cli-stub-')
        self.addCleanup(directory.cleanup)
        script = Path(directory.name) / 'stub.py'
        script.write_text('import sys\nsys.stdout.write(%r)\nsys.stderr.write(%r)\nsys.exit(%d)\n' % (
            body if code == 0 else '', '' if code == 0 else body, code))
        if sys.platform == 'win32':
            (Path(directory.name) / 'avatar.cmd').write_text('@"%s" "%s" %%*\r\n' % (sys.executable, script))
        else:
            ctl = Path(directory.name) / 'avatar'
            ctl.write_text('#!/bin/sh\nexec "%s" "%s" "$@"\n' % (sys.executable, script))
            ctl.chmod(ctl.stat().st_mode | stat.S_IXUSR)
        previous = os.environ.get('PATH', '')
        os.environ['PATH'] = directory.name + os.pathsep + previous
        self.addCleanup(os.environ.__setitem__, 'PATH', previous)

    def test_registers_the_status_tool(self):
        plugin = load_plugin()
        ctx = FakeContext()
        plugin['register'](ctx)
        self.assertEqual([t['name'] for t in ctx.tools], [companion.STATUS_TOOL])
        self.assertEqual(companion.STATUS_PLUGIN_MANIFEST['provides_tools'], [companion.STATUS_TOOL])
        tool = ctx.tools[0]
        self.assertEqual((tool['name'], tool['toolset']), (companion.STATUS_TOOL, companion.STATUS_TOOLSET))
        self.assertIn('avatar_settings_read', tool['description'])

    def test_present_summarizes_busy_profiles_and_background_claim(self):
        result = load_plugin()['present'](STATUS)
        self.assertIn('2 profiles working', result['summary'])
        self.assertIn('Avatar (streaming)', result['summary'])
        self.assertIn('Curiosity (background_claim)', result['summary'])
        self.assertIn('background claim on curiosity', result['summary'])
        self.assertIn('window: 1 open runs, 1 streaming, 0 approvals', result['summary'])
        self.assertEqual(result['next'], STATUS['next'])

    def test_present_says_nothing_is_working_when_idle(self):
        idle = json.loads(json.dumps(STATUS))
        idle['profiles'] = [{'profileId': 'builder', 'displayName': 'Builder', 'busy': False, 'reasons': []}]
        idle['desktop']['backgroundClaim'] = None
        idle['window'] = {'openRuns': 0, 'streaming': 0, 'approvals': 0}
        result = load_plugin()['present'](idle)
        self.assertIn('no profiles are actively working', result['summary'])
        self.assertNotIn('background claim', result['summary'])

    def test_handler_returns_json_the_model_can_paraphrase(self):
        self.stub_ctl(json.dumps(STATUS))
        answer = json.loads(load_plugin()['handler']({}))
        self.assertIn('Avatar (streaming)', answer['summary'])
        self.assertEqual(len(answer['profiles']), 3)
        self.assertEqual(answer['desktop']['backgroundClaim']['profile'], 'curiosity')
        self.assertIn('do not infer busy state from settings', answer['next'])

    def test_failures_are_a_short_error(self):
        self.stub_ctl('The Assistant desktop is not running.', code=1)
        answer = json.loads(load_plugin()['handler']({}))
        self.assertIn('not running', answer['error'])
        self.assertNotIn('profiles', answer)

    def test_status_is_enabled_for_conversation_background_and_teammates(self):
        self.assertIn(companion.STATUS_TOOLSET, companion.CONVERSATION_TOOLSETS)
        self.assertIn(companion.STATUS_TOOLSET, companion.BACKGROUND_JOBS['curiosity']['enabled_toolsets'])
        self.assertIn(companion.STATUS_TOOLSET, companion.BACKGROUND_JOBS['personality']['enabled_toolsets'])
        contract = companion.conversation_contract(companion.DEFAULT_REPLY_LENGTH)
        self.assertIn('avatar_profiles_status', contract)
        self.assertIn('avatar_profiles_status', companion.TEAMMATE_CONTRACT)
        updates = companion.status_config_updates({
            'plugins': {'enabled': [], 'disabled': []},
            'platform_toolsets': {'acp': ['memory', 'clarify']},
        })
        self.assertIn(companion.STATUS_PLUGIN, updates['plugins']['enabled'])
        self.assertIn(companion.STATUS_TOOLSET, updates['platform_toolsets']['acp'])
        self.assertEqual(companion.status_config_updates({
            'plugins': {'enabled': [companion.STATUS_PLUGIN], 'disabled': []},
            'platform_toolsets': {'acp': ['memory', companion.STATUS_TOOLSET]},
        }), {})


if __name__ == '__main__':
    unittest.main()
