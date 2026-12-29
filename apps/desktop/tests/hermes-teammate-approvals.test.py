import importlib.util
import json
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest import mock

path = Path(__file__).parents[1] / 'src-tauri/src/hermes_delegation.py'
spec = importlib.util.spec_from_file_location('delegation', path)
delegation = importlib.util.module_from_spec(spec)
spec.loader.exec_module(delegation)

DELIVERY = 'a' * 64


class Gateway:
    """The teammate's gateway, as its public client answers."""

    def __init__(self):
        self.status, self.admission, self.calls = 'waiting', 'admission-1', []
        self.prompts = [{'kind': 'approval', 'prompt_id': 'p1', 'execution_generation': 3, 'command': 'rm -r build',
                         'description': 'recursive delete', 'choices': ['once', 'session', 'deny']},
                        {'kind': 'clarify', 'prompt_id': 'q1', 'execution_generation': 3}]

    def rpc(self, method, **params):
        self.calls.append((method, params))
        return {'session.active_list': {'sessions': [{'id': 'session-1', 'status': self.status}]},
                'session.resume': {'subscription_id': 'sub', 'prompts': self.prompts,
                                   'pending': [{'admission_id': self.admission, 'status': 'started'}]},
                'session.detach': {}, 'approval.respond': {'status': 'resolved'}}[method]

    def close(self):
        pass

    def methods(self):
        return [method for method, _ in self.calls]


class TeammateApprovalTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        root = Path(folder.name).resolve()
        home = root / 'profiles' / 'builder'
        home.mkdir(parents=True)
        (home / 'state.db').touch()
        self.receipt = {'delivery_id': DELIVERY, 'status': 'claimed', 'profile_home': str(home),
                        'session_id': 'session-1', 'admission_id': 'admission-1'}
        self.gateway, self.dials = Gateway(), 0

        def module(name, **values):
            result = types.ModuleType(name)
            result.__dict__.update(values)
            return result

        stubs = [module('bots'), module('bots.live_delivery', read_delivery_result=lambda _home, _id: self.receipt)]
        for patch in (mock.patch.dict(sys.modules, {stub.__name__: stub for stub in stubs}),
                      mock.patch.object(delegation, '_root', lambda: root),
                      mock.patch.object(delegation, '_TeammateGateway', self.dial), mock.patch.dict(delegation._gateways)):
            patch.start()
            self.addCleanup(patch.stop)

    def dial(self, _home):
        self.dials += 1
        return self.gateway

    def read(self):
        return delegation.read_bot_approvals([{'deliveryId': DELIVERY, 'profileId': 'builder'}])['botApprovals']

    def answer(self, prompt='p1', generation=3, choice='once'):
        return delegation.answer_bot_approval(DELIVERY, 'builder', prompt, generation, choice)['status']

    def test_reads_the_approval_and_leaves_the_session(self):
        self.assertEqual(self.read(), [{'deliveryId': DELIVERY, 'profileId': 'builder', 'promptId': 'p1', 'generation': 3,
                                        'command': 'rm -r build', 'description': 'recursive delete',
                                        'choices': ['once', 'session', 'deny']}])
        self.assertEqual(self.gateway.methods(), ['session.active_list', 'session.resume', 'session.detach'])
        json.dumps(self.read())

    def test_keeps_one_connection_until_it_fails(self):
        self.read()
        self.read()
        self.assertEqual(self.dials, 1)
        with mock.patch.object(self.gateway, 'rpc', side_effect=OSError('closed')), self.assertRaises(OSError):
            self.read()
        self.read()
        self.assertEqual(self.dials, 2)

    def test_never_joins_a_teammate_that_does_not_wait(self):
        self.gateway.status = 'working'
        self.assertEqual(self.read(), [])
        self.assertEqual(self.gateway.methods(), ['session.active_list'])

    def test_ignores_finished_work_and_another_turn_in_the_same_chat(self):
        self.gateway.admission = 'someone-else'
        self.assertEqual(self.read(), [])
        self.assertEqual(self.gateway.methods()[-1], 'session.detach')
        self.gateway.calls.clear()
        self.receipt['status'] = 'settled'
        self.assertEqual(self.read(), [])
        self.assertEqual(self.gateway.calls, [])

    def test_answers_only_the_approval_that_was_shown(self):
        self.assertEqual(self.answer(generation=4), 'conflict')
        self.assertEqual(self.answer(prompt='q1'), 'conflict')
        self.assertEqual(self.answer(choice='always'), 'conflict')
        self.assertNotIn('approval.respond', self.gateway.methods())
        self.assertEqual(self.answer(), 'ok')
        self.assertIn(('approval.respond', {'session_id': 'session-1', 'prompt_id': 'p1', 'execution_generation': 3,
                                            'choice': 'once'}), self.gateway.calls)
        self.assertEqual(self.gateway.methods()[-1], 'session.detach')

    def test_refuses_the_companion_and_paths(self):
        for profile in (delegation.PROFILE, '../builder'):
            with self.assertRaises(ValueError):
                delegation.read_bot_approvals([{'deliveryId': DELIVERY, 'profileId': profile}])


if __name__ == '__main__':
    unittest.main()
