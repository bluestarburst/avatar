"""Live profiles-status tool: its summary, CLI wiring and plugin install."""
import importlib.util
import json
import os
import stat
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path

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
        self.hooks = {}

    def register_tool(self, **kwargs):
        self.tools.append(kwargs)

    def register_hook(self, name, handler):
        self.hooks[name] = handler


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

    def drive(self, *calls):
        """The steps the avatar is shown for (hook, args, result, status) calls."""
        plugin, ctx, shown = load_plugin(), FakeContext(), []
        plugin['_show'] = shown.append
        plugin['register'](ctx)
        self.assertEqual(sorted(ctx.hooks), sorted(companion.STATUS_PLUGIN_MANIFEST['provides_hooks']))
        for stage, args, *rest in calls:
            result, status = (rest + [None, 'ok'])[:2] if len(rest) < 2 else rest
            hook = ctx.hooks['pre_tool_call' if stage == 'pre' else 'post_tool_call']
            given = json.loads(json.dumps(args))
            self.assertIsNone(hook(tool_name='computer_use', args=args, session_id='s', result=result, status=status))
            self.assertEqual(args, given, 'the call is never changed')
        return shown

    def test_computer_use_is_shown_where_it_happens_from_the_last_capture(self):
        capture = json.dumps({'mode': 'som', 'width': 624, 'height': 461, 'app': 'notepad.exe', 'window_title': 'Notes',
                              'elements': [{'index': 3, 'role': 'Button', 'label': 'Save', 'bounds': [1488, 349, 120, 36]},
                                           {'index': 4, 'role': 'Edit', 'label': 'x', 'bounds': None}]})
        aim, seen, click, wheel, blind = self.drive(
            ('pre', {'action': 'capture', 'app': 'notepad'}), ('post', {'action': 'capture', 'app': 'notepad'}, capture),
            ('pre', {'action': 'click', 'element': 3}), ('pre', {'action': 'scroll', 'coordinate': [100, 200], 'direction': 'down'}),
            ('pre', {'action': 'click', 'element': 4}))
        self.assertEqual(aim, {'stage': 'aim', 'action': 'capture', 'app': 'notepad'})
        self.assertEqual((seen['stage'], seen['title']), ('done', 'Notes'))
        self.assertEqual(click, {'stage': 'aim', 'action': 'click', 'app': 'notepad.exe', 'title': 'Notes', 'screen': [1488, 349, 120, 36]})
        self.assertEqual((wheel['point'], wheel['size'], wheel['direction']), ([100, 200], [624, 461], 'down'))
        self.assertNotIn('screen', blind)

    def test_captures_that_carry_a_picture_are_read_from_their_summary(self):
        summary = ("capture mode=som 800x600 app=calc.exe window='Calculator'\n2 interactable element(s):\n"
                   "  #1 Button 'Five @ 5' @ (40, 50, 60, 70) [calc.exe]\n  #2 Button 'x' @ bounds-unknown (click by element index)")
        shown = self.drive(('post', {'action': 'capture'}, {'_multimodal': True, 'text_summary': summary}),
                           ('pre', {'action': 'drag', 'from_element': 1, 'to_coordinate': [400, 300]}),
                           ('post', {'action': 'drag', 'from_element': 1, 'to_coordinate': [400, 300]}, '{"ok": true}'))
        self.assertEqual((shown[0]['title'], shown[1]['screen'], shown[2]['point']), ('Calculator', [40, 50, 60, 70], [400, 300]))

    def test_typed_text_and_keys_never_leave_the_tool_and_failures_show(self):
        shown = self.drive(('pre', {'action': 'type', 'text': 'hunter2', 'app': 'bank'}),
                           ('post', {'action': 'type', 'text': 'hunter2', 'app': 'bank'}, '{"error": "no"}', 'error'),
                           ('pre', {'action': 'key', 'keys': 'ctrl+shift+q'}), ('pre', {'action': 'set_value', 'value': 'hunter2'}),
                           ('pre', {'action': 'wait'}), ('pre', {'action': 'list_windows'}))
        self.assertEqual([(s['stage'], s['action']) for s in shown],
                         [('aim', 'type'), ('failed', 'type'), ('aim', 'key'), ('aim', 'set_value')])
        self.assertNotIn('hunter2', json.dumps(shown))
        self.assertNotIn('ctrl', json.dumps(shown))

    def test_the_end_of_a_turn_is_told_once_and_only_after_computer_use(self):
        plugin, shown = load_plugin(), []
        plugin['_show'] = shown.append
        plugin['on_session_end'](session_id='s', completed=True)
        plugin['pre_tool_call'](tool_name='computer_use', args={'action': 'click'}, session_id='s')
        plugin['on_session_end'](session_id='other')
        plugin['on_session_end'](session_id='s', interrupted=True)
        plugin['on_session_end'](session_id='s')
        self.assertEqual([s['stage'] for s in shown], ['aim', 'end'])

    def test_showing_a_step_never_holds_up_the_tool(self):
        plugin, started, release = load_plugin(), threading.Event(), threading.Event()
        plugin['_character_on'] = lambda: True
        plugin['_ctl'] = lambda *args, **kwargs: (started.set(), release.wait(5))
        begun = time.monotonic()
        for _ in range(40):
            plugin['pre_tool_call'](tool_name='computer_use', args={'action': 'click'}, session_id='s')
        self.assertLess(time.monotonic() - begun, .5)
        self.assertTrue(started.wait(2))
        release.set()

    def test_steps_reach_the_desktop_only_while_the_character_is_on(self):
        with tempfile.TemporaryDirectory() as folder:
            plugin = load_plugin()
            plugin['__file__'] = str(Path(folder) / 'hermes' / 'home' / 'plugins' / 'status' / '__init__.py')
            settings, sent = Path(folder) / 'avatar-mode.json', threading.Event()
            plugin['_ctl'] = lambda *args, **kwargs: sent.set()
            act = lambda: plugin['pre_tool_call'](tool_name='computer_use', args={'action': 'click'}, session_id='s')
            for off in (None, '{"enabled": false}', 'not json'):
                if off:
                    settings.write_text(off, encoding='utf-8')
                act()
                self.assertFalse(sent.wait(.2), off)
            settings.write_text('{"enabled": true}', encoding='utf-8')
            act()
            self.assertTrue(sent.wait(2))

    def test_present_summarizes_busy_profiles_and_background_claim(self):
        result = load_plugin()['present'](STATUS)
        self.assertIn('2 profiles working', result['summary'])
        self.assertIn('Avatar (streaming)', result['summary'])
        self.assertIn('Curiosity (background_claim)', result['summary'])
        self.assertIn('background claim on curiosity', result['summary'])
        self.assertIn('window: 1 open runs, 1 streaming, 0 approvals', result['summary'])
        self.assertIn(STATUS['next'], result['next'])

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
        answer = json.loads(load_plugin()['handler']({'named': ''}))
        self.assertIn('Avatar (streaming)', answer['summary'])
        self.assertEqual(len(answer['profiles']), 3)
        self.assertEqual(answer['desktop']['backgroundClaim']['profile'], 'curiosity')
        self.assertIn('do not infer busy state from settings', answer['next'])

    def test_a_question_about_another_app_gets_no_team_status_to_answer_from(self):
        self.stub_ctl(json.dumps(STATUS))
        handler = load_plugin()['handler']
        for named in ('t3code', 'Blender', 'the render'):
            answer = json.loads(handler({'named': named}))
            self.assertEqual(sorted(answer), ['next', 'summary'], named)
            self.assertIn(named, answer['summary'])
            self.assertIn('message_agent', answer['next'])
        for named in ('', 'Builder', 'your team', '@curiosity', 'You'):
            self.assertIn('profiles', json.loads(handler({'named': named})), named)
        # A chat that learned to call it with nothing is asked for the name instead.
        self.assertIn('named', json.loads(handler({}))['next'])

    def test_failures_are_a_short_error(self):
        self.stub_ctl('The Assistant desktop is not running.', code=1)
        answer = json.loads(load_plugin()['handler']({'named': ''}))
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
