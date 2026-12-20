import importlib.util
import unittest
from pathlib import Path

path = Path(__file__).parents[1] / 'src-tauri/src/hermes_delegation.py'
spec = importlib.util.spec_from_file_location('delegation', path)
delegation = importlib.util.module_from_spec(spec)
spec.loader.exec_module(delegation)


def asked(*targets):
    """One assistant turn that messaged each (delivery, profile), and Hermes' receipts for it."""
    calls = [{'id': f'call-{key}', 'function': {'name': 'message_agent', 'arguments': '{"message": "brief"}'}} for key, _ in targets]
    receipts = [{'role': 'tool', 'tool_call_id': f'call-{key}',
                 'content': f'{{"status": "queued", "delivery_id": "{key}", "avatar_profile_id": "{profile}"}}'}
                for key, profile in targets]
    return [{'role': 'assistant', 'tool_calls': calls}, *receipts]


class NestedWorkerTests(unittest.TestCase):
    def setUp(self):
        self.original = delegation._stock_worker
        self.addCleanup(setattr, delegation, '_stock_worker', self.original)

    def stock(self, turns):
        def worker(root, key, profile, brief, follow=False):
            result = {'deliveryId': key, 'profileId': profile, 'status': 'settled', 'brief': brief, 'text': '',
                      'tools': [], 'reportWrites': {}}
            return {**result, 'turns': [(turns.get(key, []), True)]} if follow else result
        delegation._stock_worker = worker

    def test_lists_each_worker_a_worker_asked_after_the_one_that_asked_it(self):
        research, relay, deeper = 'a' * 32, 'b' * 32, 'c' * 32
        self.stock({research: asked((relay, 'default'), (research, 'researcher'), ('d' * 32, delegation.PROFILE)),
                    relay: asked((deeper, 'builder'))})
        nested = delegation._nested_workers(Path('/hermes'), [(research, 'researcher')])
        # A message back to the Conversation is its reply, and a worker is never listed twice.
        self.assertEqual([(w['deliveryId'], w['parentDeliveryId']) for w in nested], [(relay, research), (deeper, relay)])
        self.assertNotIn('reportWrites', nested[0])

    def test_stops_at_the_depth_a_thread_id_can_hold(self):
        chain = [chr(ord('a') + index) * 32 for index in range(delegation.MAX_NESTED_DEPTH + 3)]
        self.stock({parent: asked((child, 'researcher')) for parent, child in zip(chain, chain[1:])})
        nested = delegation._nested_workers(Path('/hermes'), [(chain[0], 'researcher')])
        self.assertEqual([w['deliveryId'] for w in nested], chain[1:delegation.MAX_NESTED_DEPTH + 1])


if __name__ == '__main__':
    unittest.main()
