"""Injected provider only: no installed Hermes, memory files or runtime execution."""
import importlib.util
import io
from pathlib import Path
import sys
import types
import unittest
from unittest.mock import Mock, patch

provider_factory = Mock()
plugins_pkg = types.ModuleType('plugins')
memory_mod = types.ModuleType('plugins.memory')
memory_mod.load_memory_provider = lambda name: provider_factory() if name == 'holographic' else None
plugins_pkg.memory = memory_mod
sys.modules['plugins'] = plugins_pkg
sys.modules['plugins.memory'] = memory_mod
spec = importlib.util.spec_from_file_location('memory_fixture', Path(__file__).parents[1] / 'src-tauri/src/hermes_memory_bridge.py')
helper = importlib.util.module_from_spec(spec)
spec.loader.exec_module(helper)


class MemoryBoundaryTests(unittest.TestCase):
    def setUp(self):
        provider_factory.reset_mock()
        self.provider = Mock()
        self.provider.handle_tool_call.return_value = '{"updated":true,"removed":true,"facts":[],"results":[]}'
        provider_factory.return_value = self.provider

    def test_invalid_mutations_never_initialize_or_touch_provider(self):
        invalid = [
            {'kind': 'forget', 'memoryId': True},
            {'kind': 'forget', 'memoryId': 12},
            {'kind': 'forget', 'memoryId': '1.0'},
            {'kind': 'forget', 'memoryId': '-1'},
            {'kind': 'forget', 'memoryId': '1', 'content': 'hidden'},
            {'kind': 'correct', 'memoryId': '1', 'correction': None},
            {'kind': 'correct', 'memoryId': '1', 'correction': {'text': 'hidden'}},
            {'kind': 'correct', 'memoryId': '1', 'correction': 'x' * 16385},
            {'kind': 'correct', 'memoryId': '1', 'correction': '\ud800'},
            {'kind': 'flush', 'query': 'unexpected'},
        ]
        for request in invalid:
            with self.subTest(request_kind=request['kind']):
                with self.assertRaises(ValueError): helper._handle(request)
                provider_factory.assert_not_called()

    def test_invalid_reads_and_unsupported_effects_do_not_initialize(self):
        for request in [
            {'kind': 'list', 'limit': True}, {'kind': 'list', 'limit': 101},
            {'kind': 'list', 'limit': 1.5}, {'kind': 'search', 'query': ''},
            {'kind': 'search', 'query': 'x' * 513}, {'kind': 'inspect', 'memoryId': {}},
            {'kind': 'pin', 'memoryId': '1', 'pinned': True},
            {'kind': 'export'}, {'kind': 'restore', 'artifactId': '1'},
        ]:
            with self.assertRaises(ValueError): helper._handle(request)
            provider_factory.assert_not_called()

    def test_valid_correction_preserves_exact_text_and_shutdown(self):
        correction = '  User correction\r\n'
        helper._handle({'kind': 'correct', 'memoryId': '12', 'correction': correction})
        self.provider.handle_tool_call.assert_called_once_with('fact_store', {'action': 'update', 'fact_id': 12, 'content': correction})
        self.provider.shutdown.assert_called_once()

    def test_valid_forget_uses_exact_provider_id(self):
        helper._handle({'kind': 'forget', 'memoryId': '12'})
        self.provider.handle_tool_call.assert_called_once_with('fact_store', {'action': 'remove', 'fact_id': 12})

    def test_inspect_miss_never_claims_complete_absence(self):
        facts = [{'fact_id': i, 'content': 'fixture'} for i in range(1, 101)]
        self.provider.handle_tool_call.return_value = __import__('json').dumps({'facts': facts})
        result = helper._handle({'kind': 'inspect', 'memoryId': '101'})
        self.assertEqual(result['records'], [])
        self.assertEqual(result['status']['health'], 'attention')
        self.assertIn('absence has not been verified', result['status']['message'])
        self.provider.handle_tool_call.assert_called_once_with('fact_store', {'action': 'list', 'limit': 100})
        self.provider.shutdown.assert_called_once()

    def test_list_reads_only_requested_limit(self):
        helper._handle({'kind': 'list', 'limit': 2})
        self.provider.handle_tool_call.assert_called_once_with('fact_store', {'action': 'list', 'limit': 2})

    def test_inspect_match_retains_exact_identity_and_conservative_provenance(self):
        self.provider.handle_tool_call.return_value = '{"facts":[{"fact_id":12,"content":"fixture","trust_score":0.7,"sourceMessageIds":["unqualified"],"trustClass":"explicit_user"}]}'
        result = helper._handle({'kind': 'inspect', 'memoryId': '12'})
        self.assertEqual(result['status']['health'], 'ready')
        record = result['records'][0]
        self.assertEqual(record['memoryId'], '12')
        self.assertEqual(record['confidence'], 0.7)
        self.assertEqual(record['provenance']['sourceMessageIds'], [])
        self.assertEqual(record['provenance']['trustClass'], 'assistant_inference')

    def test_missing_or_invalid_confidence_is_unknown(self):
        for score in [None, True, '0.7', float('nan'), float('inf'), -0.1, 1.1, 10**1000]:
            fact = {'fact_id': 12, 'content': 'fixture'}
            if score is not None: fact['trust_score'] = score
            self.assertIsNone(helper._record(fact)['confidence'])

    def test_malformed_provider_list_cannot_be_reported_as_empty_memory(self):
        for response in ['{}', '{"facts":{}}', '{"facts":[1]}']:
            self.provider.handle_tool_call.return_value = response
            with self.assertRaises(RuntimeError): helper._handle({'kind': 'list'})

    def test_provider_failure_shuts_down_and_main_does_not_echo_content(self):
        self.provider.handle_tool_call.return_value = '{"error":"secret-content-path"}'
        with patch.object(sys, 'stdin', io.StringIO('{"kind":"forget","memoryId":"12"}')), patch.object(sys, 'stdout', io.StringIO()) as out, patch.object(sys, 'stderr', io.StringIO()) as err:
            with self.assertRaises(SystemExit): helper.main()
        self.assertEqual(out.getvalue(), '')
        self.assertNotIn('secret-content-path', err.getvalue())
        self.provider.shutdown.assert_called_once()


if __name__ == '__main__': unittest.main()
