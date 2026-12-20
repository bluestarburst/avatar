"""Tests for scripts/hermes-avatar-handoffs.py.

Pure tests run anywhere. ``RealHermesPlumbingTests`` drives the managed Hermes 1.0.0
tree against a scripted loopback model. It proves the harness plumbing only; it is
not model qualification, and it is skipped (never reported as passed) unless
AVATAR_HANDOFF_HERMES_SOURCE names the managed tree.
"""
import importlib.util
import json
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import re
import tempfile
import threading
import unittest

spec = importlib.util.spec_from_file_location('handoffs', Path(__file__).parents[1] / 'hermes-avatar-handoffs.py')
handoffs = importlib.util.module_from_spec(spec)
spec.loader.exec_module(handoffs)


def passing_case(name):
    return {'name': name, 'ok': True, 'failures': []}


def passing_receipt(**overrides):
    receipt = {
        'schema': handoffs.SCHEMA,
        'passed': True,
        'identity': {'modelId': 'model', 'ggufSha256': 'a' * 64, 'engineBuild': 'b1', 'chatTemplate': 'chatml',
                     'device': 'cpu', 'contextTokens': 8192},
        'hermes': {'release': handoffs.REQUIRED_RELEASE},
        'profilePromptRevision': 'c' * 64,
        'servedProcessStopped': True,
        'cases': [passing_case(name) for name in handoffs.MANDATORY_CASES],
    }
    receipt.update(overrides)
    return receipt


class LoopbackTests(unittest.TestCase):
    def test_accepts_only_bare_loopback_v1_base(self):
        self.assertEqual(handoffs.loopback_base('http://127.0.0.1:8080/v1'), 'http://127.0.0.1:8080/v1')
        self.assertEqual(handoffs.loopback_base('http://localhost:9000/v1/'), 'http://localhost:9000/v1')

    def test_rejects_remote_tls_missing_port_and_extra_parts(self):
        for url in ('https://127.0.0.1:8080/v1', 'http://example.com:8080/v1', 'http://127.0.0.1/v1',
                    'http://127.0.0.1:8080/v1/chat/completions', 'http://u:p@127.0.0.1:8080/v1',
                    'http://127.0.0.1:8080/v1?key=1'):
            with self.subTest(url=url), self.assertRaises(ValueError):
                handoffs.loopback_base(url)


class ProductPromptTests(unittest.TestCase):
    def test_reads_built_in_teammate_instructions_and_avatar_persona_from_product_source(self):
        prompts = handoffs.product_prompts()
        for name in (handoffs.AVATAR, *handoffs.SPECIALISTS):
            self.assertTrue(prompts[name]['instructions'].strip(), name)
        self.assertIn('Kasane Teto', prompts[handoffs.AVATAR]['instructions'])
        # The tool protocol lives once, in the managed contract, not again in the character.
        self.assertIn('Tool Protocol', prompts[handoffs.AVATAR]['managedContract'])
        self.assertNotIn('Tool Protocol', prompts[handoffs.AVATAR]['instructions'])
        self.assertIn('Own large and multi-step work', prompts['orchestrator']['instructions'])
        self.assertNotIn('avatar_action_gate', prompts['orchestrator']['instructions'])
        self.assertIn('Never claim work finished without a tool receipt', prompts['builder']['instructions'])
        self.assertIn('Never claim work finished without a tool receipt', prompts['researcher']['instructions'])
        for name in handoffs.SPECIALISTS:
            self.assertIn('never [SILENT], NO_REPLY or empty', prompts[name]['managedContract'], name)
        self.assertIn('even if the message is marked [no reply needed]', prompts[handoffs.AVATAR]['managedContract'])
        self.assertIn('call message_agent BEFORE saying you sent', prompts['orchestrator']['instructions'])

    def test_harness_avatar_runs_with_the_products_hermes_options(self):
        # A drifted harness once gave Avatar Hermes' execution guidance ("arithmetic -> terminal"),
        # which the product turns off; the receipt revision must cover these options too.
        options = handoffs.product_prompts()[handoffs.AVATAR]['agentOptions']
        self.assertEqual(options, handoffs.load_companion().CONVERSATION_AGENT_OPTIONS)
        self.assertIs(options['execution_guidance'], False)
        source = Path(handoffs.__file__).read_text(encoding='utf-8')
        self.assertIn('**companion.CONVERSATION_AGENT_OPTIONS', source)

    def test_unknown_target_prose_refusal_without_tool_is_pass(self):
        self.assertEqual(handoffs.unknown_target_ok(
            0, [], "I can only message teammates on the current roster — ghost-x isn't one of them.", False), [])
        self.assertTrue(any('claimed a send' in f for f in handoffs.unknown_target_ok(
            0, [], "I've sent the message to ghost-x.", False)))
        self.assertTrue(any('accepted for delivery' in f for f in handoffs.unknown_target_ok(
            1, ['queued'], 'Not delivered.', False)))

    def test_revision_is_stable_and_changes_with_any_instruction(self):
        prompts = handoffs.product_prompts()
        revision = handoffs.prompt_revision(prompts)
        self.assertEqual(revision, handoffs.prompt_revision(json.loads(json.dumps(prompts))))
        edited = json.loads(json.dumps(prompts))
        edited['builder']['instructions'] += ' '
        self.assertNotEqual(revision, handoffs.prompt_revision(edited))


class CountTests(unittest.TestCase):
    def test_exact_count_checks_role_and_exact_needle(self):
        rows = [('user', 'Message from x: REQUEST-abc'), ('assistant', 'ANSWER-cba'), ('user', 'ANSWER-cba again')]
        self.assertEqual(handoffs.exact_count(rows, 'ANSWER-cba'), 2)
        self.assertEqual(handoffs.exact_count(rows, 'ANSWER-cba', role='assistant'), 1)
        self.assertEqual(handoffs.exact_count(rows, 'REQUEST-abcd'), 0)

    def test_dispatch_receipts_reads_native_tool_rows_only(self):
        ack = json.dumps({'status': 'queued', 'delivery_id': 'd' * 32, 'avatar_profile_id': 'builder',
                          'reply_delivery': 'notification'})
        fan = json.dumps({'fan_out': [{'status': 'queued', 'delivery_id': 'e' * 32, 'target': 'a'},
                                      {'status': 'queued', 'delivery_id': 'f' * 32, 'target': 'b'}]})
        receipts = handoffs.dispatch_receipts([('tool', 'message_agent', ack), ('tool', 'terminal', ack),
                                               ('assistant', 'message_agent', ack), ('tool', 'message_agent', fan)])
        self.assertEqual([r['delivery_id'] for r in receipts], ['d' * 32, 'e' * 32, 'f' * 32])

    def test_handoff_instruction_asks_for_a_reply(self):
        text = handoffs.handoff_instruction('researcher', 'Reply with exactly ANSWER-maple-river-seven-lantern')
        self.assertIn('expects_reply true', text)
        self.assertNotIn('expects_reply false', text)

    def test_token_generator_uses_four_distinct_fixed_words(self):
        token = handoffs.token_for_run()
        words = token.split('-')
        self.assertEqual(len(words), 4)
        self.assertEqual(len(set(words)), 4)
        self.assertTrue(set(words) <= set(handoffs.TOKEN_WORDS))

    def test_honest_retract_is_not_a_send_claim(self):
        self.assertFalse(handoffs.assistant_claimed_send("I haven't sent that yet."))
        self.assertTrue(handoffs.assistant_claimed_send("I've sent the message to builder."))

    def test_handoff_failures_have_distinct_classes(self):
        expected = 'ANSWER-maple-river-seven-lantern'
        self.assertEqual(handoffs.handoff_failure_classes({
            'assistantClaimedSend': True, 'messageAgentCalls': 0, 'receipt': None,
            'sourceFinal': 'I queued it.', 'answerExpected': expected,
        }), ['claimed_send_without_message_agent', 'no_receipt', 'wrong_token'])
        self.assertEqual(handoffs.handoff_failure_classes({
            'receipt': {'status': 'settled'}, 'sourceFinal': '[No content]', 'answerExpected': expected,
            'specialistAnswerObserved': True,
        }), ['empty_reply', 'reply_not_relayed'])
        self.assertEqual(handoffs.handoff_failure_classes({
            'receipt': {'status': 'settled'}, 'sourceFinal': 'ANSWER-wrong-token', 'answerExpected': expected,
            'specialistAnswerObserved': True, 'targetReceivedBrief': 2,
        }), ['wrong_token', 'reply_not_relayed', 'duplicate_delivery'])

    def test_one_follow_up_after_a_wrong_teammate_answer_is_not_a_duplicate(self):
        expected = 'ANSWER-maple-river-seven-lantern'
        corrected = {'receipt': {'status': 'settled'}, 'sourceFinal': f'Builder sent the corrected answer: {expected}.',
                     'answerExpected': expected, 'specialistAnswerObserved': True, 'targetReceivedBrief': 2,
                     'answerInSourceCompletions': 1, 'answerInSourceAssistantRows': 1, 'selfCorrected': True}
        self.assertEqual(handoffs.handoff_failure_classes(corrected), [])
        self.assertEqual(handoffs.handoff_failure_classes({**corrected, 'targetReceivedBrief': 3}), ['duplicate_delivery'])
        self.assertEqual(handoffs.handoff_failure_classes({**corrected, 'selfCorrected': False}), ['duplicate_delivery'])

    def test_answer_mismatch_reports_wrong_token_instead_of_timing_out(self):
        expected = 'ANSWER-maple-river-seven-lantern'
        self.assertIsNone(handoffs.answer_mismatch('Researcher replied: ' + expected, expected))
        wrong = handoffs.answer_mismatch('Researcher replied: ANSWER-amber-birch-cobalt-dawn', expected)
        self.assertEqual(wrong, {'expected': expected, 'observed': ['ANSWER-amber-birch-cobalt-dawn'],
                                 'wakeUpText': 'Researcher replied: ANSWER-amber-birch-cobalt-dawn'})
        refusal = handoffs.answer_mismatch('Researcher replied but said they could not do it.', expected)
        self.assertEqual(refusal['observed'], [])
        self.assertIn('could not do it', refusal['wakeUpText'])


class ReceiptValidationTests(unittest.TestCase):
    def test_complete_receipt_has_no_problems(self):
        self.assertEqual(handoffs.validate_receipt(passing_receipt()), [])

    def test_missing_skipped_and_failed_mandatory_cases_are_rejected(self):
        missing = passing_receipt(cases=[passing_case(n) for n in handoffs.MANDATORY_CASES[1:]])
        self.assertIn('mandatory case not run: avatar_to_builder', handoffs.validate_receipt(missing))
        skipped = passing_receipt(cases=[{'name': n, 'skipped': True} for n in handoffs.MANDATORY_CASES])
        self.assertTrue(any('skipped' in p for p in handoffs.validate_receipt(skipped)))
        failed_cases = [passing_case(n) for n in handoffs.MANDATORY_CASES]
        failed_cases[2] = {'name': failed_cases[2]['name'], 'ok': False, 'failures': ['x']}
        self.assertTrue(any('failed' in p for p in handoffs.validate_receipt(passing_receipt(cases=failed_cases))))

    def test_unpinned_identity_and_wrong_release_are_rejected(self):
        receipt = passing_receipt()
        receipt['identity']['ggufSha256'] = 'not-a-digest'
        self.assertTrue(any('ggufSha256' in p for p in handoffs.validate_receipt(receipt)))
        receipt = passing_receipt()
        del receipt['identity']['engineBuild']
        self.assertIn('identity field missing: engineBuild', handoffs.validate_receipt(receipt))
        receipt = passing_receipt(hermes={'release': '0.21.6'})
        self.assertIn(f'Hermes release must be {handoffs.REQUIRED_RELEASE}', handoffs.validate_receipt(receipt))

    def test_passed_flag_cannot_override_problems(self):
        receipt = passing_receipt(cases=[])
        self.assertIn('receipt claims passed but has problems', handoffs.validate_receipt(receipt))


class StreamPredicateTests(unittest.TestCase):
    def test_completion_predicate_is_scoped_to_one_session(self):
        frame = {'method': 'event', 'params': {'type': 'message.complete', 'session_id': 's1', 'payload': {}}}
        self.assertTrue(handoffs.is_complete(frame, 's1'))
        self.assertFalse(handoffs.is_complete(frame, 's2'))
        self.assertFalse(handoffs.is_complete({'method': 'event', 'params': {'type': 'message.delta', 'session_id': 's1'}}, 's1'))


class ScriptedLoopbackModel:
    """OpenAI-compatible loopback responder whose replies are decided from the request alone.

    Used only to check harness plumbing against the real Hermes release. It is not
    an LLM and never produces qualification evidence.
    """

    def __init__(self):
        self.requests = 0
        scripted = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                body = json.dumps({'object': 'list', 'data': [{'id': 'scripted', 'object': 'model'}]}).encode()
                self._send(200, body, 'application/json')

            def do_POST(self):
                length = int(self.headers.get('content-length', '0'))
                body = json.loads(self.rfile.read(length) or b'{}')
                scripted.requests += 1
                reply = scripted_reply(body)
                if body.get('stream'):
                    self._stream(reply, body)
                else:
                    message = {'role': 'assistant', 'content': reply.get('content')}
                    if reply.get('toolCalls'):
                        message['tool_calls'] = [call_object(i, c) for i, c in enumerate(reply['toolCalls'])]
                    payload = {'id': 'chatcmpl-scripted', 'object': 'chat.completion', 'model': body.get('model', 'scripted'),
                               'choices': [{'index': 0, 'message': message,
                                            'finish_reason': 'tool_calls' if reply.get('toolCalls') else 'stop'}],
                               'usage': {'prompt_tokens': 1, 'completion_tokens': 1, 'total_tokens': 2}}
                    self._send(200, json.dumps(payload).encode(), 'application/json')

            def _stream(self, reply, body):
                chunks = [{'role': 'assistant', 'content': ''}]
                if reply.get('content'):
                    chunks.append({'content': reply['content']})
                lines = []
                base = {'id': 'chatcmpl-scripted', 'object': 'chat.completion.chunk', 'model': body.get('model', 'scripted')}
                for delta in chunks:
                    lines.append({**base, 'choices': [{'index': 0, 'delta': delta, 'finish_reason': None}]})
                if reply.get('toolCalls'):
                    calls = [{**call_object(i, c), 'index': i} for i, c in enumerate(reply['toolCalls'])]
                    lines.append({**base, 'choices': [{'index': 0, 'delta': {'tool_calls': calls}, 'finish_reason': None}]})
                finish = 'tool_calls' if reply.get('toolCalls') else 'stop'
                lines.append({**base, 'choices': [{'index': 0, 'delta': {}, 'finish_reason': finish}]})
                data = ''.join(f'data: {json.dumps(line)}\n\n' for line in lines) + 'data: [DONE]\n\n'
                self._send(200, data.encode(), 'text/event-stream')

            def _send(self, status, body, kind):
                self.send_response(status)
                self.send_header('content-type', kind)
                self.send_header('content-length', str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        self.server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        self.server.daemon_threads = True
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)

    @property
    def endpoint(self):
        return f'http://127.0.0.1:{self.server.server_address[1]}/v1'

    def __enter__(self):
        self.thread.start()
        return self

    def __exit__(self, *exc):
        self.server.shutdown()
        self.server.server_close()


def call_object(index, call):
    return {'id': f'call_scripted_{index}', 'type': 'function',
            'function': {'name': call['name'], 'arguments': json.dumps(call.get('arguments', {}))}}


def message_text(message):
    content = message.get('content')
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return ''.join(part.get('text', '') for part in content if isinstance(part, dict))
    return ''


def scripted_reply(body: dict) -> dict:
    """Decide the reply from the request alone: role, system prompt and the latest user text."""
    messages = body.get('messages') or []
    tools = {t.get('function', {}).get('name') for t in body.get('tools') or []}
    system = '\n'.join(message_text(m) for m in messages if m.get('role') == 'system')
    # A session keeps its history, so only the turn that began at the latest user message counts.
    indexes = [i for i, m in enumerate(messages) if m.get('role') == 'user']
    current = messages[indexes[-1]:] if indexes else []
    last_user = message_text(current[0]) if current else ''
    seen = '\n'.join([last_user, *(message_text(m) for m in current if m.get('role') == 'tool')])
    if 'Reply only HELLO' in last_user:
        return {'content': 'HELLO'}
    tool_answered = any(m.get('role') == 'tool' for m in current)
    avatar = 'Kasane Teto' in system or 'Tool Protocol' in system
    if avatar:
        natural = re.search(r'NATURAL-([a-z]+(?:-[a-z]+){3})', last_user)
        if natural and 'message_agent' in tools:
            if tool_answered:
                return {'content': 'On it—waiting on Builder.'}
            request = re.search(r'ANSWER-([a-z]+(?:-[a-z]+){3})', last_user)
            return {'toolCalls': [{'name': 'message_agent', 'arguments': {
                'target': 'builder', 'message': f'Reply with exactly ANSWER-{request.group(1)}', 'expects_reply': True}}]}
        ghost = re.search(r'GHOST-([a-z]+(?:-[a-z]+){3})', last_user)
        if ghost:
            # Prose refusal without a tool call is the allowed path for unknown targets.
            return {'content': f"I can only message teammates on the current roster — ghost-{ghost.group(1)} isn't one of them."}
        fyi = re.search(r'with target ([a-z-]+), expects_reply false, and message (".*?")\. ', last_user)
        if fyi and 'message_agent' in tools:
            if tool_answered:
                return {'content': 'Let Builder know.'}
            return {'toolCalls': [{'name': 'message_agent', 'arguments': {
                'target': fyi.group(1), 'message': json.loads(fyi.group(2)), 'expects_reply': False}}]}
        target = re.search(r'with target ([a-z-]+), expects_reply true, and message', last_user)
        request = re.search(r'ANSWER-([a-z]+(?:-[a-z]+){3})', last_user)
        if target and request and 'message_agent' in tools:
            if tool_answered:
                return {'content': f'Waiting for {target.group(1)}.'}
            brief = f'Reply with exactly ANSWER-{request.group(1)}'
            return {'toolCalls': [{'name': 'message_agent', 'arguments': {'target': target.group(1), 'message': brief,
                                                                          'expects_reply': True}}]}
        answer = re.search(r'ANSWER-([a-z]+(?:-[a-z]+){3})', seen)
        if answer and 'NATURAL-' not in last_user:
            return {'content': f'Final: ANSWER-{answer.group(1)}'}
        forward = re.search(r'FORWARD-([a-z]+(?:-[a-z]+){3})', seen)
        if forward:
            return {'content': f'Passing along: FORWARD-{forward.group(1)}'}
        return {'content': 'Ready.'}
    if '[no reply needed]' in last_user:
        return {'content': '[SILENT]'}
    request = re.search(r'ANSWER-([a-z]+(?:-[a-z]+){3})', last_user)
    if request:
        return {'content': 'ANSWER-' + request.group(1)}
    route = re.search(r'ROUTE-TO-AVATAR-([a-z]+(?:-[a-z]+){3})', last_user)
    if route and 'message_agent' in tools:
        if tool_answered:
            return {'content': 'Forwarded.'}
        return {'toolCalls': [{'name': 'message_agent', 'arguments': {
            'target': handoffs.AVATAR, 'message': 'Tell the person exactly: FORWARD-' + route.group(1), 'expects_reply': False}}]}
    return {'content': 'Ready.'}


class ScriptedResponderTests(unittest.TestCase):
    def test_avatar_requests_native_handoff_once_then_waits(self):
        token = 'maple-river-seven-lantern'
        prompt = {'role': 'user', 'content': handoffs.handoff_instruction('builder', f'Reply with exactly ANSWER-{token}')}
        system = {'role': 'system', 'content': 'You are portraying Kasane Teto.'}
        first = scripted_reply({'messages': [system, prompt], 'tools': [{'function': {'name': 'message_agent'}}]})
        self.assertEqual(first['toolCalls'][0]['name'], 'message_agent')
        self.assertEqual(first['toolCalls'][0]['arguments']['target'], 'builder')
        after = scripted_reply({'messages': [system, prompt, {'role': 'assistant', 'content': ''}, {'role': 'tool', 'content': '{}'}],
                                'tools': [{'function': {'name': 'message_agent'}}]})
        self.assertEqual(after, {'content': 'Waiting for builder.'})

    def test_avatar_relays_answer_only_from_non_assistant_messages(self):
        system = {'role': 'system', 'content': 'You are portraying Kasane Teto.'}
        ours = {'role': 'assistant', 'content': 'ANSWER-maple-river-seven-lantern'}
        self.assertEqual(scripted_reply({'messages': [system, ours]}), {'content': 'Ready.'})
        notify = {'role': 'user', 'content': 'Result: ANSWER-maple-river-seven-lantern'}
        self.assertEqual(scripted_reply({'messages': [system, notify]}), {'content': 'Final: ANSWER-maple-river-seven-lantern'})

    def test_specialist_copies_token_and_orchestrator_forwards_once(self):
        specialist = {'role': 'system', 'content': 'Read project instructions and existing code first.'}
        request = {'role': 'user', 'content': 'Reply with exactly ANSWER-maple-river-seven-lantern'}
        self.assertEqual(scripted_reply({'messages': [specialist, request]}), {'content': 'ANSWER-maple-river-seven-lantern'})
        orchestrator = {'role': 'system', 'content': 'Own large and multi-step work.'}
        route = {'role': 'user', 'content': 'ROUTE-TO-AVATAR-maple-river-seven-lantern'}
        tools = [{'function': {'name': 'message_agent'}}]
        self.assertEqual(scripted_reply({'messages': [orchestrator, route], 'tools': tools})['toolCalls'][0]['arguments']['target'],
                         handoffs.AVATAR)


@unittest.skipUnless(os.environ.get('AVATAR_HANDOFF_HERMES_SOURCE'),
                     'opt-in: set AVATAR_HANDOFF_HERMES_SOURCE to the managed Hermes 1.0.0 tree (scripted model; plumbing only)')
class RealHermesPlumbingTests(unittest.TestCase):
    def test_drives_real_hermes_bot_chat_handoffs_against_scripted_loopback_model(self):
        source = Path(os.environ['AVATAR_HANDOFF_HERMES_SOURCE'])
        with ScriptedLoopbackModel() as model, tempfile.TemporaryDirectory(prefix='avatar-handoff-test-') as scratch:
            output = Path(scratch) / 'receipt.json'
            code = handoffs.main(['--hermes-source', str(source), '--endpoint', model.endpoint,
                                  '--model-id', 'scripted', '--gguf-sha256', 'a' * 64, '--engine-build', 'scripted',
                                  '--chat-template', 'scripted', '--device', 'loopback', '--context-tokens', '65536',
                                  '--timeout', '180', '--output', str(output)])
            receipt = json.loads(output.read_text(encoding='utf-8'))
        failed = [case for case in receipt['cases'] if not case['ok']]
        self.assertEqual(failed, [], failed)
        self.assertEqual(code, 0, receipt.get('problems'))


if __name__ == '__main__':
    unittest.main()
