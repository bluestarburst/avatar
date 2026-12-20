"""Native cron/mailbox and committed Bot Chat projection contracts.

Uses real Hermes job, lease and SessionDB APIs in disposable homes. The event
sink represents the dashboard transport; no model or external provider is used.
"""
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import types
import unittest
from unittest.mock import patch

source = os.environ.get('ASSISTANT_TEST_HERMES_SOURCE')
if not source:
    raise RuntimeError('Set ASSISTANT_TEST_HERMES_SOURCE to the qualified installed Hermes source')
sys.path.insert(0, source)
sys.path.insert(0, str(Path(__file__).parents[1] / 'src-tauri/src'))
spec = importlib.util.spec_from_file_location('scheduled_adapter', Path(__file__).parents[1] / 'src-tauri/src/hermes_native_conversation.py')
adapter = importlib.util.module_from_spec(spec)
spec.loader.exec_module(adapter)


class ScheduledDeliveryContracts(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='assistant-cron-delivery-')
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name) / 'hermes'
        self.home = self.root / 'profiles' / 'assistant-companion'
        self.home.mkdir(parents=True)
        (self.home / 'config.yaml').write_text('model: test-model\n')
        self.environment = patch.dict(os.environ, HERMES_HOME=str(self.root), ASSISTANT_HERMES_ROOT=str(self.root))
        self.environment.start(); self.addCleanup(self.environment.stop)
        from hermes_constants import set_hermes_home_override, reset_hermes_home_override
        token = set_hermes_home_override(self.root)
        self.addCleanup(reset_hermes_home_override, token)
        from hermes_state import SessionDB
        self.db = SessionDB(db_path=self.home / 'state.db')
        self.addCleanup(self.db.close)
        self.db.create_session('bot-session', 'tui')
        self.db.set_session_title('bot-session', 'Bot Chat')
        from tui_gateway import server
        self.agent = types.SimpleNamespace(_turn_author=None)
        self.session = {'profile_home': str(self.home), 'session_key': 'bot-session', 'agent': self.agent}
        self.events = []
        self.sessions = patch.object(server, '_sessions', {'live-bot': self.session})
        self.sessions.start(); self.addCleanup(self.sessions.stop)
        self.broadcast = patch.object(server, '_broadcast_global_event', lambda kind, value: self.events.append((kind, value)))
        self.broadcast.start(); self.addCleanup(self.broadcast.stop)
        self.native_sink = patch.object(server, 'write_json', lambda frame: True)
        self.native_sink.start(); self.addCleanup(self.native_sink.stop)
        adapter._attach_bot_chat_completion_observer(self.home, 'live-bot', self.session, 'main-chat', 'bot-session')
        self.observer = self.session['_assistant_bot_chat_completion_observer']

    def complete(self, text='Hello!'):
        user = self.db.append_message('bot-session', 'user', 'Scheduled job output: Hello!')
        final = self.db.append_message('bot-session', 'assistant', text, finish_reason='stop')
        frame = {'method': 'event', 'params': {'type': 'message.complete', 'session_id': 'live-bot',
            'payload': {'status': 'complete', 'text': text, 'persisted_turn': {
                'user_row_id': user, 'final_assistant_row_id': final, 'row_ids': [user, final]}}}}
        from tui_gateway import server
        server.write_json(frame)
        return frame

    def test_real_cron_delivers_to_the_local_companion_mailbox_without_a_messaging_platform(self):
        from cron.jobs import create_job
        from cron.scheduler import run_job
        from cron.scheduler_delivery import _deliver_to_bot_chat
        from hermes_cli.active_sessions import try_acquire_active_session
        lease, error = try_acquire_active_session(session_id='bot-session', surface='tui', config={}, registry_home=self.home,
            metadata={'bot_live_delivery_consumer': True, 'live_session_id': 'live-bot'})
        self.assertIsNone(error); self.addCleanup(lease.release)
        scripts = self.root / 'scripts'
        scripts.mkdir()
        (scripts / 'hello.py').write_text('print("Hello!")\n', encoding='utf-8')
        job = create_job(prompt='Say hello', schedule='0 18 * * *', deliver='bot-chat:assistant-companion',
                         script='hello.py', interpreter=sys.executable, no_agent=True)
        self.assertEqual(job['deliver'], 'bot-chat:assistant-companion')
        keys = []
        for execution in ('execution-one', 'execution-two'):
            job['execution_id'] = execution
            success, document, output, error = run_job(job, execution_id=execution)
            self.assertTrue(success, error)
            self.assertIn('Hello!', document)
            outcome = _deliver_to_bot_chat(job, output, 'assistant-companion')
            self.assertIn('queued', outcome)
            receipt = job['_bot_chat_delivery_receipts']['bot-chat:assistant-companion']
            keys.append(receipt['delivery_id'])
            parked = json.loads((self.root / 'cron' / 'bot_chat_pending' / f'{keys[-1]}.json').read_text())
            self.assertEqual(parked['status'], 'queued')
            self.assertIn('Hello!', parked['content'])
        self.assertNotEqual(*keys, 'Recurring identical text must have distinct native execution receipts')

    def test_committed_replies_recover_in_order_until_transcript_ack_and_identical_runs_remain_distinct(self):
        first_frame = self.complete()
        # An asynchronous native wire sink can outlive this turn. Its queued
        # frame must not use the next foreground turn's author when drained.
        self.agent._turn_author = {'id': 'assistant-human:' + 'b' * 64}
        first = adapter.pending_chat_completion(self.home, 'main-chat')
        self.assertEqual(first['text'], 'Hello!')
        self.assertEqual(first['sessionId'], 'companion:bot-session')
        self.assertEqual(first['chatResult'], {'conversationId': 'main-chat'})
        self.observer.write(first_frame)
        self.assertEqual(adapter.pending_chat_completion(self.home, 'main-chat'), first)
        self.agent._turn_author = None
        self.complete()
        self.observer.close()
        # No product client was present; a new adapter reads its pending projection.
        with self.assertRaises(ValueError):
            adapter.acknowledge_chat_completion(self.home, 'another-chat', first['deliveryId'])
        ack = adapter.acknowledge_chat_completion(self.home, 'main-chat', first['deliveryId'])
        second = ack['chatCompletions'][0]
        self.assertEqual(second['text'], first['text'])
        self.assertNotEqual(second['deliveryId'], first['deliveryId'])
        self.assertGreater(second['rowId'], first['rowId'])
        self.assertEqual(adapter.pending_chat_completion(self.home, 'another-chat'), None)
        self.assertEqual(adapter.acknowledge_chat_completion(self.home, 'main-chat', second['deliveryId'])['chatCompletions'], [])
        self.assertEqual(adapter.acknowledge_chat_completion(self.home, 'main-chat', first['deliveryId'])['status'], 'acknowledged')

    def test_only_native_committed_background_rows_are_projected(self):
        for author in ({'assistantHumanInput': {'conversationId': 'main-chat'}}, {'id': 'assistant-result:' + 'a' * 64}):
            self.agent._turn_author = author
            self.complete()
        self.assertEqual(self.events, [])
        self.agent._turn_author = None
        frame = self.complete('Saved native reply')
        count = len(self.events)
        frame['params']['payload']['text'] = 'Forged reply'
        self.observer.write(frame)
        self.assertEqual(len(self.events), count)
        self.assertEqual(adapter.pending_chat_completion(self.home, 'main-chat')['text'], 'Saved native reply')

    def pending(self):
        return adapter.pending_chat_completion(self.home, 'main-chat')

    def saved_projection(self):
        text = 'Café is ready 👋'
        self.complete(text)
        path, = (self.home / 'runtime' / 'assistant-chat-completions').glob('*.json')
        self.assertEqual(self.pending()['text'], text, "The adapter's own write must be readable")
        return path

    def test_a_projection_other_accounts_can_read_is_refused(self):
        path = self.saved_projection()
        if os.name == 'nt':
            # Everyone, read only.
            subprocess.run(['icacls', str(path), '/grant', '*S-1-1-0:(R)'], check=True, capture_output=True)
        else:
            path.chmod(0o644)
        with self.assertRaisesRegex(ValueError, 'not private'):
            self.pending()

    def test_a_projection_owned_by_another_user_is_refused(self):
        self.saved_projection()
        # Giving a file away needs privileges, so change who is asking instead.
        if os.name == 'nt':
            import win32security
            other = win32security.ConvertStringSidToSid('S-1-5-21-1-2-3-1001')
            current = patch.object(win32security, 'GetTokenInformation', lambda token, kind:
                (other, 0) if kind == win32security.TokenUser else other)
        else:
            current = patch.object(os, 'getuid', return_value=os.getuid() + 1)
        with current, self.assertRaisesRegex(ValueError, 'not private'):
            self.pending()

    def test_an_unreadable_security_descriptor_is_refused(self):
        path = self.saved_projection()
        if os.name == 'nt':
            import win32security
            denied = patch.object(win32security, 'GetNamedSecurityInfo', side_effect=OSError('denied'))
            with denied, self.assertRaisesRegex(ValueError, 'not private'):
                self.pending()
            return
        # POSIX decides from lstat, not a security descriptor. A non-regular
        # path is the same refusal: the projection is not a private file.
        path.unlink()
        path.mkdir()
        with self.assertRaisesRegex(ValueError, 'not private'):
            self.pending()


if __name__ == '__main__':
    unittest.main()
