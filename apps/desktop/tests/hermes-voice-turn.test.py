"""The spoken-turn plugin: private drafts, exact matching and heard-only history.

A real loopback server stands in for the local model; nothing else is substituted.
"""
import http.server
import importlib.util
import json
from multiprocessing.connection import Client
from pathlib import Path
import tempfile
import threading
import time
from types import SimpleNamespace
import types
import sys
import unittest

ROOT = Path(__file__).parents[1] / 'src-tauri/src'
spec = importlib.util.spec_from_file_location('avatar_companion', ROOT / 'hermes_companion.py')
companion = importlib.util.module_from_spec(spec)
spec.loader.exec_module(companion)

CONTEXT = '\n\n[Avatar state]\nmood: calm'


class Model(http.server.BaseHTTPRequestHandler):
    """Answers each chat request and records it. `hold` keeps the answer back."""
    seen, dropped = [], 0
    hold = threading.Event()

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        type(self).seen.append(body)
        type(self).hold.wait(5)
        said = body['messages'][-1]['content'].split('\n')[0]
        data = json.dumps({'id': 'x', 'object': 'chat.completion', 'created': 1, 'model': 'local', 'choices': [
            {'index': 0, 'finish_reason': 'stop', 'message': {'role': 'assistant', 'content': 'Draft for: ' + said}}]}).encode()
        try:
            self.send_response(200)
            self.send_header('Content-Length', str(len(data)))
            self.end_headers()
            self.wfile.write(data)
        except OSError:
            type(self).dropped += 1

    def log_message(self, *_args):
        pass


class VoiceTurn(unittest.TestCase):
    def setUp(self):
        self.home = tempfile.TemporaryDirectory(prefix='avatar-voice-turn-')
        self.addCleanup(self.home.cleanup)
        Model.seen, Model.dropped = [], 0
        Model.hold.set()
        server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Model)
        server.daemon_threads = True
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        self.url = f'http://127.0.0.1:{server.server_port}/v1'
        self.plugin = types.ModuleType('voice_turn')
        exec(companion.VOICE_TURN_PLUGIN_SOURCE, self.plugin.__dict__)
        self.plugin._home = self.home.name
        self.history = [{'role': 'system', 'content': 'Be brief.'}]
        self.asked = []

    def turn(self, said, reply='Sure thing.', session='main', url=None, platform='acp', thought=None, **extra):
        """One Hermes turn: its hook, then its request through the middleware."""
        self.plugin.pre_llm_call(session_id=session, user_message=said)
        self.history.append({'role': 'user', 'content': said + CONTEXT})
        request = {'model': 'local', 'messages': [dict(entry) for entry in self.history], 'tools': [], 'temperature': 0.7,
                   'timeout': 30, **extra}

        def hermes(sent):
            self.asked.append(sent)
            return SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(content=reply, tool_calls=None, reasoning_content=thought))])
        response = self.plugin.llm_execution(request=request, next_call=hermes, session_id=session, platform=platform,
                                             base_url=url or self.url, api_mode='chat_completions')
        text = response.choices[0].message.content
        kept = {'reasoning': thought, 'reasoning_content': thought} if thought else {}
        self.history.append({'role': 'assistant', 'content': text, **kept})
        return text

    def settle(self, count):
        for _ in range(200):
            job = self.plugin._job
            if len(Model.seen) >= count and (job is None or job.done.is_set()):
                return
            time.sleep(.01)
        self.fail(f'{len(Model.seen)} private requests, expected {count}')

    def test_matching_draft_answers_the_turn_without_asking_the_model_again(self):
        self.turn('Hello.')
        self.plugin.progress({'kind': 'warm'})
        self.settle(1)
        self.assertEqual(Model.seen[0]['max_tokens'], 1)
        self.assertEqual(Model.seen[0]['messages'][-1], {'role': 'assistant', 'content': 'Sure thing.'})
        self.plugin.progress({'kind': 'draft', 'text': 'What time is it?'})
        self.settle(2)
        self.assertEqual(self.turn('What time is it?'), 'Draft for: What time is it?')
        self.assertEqual(len(self.asked), 1, 'the draft was the request Hermes was about to make')

    def test_a_draft_still_matches_when_hermes_sends_back_the_replies_own_thinking(self):
        for said in ('Hello.', 'And you?'):
            self.turn(said, thought=f'They said {said}')
            self.plugin.progress({'kind': 'draft', 'text': 'What time is it?'})
            for _ in range(200):
                if self.plugin._job.done.is_set(): break
                time.sleep(.01)
            before = len(self.asked)
            self.assertEqual(self.turn('What time is it?', thought='Again.'), 'Draft for: What time is it?')
            self.assertEqual(len(self.asked), before)

    def test_after_an_interruption_the_draft_reads_only_what_was_heard(self):
        self.turn('Tell me about the sea.', reply='It is deep. It is salty.')
        self.plugin.progress({'kind': 'warm'})
        self.settle(1)
        self.plugin.progress({'kind': 'heard', 'text': 'It is deep.'})
        self.settle(2)
        self.assertEqual(Model.seen[1]['messages'][-1]['content'], 'It is deep.\u2014', 'the cut reply is read while they talk')
        self.plugin.progress({'kind': 'draft', 'text': 'How deep?'})
        self.settle(3)
        self.assertEqual(self.turn('How deep?'), 'Draft for: How deep?')
        self.assertEqual(len(self.asked), 1)

    def test_a_cut_belongs_to_one_reply_even_when_the_same_words_are_said_again(self):
        self.turn('Hello.', reply='It is deep. It is salty.')
        self.turn('Tell me about the sea.', reply='It is deep. It is salty.')
        self.plugin.progress({'kind': 'heard', 'text': 'It is deep.'})
        self.turn('Again?', reply='It is deep.\u2014 And blue.')
        self.plugin.progress({'kind': 'heard', 'text': 'It is'})
        self.plugin.progress({'kind': 'draft', 'text': 'Why?'})
        self.assertEqual([entry['content'] for entry in self.plugin._job.body['messages'] if entry['role'] == 'assistant'],
                         ['It is deep. It is salty.', 'It is deep. It is salty.', 'It is\u2014'],
                         'only the latest interruption stays cut')
        for _ in range(200):
            if self.plugin._job.done.is_set(): break
            time.sleep(.01)
        self.assertEqual(self.turn('Why?'), 'Draft for: Why?')

    def test_any_difference_discards_the_draft(self):
        for label, said, extra in (('words', 'What time is it in Rome?', {}), ('options', 'What time is it?', {'temperature': 0.1})):
            with self.subTest(label):
                self.turn('Hello.')
                self.plugin.progress({'kind': 'draft', 'text': 'What time is it?'})
                self.settle(1)
                before = len(self.asked)
                self.assertEqual(self.turn(said, reply='Real answer.', **extra), 'Real answer.')
                self.assertEqual(len(self.asked), before + 1)
                self.assertIsNone(self.plugin._job)

    def test_a_draft_that_is_not_ready_is_dropped_and_its_connection_closed(self):
        self.turn('Hello.')
        Model.hold.clear()
        self.plugin.progress({'kind': 'draft', 'text': 'What time is it?'})
        for _ in range(200):
            if Model.seen: break
            time.sleep(.01)
        job, began = self.plugin._job, time.monotonic()
        self.assertEqual(self.turn('What time is it?', reply='Real answer.'), 'Real answer.')
        self.assertLess(time.monotonic() - began, 1.5)
        self.assertTrue(job.done.wait(2), 'the private request must end when it is dropped')
        self.assertIsNone(job.answer)
        Model.hold.set()

    def test_no_private_request_for_a_remote_model_a_tool_step_or_background_work(self):
        self.turn('Hello.', url='https://api.example.com/v1')
        self.plugin.progress({'kind': 'draft', 'text': 'Hi'})
        self.turn('Hello.', platform='cron')
        self.plugin.progress({'kind': 'draft', 'text': 'Hi'})
        self.assertIsNone(self.plugin._job)
        self.assertEqual(Model.seen, [])
        call = SimpleNamespace(content='', tool_calls=[object()])
        self.plugin.llm_execution(request={'messages': [{'role': 'user', 'content': 'x'}]}, session_id='main',
                                  next_call=lambda _r: SimpleNamespace(choices=[SimpleNamespace(message=call)]),
                                  base_url=self.url, api_mode='chat_completions')
        self.assertIsNone(self.plugin._last)

    def test_interrupted_reply_is_sent_only_as_far_as_heard_in_every_later_turn_and_after_restart(self):
        full = 'First, open the door. Then turn left. Finally, sit down.'
        self.turn('How do I get in?', reply=full)
        self.plugin.progress({'kind': 'heard', 'text': 'First, open the door. Then'})
        self.turn('Wait, which door?')
        self.assertEqual(self.asked[-1]['messages'][2]['content'], 'First, open the door. Then\u2014')
        self.turn('Thanks.')
        self.assertEqual(self.asked[-1]['messages'][2]['content'], 'First, open the door. Then\u2014')
        self.assertEqual(self.history[2]['content'], full, 'Hermes keeps the full reply')
        self.plugin._cuts = None  # A restarted gateway reads the cut back.
        self.turn('One more thing.')
        self.assertEqual(self.asked[-1]['messages'][2]['content'], 'First, open the door. Then\u2014')

    def test_a_reply_heard_to_the_end_is_not_cut(self):
        self.turn('Hi.', reply='All of it.')
        self.plugin.progress({'kind': 'heard', 'text': 'All  of it.'})
        self.turn('Next.')
        self.assertEqual(self.asked[-1]['messages'][2]['content'], 'All of it.')

    def test_only_a_caller_with_the_key_reaches_the_plugin(self):
        self.turn('Hello.')
        door = json.loads((Path(self.home.name) / 'runtime/assistant-voice-turn.json').read_text())
        with self.assertRaises(Exception):
            with Client(door['address'], authkey=b'wrong') as call:
                call.send_bytes(b'{}')
        with Client(door['address'], authkey=bytes.fromhex(door['key'])) as call:
            call.send_bytes(json.dumps({'kind': 'heard', 'text': 'Sure'}).encode())
        for _ in range(200):
            if self.plugin._heard: break
            time.sleep(.01)
        self.assertEqual(list(self.plugin._cuts.values()), ['Sure\u2014'])


if __name__ == '__main__':
    unittest.main()
