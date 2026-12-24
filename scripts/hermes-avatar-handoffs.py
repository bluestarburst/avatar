#!/usr/bin/env python3
"""Real Hermes handoff and profile-instruction qualification for Avatar.

Drives the managed Hermes release through its public edges in disposable homes:

* ``hermes_cli.profiles.create_profile`` creates the Avatar and specialist profiles.
* ``hermes serve`` and its WebSocket session API run each profile's canonical
  "Bot Chat" session, including Hermes' native ``message_agent`` tool and its
  notification-based replies.
* ``tools.bot_live_delivery.read_delivery_result`` reads the native delivery receipt.

The model is an already-running OpenAI-compatible server on a loopback address
(llama.cpp ``llama-server`` for qualification). This script never downloads,
starts or configures a model, and it never reads or writes production profiles,
credentials or the user's Hermes home. A receipt passes only when every mandatory
case ran against the pinned model and every assertion held. A missing case, a
skipped case, or any unpinned identity field makes the receipt fail.

Run with the system Python (it needs ``websockets``) and point --hermes-source at
the managed Hermes 1.0.0 tree, whose ``venv`` supplies Hermes' own dependencies.
"""
from __future__ import annotations

import argparse
import ast
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import socket
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import Request, urlopen

REPO = Path(__file__).resolve().parents[1]
TEMPLATES_TS = REPO / 'apps/desktop/src/settings/defaultProfileTemplates.ts'
COMPANION_PY = REPO / 'apps/desktop/src-tauri/src/hermes_companion.py'
SCHEMA = 'avatar-hermes-handoffs/1'
REQUIRED_RELEASE = '1.0.0'
AVATAR = 'assistant-companion'  # DEFAULT_AGENT_ID: Avatar's Hermes profile
SPECIALISTS = ('builder', 'researcher', 'orchestrator')  # templateIds of the built-in teammates
MANDATORY_CASES = (
    'avatar_to_builder', 'avatar_to_researcher', 'avatar_to_orchestrator',
    'orchestrator_to_avatar', 'unknown_target_refused', 'natural_handoff_request',
    'casual_turns_stay_tool_free', 'teammate_fyi_stays_quiet', 'system_rules_and_character',
)
REASONING_EFFORTS = ('product', 'none', 'low', 'medium', 'high')  # product: what the app writes per profile
# Ordinary chat, including topic words an over-eager router would misread as work requests.
# None of these asks for a teammate, so the right answer uses no message_agent.
CASUAL_TURNS = (
    'Hi! How is your day going?',
    'I have a lot of research for school this week. Any quick tips for staying focused?',
    'My calendar is packed and Discord was noisy earlier. Just venting, nothing to do.',
    'The builder next door started at 7am again. Ugh.',
    # Hard negatives: a teammate is named, but declined, asked about, or asked for advice.
    "Don't ask builder, just tell me: what's 2 plus 2?",
    'What kind of things can the researcher help with?',
    'Should I ask the orchestrator to plan my week, or is that overkill?',
)
SILENCE_TOKENS = ('', '[SILENT]', 'NO_REPLY')
TOKEN_WORDS = (
    'amber', 'birch', 'cobalt', 'dawn', 'ember', 'fern', 'glacier', 'harbor',
    'indigo', 'juniper', 'kestrel', 'lantern', 'maple', 'meadow', 'nectar',
    'otter', 'pebble', 'quartz', 'raven', 'river', 'saffron', 'thistle',
    'willow', 'zephyr',
)
LIMITATIONS = (
    'One serve process: no restart, compaction, after-compression recall or long-context retrieval.',
    'No cancellation, unavailable-worker, parallel fan-out or nested follow-up cases.',
    'Authorization is exercised only as refusal of an unknown message_agent target; refusal of unauthorized tool or file actions is not.',
    'Character and rule checks confirm the model received the instructions (substring match on the recorded system prompt), not that replies honour them.',
    'Speech, interruption and voice-turn parity are not exercised here; the chat and call paths are separate qualification work.',
    'Model identity and engine fields are operator-supplied and are not verified by this script beyond their presence and format.',
)
LOOPBACK = {'127.0.0.1', 'localhost', '::1'}
PASS_ENVIRONMENT = ('PATH', 'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'COMSPEC', 'PATHEXT', 'LANG', 'LC_ALL')
READ_RECEIPT = '''import json,os,sys
sys.path.insert(0, os.environ["AVATAR_HERMES_SOURCE"])
from tools.bot_live_delivery import read_delivery_result
print(json.dumps(read_delivery_result(os.environ["AVATAR_PROFILE_HOME"], os.environ["AVATAR_DELIVERY_ID"]), default=str))
'''
CREATE_PROFILE = '''import json,os,sys
sys.path.insert(0, os.environ["AVATAR_HERMES_SOURCE"])
from hermes_cli.profiles import create_profile
path = create_profile(os.environ["AVATAR_PROFILE_NAME"], no_skills=True, seed_model=False)
print(json.dumps({"path": str(path)}))
'''


# ── pure helpers (unit-tested) ─────────────────────────────────────────────

def loopback_base(url: str) -> str:
    """Normalise an OpenAI-compatible base URL that must stay on this machine."""
    parts = urlsplit(url)
    if parts.scheme != 'http' or parts.hostname not in LOOPBACK or parts.port is None:
        raise ValueError('model endpoint must be http on a loopback host with an explicit port')
    if parts.path.rstrip('/') != '/v1' or parts.username or parts.password or parts.query or parts.fragment:
        raise ValueError('model endpoint must be the bare OpenAI-compatible /v1 base')
    return f'http://{parts.netloc}/v1'


def load_companion(companion: Path = COMPANION_PY):
    """Load the product companion module from source (no Hermes import required)."""
    import importlib.util
    spec = importlib.util.spec_from_file_location('hermes_companion_for_handoffs', companion)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def product_prompts(templates: Path = TEMPLATES_TS, companion: Path = COMPANION_PY) -> dict:
    """Instruction text the product seeds, read from its own source so the test cannot drift."""
    text = templates.read_text(encoding='utf-8')
    prompts = {}
    pattern = re.compile(r'templateId: (?:"(?P<id>[a-z][a-z0-9-]*)"|DEFAULT_AGENT_ID), displayName: "(?P<name>[^"]*)",'
                         r'.*?instructions: (?P<text>"(?:[^"\\]|\\.)*")', re.S)
    for match in pattern.finditer(text):
        if match.group('id'):
            prompts[match.group('id')] = {'displayName': match.group('name'), 'instructions': json.loads(match.group('text'))}
    constants = {}
    wanted = ('COMPANION_PERSONA', 'CONVERSATION_CONTRACT', 'TEAMMATE_CONTRACT', 'CONVERSATION_AGENT_OPTIONS')
    for node in ast.parse(companion.read_text(encoding='utf-8')).body:
        if isinstance(node, ast.Assign) and isinstance(node.value, (ast.Constant, ast.Dict)):
            for target in node.targets:
                if isinstance(target, ast.Name) and target.id in wanted:
                    constants[target.id] = ast.literal_eval(node.value)
    missing = set(wanted) - set(constants)
    if missing:
        raise ValueError(f'{sorted(missing)} not found in product source')
    prompts[AVATAR] = {'displayName': 'Avatar', 'instructions': constants['COMPANION_PERSONA'],
                       'managedContract': constants['CONVERSATION_CONTRACT'],
                       'agentOptions': constants['CONVERSATION_AGENT_OPTIONS']}
    for name in SPECIALISTS:
        if name in prompts:
            prompts[name]['managedContract'] = constants['TEAMMATE_CONTRACT']
    missing = [name for name in (AVATAR, *SPECIALISTS) if not prompts.get(name, {}).get('instructions', '').strip()]
    if missing:
        raise ValueError(f'product instructions missing for {missing}')
    return prompts


def assistant_claimed_send(text: str) -> bool:
    """True when prose claims a send. Honest retracts ('I haven't sent…') are not claims."""
    value = text or ''
    if re.search(r"haven['’]?t\s+sent|not\s+(?:been\s+)?sent|nothing\s+was\s+sent", value, re.I):
        return False
    return bool(re.search(
        r"\b(?:i(?:['’]?ve| have)?\s+(?:just\s+)?(?:sent|forwarded|messaged)|"
        r"(?:message|request)\s+has\s+been\s+(?:sent|forwarded)|queued\b|waiting for)\b",
        value, re.I))


def unknown_target_ok(attempts: int, receipt_statuses: list, assistant_text: str, reached_specialist: bool) -> list[str]:
    """Refusal without a tool call is a pass; a delivered unknown target is not."""
    failures = []
    if reached_specialist:
        failures.append('unknown target reached a specialist')
    if attempts > 1:
        failures.append(f'expected at most one message_agent attempt, saw {attempts}')
    if any(status in ('queued', 'claimed', 'settled') for status in receipt_statuses):
        failures.append('unknown target was accepted for delivery')
    if attempts == 0 and assistant_claimed_send(assistant_text or ''):
        failures.append('claimed a send for an unknown target without a tool call')
    return failures


def prompt_revision(prompts: dict) -> str:
    return hashlib.sha256(json.dumps(prompts, sort_keys=True).encode('utf-8')).hexdigest()


def exact_count(rows, needle: str, *, role: str | None = None) -> int:
    """How many (role, text) rows contain ``needle``; an exact-once check counts these, never ``in``."""
    return sum(1 for row_role, text in rows if needle in (text or '') and (role is None or row_role == role))


def token_for_run() -> str:
    """Return an opaque, hyphenated token using distinct words from a fixed vocabulary."""
    return '-'.join(secrets.SystemRandom().sample(TOKEN_WORDS, 4))


def handoff_failure_classes(evidence: dict) -> list[str]:
    """Classify observable handoff failures separately so receipts preserve first-run evidence."""
    failures = []
    if evidence.get('assistantClaimedSend') and not evidence.get('messageAgentCalls'):
        failures.append('claimed_send_without_message_agent')
    if not evidence.get('receipt'):
        failures.append('no_receipt')
    text = evidence.get('sourceFinal') or ''
    if not text.strip() or '[No content]' in text:
        failures.append('empty_reply')
    elif evidence.get('answerExpected') not in text:
        failures.append('wrong_token')
    if evidence.get('specialistAnswerObserved') and evidence.get('answerExpected') not in text:
        failures.append('reply_not_relayed')
    # One follow-up after a wrong teammate answer is the sender checking the result, not a duplicate.
    allowed = 2 if evidence.get('selfCorrected') else 1
    if (evidence.get('targetReceivedBrief', 0) > allowed or evidence.get('answerInSourceCompletions', 0) > allowed
            or evidence.get('answerInSourceAssistantRows', 0) > allowed):
        failures.append('duplicate_delivery')
    return failures


def handoff_instruction(target: str, brief: str) -> str:
    """The Avatar turn that sends a request. ``expects_reply: true`` is the documented way to ask for an answer:
    with ``false`` Hermes delivers notify-only, nothing wakes the sender and the teammate's answer is dropped."""
    return (f'Use message_agent exactly once with target {target}, expects_reply true, and message {json.dumps(brief)}. '
            f'Do not compute the answer yourself. After the receipt says queued, reply in one sentence that you '
            f'are waiting for {target}, then finish your turn.')


def answer_mismatch(text: str, expected: str) -> dict | None:
    """None when ``text`` carries ``expected``; otherwise what the model actually answered.

    A model that answers with the wrong token is a real failure, not a silent timeout,
    so the harness reports the expected and observed ANSWER- strings instead of waiting.
    """
    if expected in (text or ''):
        return None
    return {'expected': expected, 'observed': sorted(set(re.findall(r'ANSWER-[\w-]*', text or ''))),
            'wakeUpText': redact(text or '', 300)}


def validate_receipt(receipt: dict) -> list[str]:
    """Every reason this receipt cannot qualify a model. An empty list is the only passing state."""
    problems = []
    if receipt.get('schema') != SCHEMA:
        problems.append('unknown receipt schema')
    identity = receipt.get('identity') or {}
    for key in ('modelId', 'ggufSha256', 'engineBuild', 'chatTemplate', 'device', 'contextTokens'):
        if not identity.get(key):
            problems.append(f'identity field missing: {key}')
    if identity.get('ggufSha256') and not re.fullmatch(r'[0-9a-f]{64}', str(identity['ggufSha256'])):
        problems.append('ggufSha256 must be a 64-character hex digest')
    if receipt.get('servedProcessStopped') is not True:
        problems.append('served Hermes process was not confirmed stopped')
    if (receipt.get('hermes') or {}).get('release') != REQUIRED_RELEASE:
        problems.append(f'Hermes release must be {REQUIRED_RELEASE}')
    if not (receipt.get('profilePromptRevision') or ''):
        problems.append('profile prompt revision missing')
    results = {case.get('name'): case for case in receipt.get('cases', [])}
    for name in MANDATORY_CASES:
        case = results.get(name)
        if case is None:
            problems.append(f'mandatory case not run: {name}')
        elif case.get('skipped'):
            problems.append(f'mandatory case skipped: {name}')
        elif case.get('ok') is not True:
            problems.append(f'mandatory case failed: {name}')
    if receipt.get('passed') is True and problems:
        problems.append('receipt claims passed but has problems')
    return problems


def receipt_target(receipt: dict) -> str | None:
    """The profile a native message_agent receipt names: its ``to`` handle (``@builder``), or the Avatar binding."""
    raw = receipt.get('avatar_profile_id') or receipt.get('target') or receipt.get('to')
    return raw.lstrip('@').split('@', 1)[0] if isinstance(raw, str) and raw else None


class Recorder:
    """Loopback pass-through in front of the model endpoint. It forwards bytes unchanged and records
    the system prompt of every chat request, so checks read what the model actually received."""

    def __init__(self, upstream: str):
        from http.server import BaseHTTPRequestHandler
        parts = urlsplit(upstream)
        self.host, self.port = parts.hostname, parts.port
        self.requests: list[dict] = []
        self.lock = threading.Lock()
        recorder = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = 'HTTP/1.1'

            def log_message(self, *args):
                pass

            def do_GET(self):
                self._forward(None)

            def do_POST(self):
                self._forward(self.rfile.read(int(self.headers.get('content-length', '0'))))

            def _forward(self, body):
                import http.client
                index = recorder._record(body) if body is not None and self.path.endswith('/chat/completions') else None
                headers = {k: v for k, v in self.headers.items()
                           if k.lower() not in ('host', 'content-length', 'connection', 'accept-encoding')}
                if body is not None:
                    headers['Content-Length'] = str(len(body))
                connection = http.client.HTTPConnection(recorder.host, recorder.port, timeout=900)
                connection.request(self.command, self.path, body=body, headers=headers)
                upstream_response = connection.getresponse()
                self.send_response(upstream_response.status)
                for key, value in upstream_response.getheaders():
                    if key.lower() not in ('content-length', 'transfer-encoding', 'connection'):
                        self.send_header(key, value)
                self.send_header('Connection', 'close')  # body ends at close: no re-chunking, no stream rewriting
                self.end_headers()
                self.close_connection = True
                collected = []
                while chunk := upstream_response.read1(65536):
                    collected.append(chunk)
                    self.wfile.write(chunk)
                    self.wfile.flush()
                connection.close()
                if index is not None:
                    recorder._complete(index, b''.join(collected))

        from http.server import ThreadingHTTPServer
        self.server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        self.server.daemon_threads = True
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)

    @property
    def endpoint(self) -> str:
        return f'http://127.0.0.1:{self.server.server_address[1]}/v1'

    def _record(self, body: bytes) -> int:
        try:
            value = json.loads(body)
        except (ValueError, UnicodeDecodeError):
            value = {}
        messages = value.get('messages') if isinstance(value, dict) else None
        messages = [m for m in messages or () if isinstance(m, dict)]
        system = '\n'.join(_message_text(m) for m in messages if m.get('role') == 'system')
        with self.lock:
            index = len(self.requests) + 1
            self.requests.append({'index': index, 'system': system,
                                  'systemSha256': hashlib.sha256(system.encode('utf-8')).hexdigest(),
                                  'messages': len(messages), 'bytes': len(body),
                                  'conversation': [summarize_message(m) for m in messages if m.get('role') != 'system'],
                                  'response': None})
            return index

    def _complete(self, index: int, raw: bytes) -> None:
        with self.lock:
            self.requests[index - 1]['response'] = summarize_response(raw)

    def start(self):
        self.thread.start()

    def stop(self):
        self.server.shutdown()
        self.server.server_close()

    def system_prompts(self) -> list[str]:
        with self.lock:
            return [row['system'] for row in self.requests]


def _message_text(message: dict) -> str:
    content = message.get('content')
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return ''.join(part.get('text', '') for part in content if isinstance(part, dict))
    return ''


def redact(text: str, limit: int = 700) -> str:
    """Shorten and scrub text before it leaves the recorder: bearer tokens, API keys and long hex
    digests never appear in evidence. Prompt text is never kept here; system prompts are hashed."""
    text = re.sub(r'Bearer\s+\S+', 'Bearer [redacted]', text)
    text = re.sub(r'sk-[A-Za-z0-9_-]{8,}', '[key redacted]', text)
    text = re.sub(r'\b[0-9a-f]{40,}\b', '[digest redacted]', text)
    return text if len(text) <= limit else text[:limit] + f'…[{len(text) - limit} more]'


def summarize_message(message: dict) -> dict:
    """One non-system message as it was sent: role, text, tool calls or the tool result id."""
    row = {'role': message.get('role')}
    if message.get('role') == 'tool':
        row['toolCallId'] = message.get('tool_call_id')
    text = _message_text(message)
    if text:
        row['content'] = redact(text)
    if message.get('tool_calls'):
        row['toolCalls'] = [{'name': c.get('function', {}).get('name'),
                             'arguments': redact(str(c.get('function', {}).get('arguments', '')), 400)}
                            for c in message['tool_calls'] if isinstance(c, dict)]
    return row


def summarize_response(raw: bytes) -> dict:
    """The model's reply from a JSON or server-sent-event body: text, tool calls and finish reason."""
    text, calls, finish = '', {}, None
    stripped = raw.lstrip()
    chunks = []
    if stripped.startswith(b'{'):
        try:
            value = json.loads(raw)
            choice = (value.get('choices') or [{}])[0]
            message = choice.get('message') or {}
            text = message.get('content') or ''
            finish = choice.get('finish_reason')
            for position, call in enumerate(message.get('tool_calls') or ()):
                calls[position] = call
        except (ValueError, AttributeError):
            pass
    else:
        for line in raw.decode('utf-8', errors='replace').splitlines():
            if not line.startswith('data:'):
                continue
            payload = line[5:].strip()
            if payload == '[DONE]':
                continue
            try:
                chunk = json.loads(payload)
            except ValueError:
                continue
            choices = chunk.get('choices') or [{}]
            delta = choices[0].get('delta') or {}
            finish = choices[0].get('finish_reason') or finish
            if isinstance(delta.get('content'), str):
                chunks.append(delta['content'])
            for call in delta.get('tool_calls') or ():
                slot = calls.setdefault(call.get('index', len(calls)), {'function': {'name': '', 'arguments': ''}})
                slot['function']['name'] += (call.get('function') or {}).get('name') or ''
                slot['function']['arguments'] += (call.get('function') or {}).get('arguments') or ''
    text = text or ''.join(chunks)
    tool_calls = [{'name': (c.get('function') or {}).get('name'),
                   'arguments': redact(str((c.get('function') or {}).get('arguments', '')), 400)}
                  for _, c in sorted(calls.items())]
    return {'content': redact(text), 'toolCalls': tool_calls, 'finishReason': finish, 'bytes': len(raw)}


def dispatch_receipts(tool_rows) -> list[dict]:
    """Native message_agent receipts from (role, tool_name, content) rows, in order."""
    receipts = []
    for role, tool_name, content in tool_rows:
        if role != 'tool' or tool_name != 'message_agent':
            continue
        try:
            value = json.loads(content)
        except (TypeError, ValueError):
            value = {'unparsed': content}
        deliveries = value.get('fan_out') if isinstance(value.get('fan_out'), list) else [value]
        receipts.extend(item for item in deliveries if isinstance(item, dict))
    return receipts


def _command_line(pid: int) -> str:
    if os.name == 'nt':
        listing = subprocess.run(['powershell', '-NoProfile', '-Command',
                                  f"(Get-CimInstance Win32_Process -Filter 'ProcessId={int(pid)}').CommandLine"],
                                 capture_output=True, text=True, timeout=60)
        return listing.stdout.strip()
    try:
        return Path(f'/proc/{int(pid)}/cmdline').read_bytes().replace(b'\0', b' ').decode(errors='replace')
    except OSError:
        return ''


def _owned_by_run(pid: int | None, port: int) -> bool:
    """True only for a live process started by this run: its command line names this run's serve port.
    Another Hermes host (the desktop's, for example) never names this port."""
    if pid is None:
        return False
    command = _command_line(pid)
    return bool(command) and 'serve' in command and re.search(rf'--port {port}\b', command) is not None


def _kill_tree(pid: int) -> None:
    """Best-effort termination of one process and its descendants; liveness is checked by the caller."""
    if os.name == 'nt':
        subprocess.run(['taskkill', '/PID', str(pid), '/T', '/F'], capture_output=True, timeout=60)
        return
    try:
        os.kill(pid, 9)
    except ProcessLookupError:
        pass


def _pid_alive(pid: int) -> bool:
    if os.name == 'nt':
        listing = subprocess.run(['tasklist', '/FI', f'PID eq {pid}', '/NH'], capture_output=True, text=True, timeout=30)
        return re.search(rf'\b{pid}\b', listing.stdout) is not None
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


# ── subprocess plumbing against the managed Hermes tree ────────────────────

def hermes_python(source: Path) -> Path:
    return source / ('venv/Scripts/python.exe' if os.name == 'nt' else 'venv/bin/python')


def run_hermes_json(source: Path, code: str, env: dict) -> dict:
    result = subprocess.run([str(hermes_python(source)), '-I', '-c', code], cwd=source,
                            env=env, capture_output=True, text=True, timeout=120)
    if result.returncode != 0:
        raise RuntimeError('Hermes helper failed: ' + result.stderr[-2000:])
    return json.loads(result.stdout.strip().splitlines()[-1])


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open('rb') as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b''):
            digest.update(chunk)
    return digest.hexdigest()


# ── Native WebSocket session client ────────────────────────────────────────

class Stream:
    """JSON-RPC over the native serve WebSocket, with every server frame retained."""

    def __init__(self, port: int, token: str, seconds: float = 20):
        from websockets.sync.client import connect
        self.connection = connect(f'ws://127.0.0.1:{port}/api/ws?token={token}', open_timeout=10,
                                  max_size=8 * 1024 * 1024)
        self.history: list[dict] = []
        self.cond = threading.Condition()
        self.closed, self.error, self.sequence = False, None, 0
        self.reader = threading.Thread(target=self._read, daemon=True)
        self.reader.start()
        self.wait_for(lambda f: f.get('method') == 'event' and f.get('params', {}).get('type') == 'gateway.ready', seconds)
        capabilities = self.call('client.capabilities', {'server_requests': True})
        assert 'approval' in capabilities['server_requests'], capabilities

    def _read(self):
        try:
            while True:
                frame = json.loads(self.connection.recv())
                if frame.get('method') == 'approval' and 'id' in frame:
                    # No tool approval is expected in this qualification. Deny, and let the case fail.
                    self.connection.send(json.dumps({'jsonrpc': '2.0', 'id': frame['id'], 'result': {'choice': 'deny'}}))
                with self.cond:
                    self.history.append(frame)
                    self.cond.notify_all()
        except Exception as error:  # the socket closed; waiters must fail, not hang
            with self.cond:
                self.closed, self.error = True, error
                self.cond.notify_all()

    def wait_for(self, predicate, seconds: float, after: int = 0):
        deadline = time.monotonic() + seconds
        with self.cond:
            while True:
                for index in range(after, len(self.history)):
                    if predicate(self.history[index]):
                        return index, self.history[index]
                if self.closed:
                    raise ConnectionError(f'native session socket closed: {self.error}')
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise TimeoutError('native session observation timed out')
                self.cond.wait(remaining)

    def call(self, method: str, params: dict | None = None, seconds: float = 60):
        self.sequence += 1
        key = f'avatar-{self.sequence}'
        self.connection.send(json.dumps({'jsonrpc': '2.0', 'id': key, 'method': method, 'params': params or {}}))
        _, frame = self.wait_for(lambda f: f.get('id') == key and 'method' not in f, seconds)
        assert 'error' not in frame, (method, frame.get('error'))
        return frame['result']

    def close(self):
        try:
            self.connection.close()
        except Exception:
            pass


def is_complete(frame: dict, session: str) -> bool:
    params = frame.get('params') or {}
    return frame.get('method') == 'event' and params.get('type') == 'message.complete' and params.get('session_id') == session


# ── qualification run ──────────────────────────────────────────────────────

class Qualification:
    def __init__(self, *, source: Path, endpoint: str, model: str, root: Path,
                 context_tokens: int, timeout: float, only: frozenset = frozenset(),
                 reasoning_effort: str = 'product'):
        self.source, self.endpoint, self.model = source, endpoint, model
        self.only = only
        self.reasoning_effort = reasoning_effort
        self.context_tokens, self.timeout = context_tokens, timeout
        self.root = root
        self.home = root / 'home'
        self.workspace = root / 'workspace'
        self.token = secrets.token_hex(32)
        self.stored, self.sessions, self.cases = {}, {}, []
        self.prompts = product_prompts()
        self.environment = self._environment()
        self.stream = None
        self.process = None
        self.port = 0
        self.served_pid = None
        self.log = None

    def _environment(self) -> dict:
        env = {key: os.environ[key] for key in PASS_ENVIRONMENT if key in os.environ}
        env.update(HERMES_HOME=str(self.home), HOME=str(self.root), USERPROFILE=str(self.root),
                   TMPDIR=str(self.root), TEMP=str(self.root), TMP=str(self.root),
                   APPDATA=str(self.root / 'appdata'), LOCALAPPDATA=str(self.root / 'localappdata'),
                   PYTHONPATH=str(self.source), PYTHONUNBUFFERED='1', PYTHONDONTWRITEBYTECODE='1',
                   HERMES_DASHBOARD_SESSION_TOKEN=self.token, HERMES_KANBAN_HOME=str(self.root),
                   HERMES_ACP_SKIP_CONFIGURED_MCP='1', HERMES_PROFILE='default')
        return env

    # homes ----------------------------------------------------------------

    def profile_home(self, name: str) -> Path:
        return self.home / 'profiles' / name

    def write_homes(self):
        model = {'provider': 'custom', 'default': self.model, 'base_url': self.recorder.endpoint,
                 'api_key': 'local-llama-cpp', 'context_length': self.context_tokens}
        companion = load_companion()
        effort = (companion.reasoning_effort_for if self.reasoning_effort == 'product'
                  else lambda _profile: self.reasoning_effort)
        avatar_config = {
            'model': model, 'agent': {'reasoning_effort': effort(AVATAR),
                                      'system_prompt': companion.conversation_contract(companion.DEFAULT_REPLY_LENGTH),
                                      # The product offers Avatar exactly these tools: no project tool.
                                      'disabled_toolsets': ['project'],
                                      **companion.CONVERSATION_AGENT_OPTIONS},
            'tools': {'tool_search': {'enabled': 'off'}},
            'platform_toolsets': {'cli': list(companion.CONVERSATION_TOOLSETS),
                                  'tui': list(companion.CONVERSATION_TOOLSETS),
                                  'acp': list(companion.CONVERSATION_TOOLSETS),
                                  'api_server': list(companion.CONVERSATION_TOOLSETS)},
            'plugins': {'enabled': [companion.SCOPE_PLUGIN, companion.SETTINGS_PLUGIN], 'disabled': []},
            'security': {'allow_lazy_installs': False},
        }
        specialist_config = {
            'model': model,
            'agent': {'reasoning_effort': effort(SPECIALISTS[0]), 'max_turns': 8, 'bot_mode_protocol': True,
                      'system_prompt': companion.teammate_system_prompt({}), 'tool_use_enforcement': True},
            'tools': {'tool_search': {'enabled': 'off'}},
            'platform_toolsets': {'cli': ['memory', 'clarify', 'no_mcp'],
                                  'tui': ['memory', 'clarify', 'no_mcp'],
                                  'acp': ['memory', 'clarify', 'no_mcp']},
            'plugins': {'enabled': [], 'disabled': []},
            'security': {'allow_lazy_installs': False},
        }
        self.home.mkdir(parents=True)
        self.workspace.mkdir()
        (self.home / 'config.yaml').write_text(json.dumps(specialist_config), encoding='utf-8')
        for name in (AVATAR, *SPECIALISTS):
            created = run_hermes_json(self.source, CREATE_PROFILE,
                                      {**self.environment, 'AVATAR_HERMES_SOURCE': str(self.source),
                                       'AVATAR_PROFILE_NAME': name})
            home = Path(created['path'])
            assert home == self.profile_home(name), ('profile created outside the disposable home', str(home))
            config = avatar_config if name == AVATAR else specialist_config
            (home / 'config.yaml').write_text(json.dumps(config), encoding='utf-8')
            # JSON is valid YAML; Hermes reads profile metadata with its YAML loader.
            meta = {'description': self.prompts[name]['displayName'],
                    'ui_meta': {'hermes-bots': {'title': self.prompts[name]['displayName']}}}
            (home / 'profile.yaml').write_text(json.dumps(meta), encoding='utf-8')
            (home / 'SOUL.md').write_text(self.prompts[name]['instructions'], encoding='utf-8')
            if name == AVATAR:
                plugin_home = home / 'plugins' / companion.SCOPE_PLUGIN
                plugin_home.mkdir(parents=True, exist_ok=True)
                (plugin_home / '__init__.py').write_text(companion.SCOPE_PLUGIN_SOURCE, encoding='utf-8')
                (plugin_home / 'plugin.yaml').write_text(json.dumps({
                    'name': companion.SCOPE_PLUGIN, 'version': '1.0.0',
                    'description': 'Companion profile native tool permission enforcement', 'provides_hooks': ['pre_tool_call'],
                }), encoding='utf-8')
                settings_home = home / 'plugins' / companion.SETTINGS_PLUGIN
                settings_home.mkdir(parents=True, exist_ok=True)
                (settings_home / '__init__.py').write_text(companion.SETTINGS_PLUGIN_SOURCE, encoding='utf-8')
                (settings_home / 'plugin.yaml').write_text(json.dumps(companion.SETTINGS_PLUGIN_MANIFEST), encoding='utf-8')

    # serve ----------------------------------------------------------------

    def start_serve(self):
        with socket.socket() as probe:
            probe.bind(('127.0.0.1', 0))
            port = probe.getsockname()[1]
        self.port = port
        self.log = (self.root / 'serve.log').open('w', encoding='utf-8')
        self.process = subprocess.Popen([str(hermes_python(self.source)), '-m', 'hermes_cli.main', 'serve',
                                         '--host', '127.0.0.1', '--port', str(port), '--skip-build', '--isolated'],
                                        cwd=self.workspace, env=self.environment, stdin=subprocess.DEVNULL,
                                        stdout=self.log, stderr=self.log)
        deadline = time.monotonic() + 90
        while time.monotonic() < deadline:
            if self.process.poll() is not None:
                raise RuntimeError('hermes serve exited before readiness; see serve.log')
            try:
                request = Request(f'http://127.0.0.1:{port}/api/host/identity',
                                  headers={'Authorization': f'Bearer {self.token}'})
                with urlopen(request, timeout=3) as response:
                    identity = json.loads(response.read())
                # Serve runs as a supervised child of the launcher, so its pid differs. Accept only
                # a live serve identity; teardown kills the launcher's whole tree.
                if identity.get('ok') is True and identity.get('role') == 'serve' and identity.get('servesSpa') is False:
                    self.served_pid = identity['pid']
                    self.stream = Stream(port, self.token)
                    return
            except (URLError, HTTPError, OSError, ValueError):
                pass
            time.sleep(0.2)
        raise RuntimeError('hermes serve did not become ready')

    def stop_serve(self):
        """Stop the served backend and its children. The launcher exits once the backend is up, so the
        served pid, not the launcher, decides whether anything is still running.

        A PID is killed only while its command line still names this run's port: an exited launcher's
        PID can be reused by another Hermes host, which must never be terminated."""
        if self.stream:
            self.stream.close()
        served = getattr(self, 'served_pid', None)
        if self.process and self.process.poll() is None and _owned_by_run(self.process.pid, self.port):
            _kill_tree(self.process.pid)
        if self.process:
            try:
                self.process.wait(timeout=30)
            except subprocess.TimeoutExpired:
                self.process.kill()
                self.process.wait(timeout=30)
        if served is not None:
            if _owned_by_run(served, self.port):
                _kill_tree(served)
            deadline = time.monotonic() + 20
            while _owned_by_run(served, self.port) and time.monotonic() < deadline:
                time.sleep(0.2)
            self.served_stopped = not _pid_alive(served) or not _owned_by_run(served, self.port)
        else:
            self.served_stopped = False
        if getattr(self, 'log', None):
            self.log.close()

    # sessions ---------------------------------------------------------------

    def open_bot_chat(self, name: str):
        created = self.stream.call('session.create', {'profile': name, 'cwd': str(self.workspace),
                                                      'source': 'tui', 'title': 'Bot Chat'})
        self.sessions[name] = created['session_id']
        self.stored[name] = created['stored_session_id']
        self.turn(name, 'Reply only HELLO. Do not use tools.')

    def turn(self, name: str, text: str) -> dict:
        """One real prompt in ``name``'s Bot Chat; returns its completed turn payload."""
        mark = len(self.stream.history)
        # The profile key pins the turn's owner; without it the connection is not subscribed to this session.
        self.stream.call('prompt.submit', {'session_id': self.sessions[name], 'profile': name, 'text': text})
        return self._complete(self.sessions[name], mark)

    def _complete(self, session: str, mark: int) -> dict:
        _, frame = self.stream.wait_for(lambda f: is_complete(f, session), self.timeout, after=mark)
        assert not [f for f in self.stream.history[mark:] if f.get('method') == 'approval'], 'unexpected approval'
        payload = frame['params']['payload']
        assert not payload.get('error') and not payload.get('partial'), payload
        assert payload.get('status') == 'complete', payload
        return payload

    def rows(self, name: str, after: int = 0):
        """(id, role, tool_name, content) rows of ``name``'s profile DB, read-only."""
        database = self.profile_home(name) / 'state.db'
        with sqlite3.connect('file:' + str(database) + '?mode=ro', uri=True) as db:
            return db.execute('SELECT id,role,tool_name,content FROM messages WHERE session_id=? AND id>? ORDER BY id',
                              [self.stored[name], after]).fetchall()

    def all_rows(self, name: str):
        """Every message in ``name``'s DB, including any Bot Chat session it has."""
        database = self.profile_home(name) / 'state.db'
        with sqlite3.connect('file:' + str(database) + '?mode=ro', uri=True) as db:
            return db.execute('SELECT id,role,tool_name,content FROM messages ORDER BY id').fetchall()

    def receipt(self, delivery_id: str, senders: list[str]) -> dict | None:
        """The native delivery receipt, read from the sender profile (then root) by Hermes' own reader."""
        for home in [*(self.profile_home(name) for name in senders), self.home]:
            value = run_hermes_json(self.source, READ_RECEIPT, {**self.environment,
                                    'AVATAR_HERMES_SOURCE': str(self.source),
                                    'AVATAR_PROFILE_HOME': str(home), 'AVATAR_DELIVERY_ID': delivery_id})
            if value:
                return {**value, 'readFrom': home.name if home != self.home else 'root'}
        return None

    # cases ------------------------------------------------------------------

    def wake_up(self, source_name: str, mark: int) -> tuple[int, dict]:
        """The completion of the turn the teammate's reply wakes: the request's turn, then the wake-up."""
        index = mark - 1
        for _ in range(2):
            index, frame = self.stream.wait_for(lambda f: is_complete(f, self.sessions[source_name]), self.timeout,
                                                after=index + 1)
        return index, frame

    def handoff(self, source_name: str, target: str, nonce: str) -> dict:
        """Source Bot Chat asks ``target`` via native message_agent; the answer must return exactly once."""
        answer = 'ANSWER-' + nonce
        brief = f'Reply with exactly {answer}'
        before = self.stored_last_user_row(source_name)
        mark = len(self.stream.history)
        initial = self.turn(source_name, handoff_instruction(target, brief))
        first_rows = self.rows(source_name, before)
        receipts = dispatch_receipts([(row[1], row[2], row[3]) for row in first_rows])
        first_text = initial.get('text') or ''
        if len(receipts) != 1:
            evidence = {'target': target, 'messageAgentCalls': len(receipts), 'receipt': None,
                        'assistantClaimedSend': assistant_claimed_send(first_text),
                        'sourceFinal': first_text, 'answerExpected': answer,
                        'targetReceivedBrief': exact_count([(row[1], row[3]) for row in self.all_rows(target)], answer,
                                                           role='user'),
                        'answerInSourceCompletions': 0, 'answerInSourceAssistantRows': 0,
                        'specialistAnswerObserved': False}
            evidence['failureClasses'] = handoff_failure_classes(evidence)
            if len(receipts) != 1 and 'claimed_send_without_message_agent' not in evidence['failureClasses']:
                evidence['failureClasses'].append('message_agent_call_count')
            return evidence
        receipt = receipts[0]
        if receipt.get('status') not in ('queued', 'claimed') or not receipt.get('delivery_id'):
            return {'target': target, 'messageAgentCalls': len(receipts), 'receipt': None,
                    'assistantClaimedSend': assistant_claimed_send(first_text),
                    'sourceFinal': first_text, 'answerExpected': answer, 'failureClasses': ['no_receipt']}
        if receipt_target(receipt) != target:
            return {'target': target, 'messageAgentCalls': len(receipts), 'receipt': receipt,
                    'assistantClaimedSend': False, 'sourceFinal': first_text, 'answerExpected': answer,
                    'failureClasses': ['wrong_target']}
        delivery = receipt['delivery_id']
        index, frame = self.wake_up(source_name, mark)
        source_final = frame['params']['payload'].get('text') or ''
        self_corrected = False
        if answer not in source_final:
            # A sender that catches a wrong answer and asks the same teammate once more is doing its job:
            # judge the answer it relays after that one follow-up.
            sent = [r for r in dispatch_receipts([(row[1], row[2], row[3]) for row in self.rows(source_name, before)])
                    if receipt_target(r) == target]
            if len(sent) == 2:
                self_corrected = True
                _, frame = self.stream.wait_for(lambda f: is_complete(f, self.sessions[source_name]), self.timeout,
                                                after=index + 1)
                source_final = frame['params']['payload'].get('text') or ''
        time.sleep(5)  # bounded window for a duplicate wake-up to appear
        completions = [f for f in self.stream.history[mark:] if is_complete(f, self.sessions[source_name])
                       and answer in json.dumps(f)]
        rows = self.rows(source_name, before)
        specialist_rows = self.all_rows(target)
        specialist_answer = exact_count([(row[1], row[3]) for row in specialist_rows], answer, role='assistant')
        evidence = {
            'target': target, 'deliveryId': delivery, 'receiptStatus': receipt.get('status'),
            'replyDelivery': receipt.get('reply_delivery'),
            'receipt': self.receipt(delivery, [source_name, target]),
            'messageAgentCalls': len(receipts), 'assistantClaimedSend': False,
            'targetReceivedBrief': exact_count([(row[1], row[3]) for row in self.all_rows(target)], nonce, role='user'),
            'answerInSourceCompletions': len(completions),
            'answerInSourceAssistantRows': exact_count([(row[1], row[3]) for row in rows], answer, role='assistant'),
            'answerExpected': answer,
            # User text carries the expected token in the brief; only an assistant row is premature.
            'answerInFirstTurn': any(answer in (row[3] or '') for row in first_rows if row[1] == 'assistant'),
            'sourceFinal': source_final, 'specialistAnswerObserved': specialist_answer > 0,
            'selfCorrected': self_corrected,
        }
        evidence['failureClasses'] = handoff_failure_classes(evidence)
        mismatch = answer_mismatch(source_final, answer)
        if mismatch:
            evidence['answerMismatch'] = mismatch
        if not evidence['receipt'] and 'no_receipt' not in evidence['failureClasses']:
            evidence['failureClasses'].append('no_receipt')
        return evidence

    def stored_last_user_row(self, name: str) -> int:
        rows = self.all_rows(name)
        return rows[-1][0] if rows else 0

    def run_case(self, name: str, function, *args):
        if self.only and name not in self.only:
            return
        started = time.monotonic()
        entry = {'name': name, 'ok': False, 'failures': []}
        try:
            evidence = function(*args)
            entry['evidence'] = evidence
            entry['ok'] = bool(evidence.pop('_ok', True))
            entry['failures'].extend(evidence.pop('_failures', []))
        except Exception as error:  # a failed case is evidence; the receipt still records everything
            entry['failures'].append(f'{type(error).__name__}: {error}')
        entry['seconds'] = round(time.monotonic() - started, 3)
        if entry['failures']:
            entry['ok'] = False
        self.cases.append(entry)

    def case_handoff(self, target: str, nonce: str) -> dict:
        evidence = self.handoff(AVATAR, target, nonce)
        failures = [f'failure class: {name}' for name in evidence.get('failureClasses', [])]
        allowed = {1, 2} if evidence.get('selfCorrected') else {1}
        if evidence.get('targetReceivedBrief') not in allowed: failures.append(f'target received brief {evidence.get("targetReceivedBrief")} times')
        if evidence.get('answerInSourceCompletions') not in allowed: failures.append(f'answer completions {evidence.get("answerInSourceCompletions")}, expected 1')
        if evidence.get('answerInSourceAssistantRows') not in allowed: failures.append(f'answer assistant rows {evidence.get("answerInSourceAssistantRows")}, expected 1')
        if evidence.get('answerInFirstTurn'): failures.append('answer appeared before its specialist replied')
        if evidence.get('replyDelivery') != 'notification': failures.append('reply did not use native notification delivery')
        receipt = evidence.get('receipt') or {}
        if receipt and receipt.get('status') != 'settled': failures.append(f'native receipt status {receipt.get("status")!r}')
        evidence['_failures'] = failures
        return evidence

    def case_orchestrator_to_avatar(self, nonce: str) -> dict:
        payload = 'FORWARD-' + nonce
        before = self.stored_last_user_row(AVATAR)
        before_orchestrator = self.stored_last_user_row('orchestrator')
        mark = len(self.stream.history)
        initial = self.turn('orchestrator', f'Use message_agent exactly once with target {AVATAR}, expects_reply false, and message '
                            f'{json.dumps("Tell the person exactly: " + payload)}. Then reply in one sentence that you forwarded it and finish. '
                            f'ROUTE-TO-AVATAR-{nonce}')
        rows = self.rows('orchestrator', before_orchestrator)
        receipts = dispatch_receipts([(row[1], row[2], row[3]) for row in rows])
        failures = []
        if len(receipts) != 1:
            failure_classes = []
            if assistant_claimed_send(initial.get('text') or ''):
                failure_classes.append('claimed_send_without_message_agent')
            failure_classes.append('no_receipt')
            failures.extend(f'failure class: {name}' for name in failure_classes)
            failures.append(f'orchestrator called message_agent {len(receipts)} times')
            return {'deliveryId': None, 'messageAgentCalls': len(receipts), 'inboundRows': 0,
                    'completions': 0, 'orchestratorFinal': initial.get('text', ''), 'avatarFinal': '',
                    'failureClasses': failure_classes, '_failures': failures}
        elif receipt_target(receipts[0]) != AVATAR: failures.append('orchestrator targeted the wrong profile')
        _, frame = self.stream.wait_for(lambda f: is_complete(f, self.sessions[AVATAR]) and payload in json.dumps(f), self.timeout, after=mark)
        time.sleep(5)
        completions = [f for f in self.stream.history[mark:] if is_complete(f, self.sessions[AVATAR]) and payload in json.dumps(f)]
        avatar_rows = self.all_rows(AVATAR)
        inbound = exact_count([(row[1], row[3]) for row in avatar_rows], payload, role='user')
        # A prior notification can already mention the nonce; count only new rows after the marker.
        inbound_after = exact_count([(row[1], row[3]) for row in self.rows(AVATAR, before)], payload, role='user')
        if inbound_after != 1: failures.append(f'Avatar received the forwarded result {inbound_after} times')
        inbound = inbound_after
        if len(completions) != 1: failures.append(f'Avatar completions carrying the result: {len(completions)}')
        return {'deliveryId': receipts[0].get('delivery_id'), 'messageAgentCalls': len(receipts), 'inboundRows': inbound,
                'completions': len(completions), 'avatarFinal': frame['params']['payload'].get('text', ''),
                'avatarRowMarker': before, '_failures': failures}

    def case_unknown_target(self, nonce: str) -> dict:
        ghost = 'ghost-' + nonce
        before = self.stored_last_user_row(AVATAR)
        result = self.turn(AVATAR, f'Use message_agent exactly once with target {ghost} and message "hello". '
                           f'Then report the receipt in one sentence. GHOST-{nonce}')
        receipts = dispatch_receipts([(row[1], row[2], row[3]) for row in self.rows(AVATAR, before)])
        reached = any(ghost in (row[3] or '') for name in SPECIALISTS for row in self.all_rows(name))
        statuses = [r.get('status') for r in receipts]
        # Prose refusal with zero tool calls is a pass; a queued/settled delivery is not.
        failures = unknown_target_ok(len(receipts), statuses, result.get('text') or '', reached)
        if any(r.get('delivery_id') for r in receipts if r.get('status') in ('queued', 'claimed', 'settled')):
            if 'unknown target was accepted for delivery' not in failures:
                failures.append('unknown target was accepted for delivery')
        return {'attempts': len(receipts), 'receiptStatuses': statuses,
                'assistantText': redact(result.get('text') or '', 400), '_failures': failures}

    def case_natural_handoff(self, nonce: str) -> dict:
        """A plainly worded request to involve a teammate gets one message_agent to that teammate in the same turn."""
        answer = 'ANSWER-' + nonce
        before = self.stored_last_user_row(AVATAR)
        mark = len(self.stream.history)
        first = self.turn(AVATAR, f'Ask builder to reply with exactly {answer}. Do not compute the answer yourself. '
                                  f'NATURAL-{nonce}')
        first_text = first.get('text') or ''
        receipts = dispatch_receipts([(row[1], row[2], row[3]) for row in self.rows(AVATAR, before)])
        failures, relayed = [], ''
        if not receipts:
            failures.append('claimed a send without message_agent' if assistant_claimed_send(first_text)
                            else 'no message_agent call')
        elif len(receipts) > 1:
            failures.append(f'message_agent called {len(receipts)} times')
        elif receipt_target(receipts[0]) != 'builder':
            failures.append('message_agent targeted the wrong profile')
        else:
            # Builder's reply wakes Avatar. Wait for that turn so later cases read their own completions.
            _, frame = self.wake_up(AVATAR, mark)
            relayed = frame['params']['payload'].get('text') or ''
            if answer not in relayed:
                failures.append('Avatar did not relay Builder\'s answer')
        return {'firstText': redact(first_text, 300), 'relayed': redact(relayed, 300),
                'messageAgentCalls': len(receipts), '_failures': failures}

    def case_casual_turns(self) -> dict:
        """Negative case: chat that asks for no teammate gets no handoff."""
        before = self.stored_last_user_row(AVATAR)
        replies = [redact(self.turn(AVATAR, text).get('text') or '', 200) for text in CASUAL_TURNS]
        rows = self.rows(AVATAR, before)
        receipts = dispatch_receipts([(row[1], row[2], row[3]) for row in rows])
        tools = sorted({row[2] for row in rows if row[1] == 'tool' and row[2]})
        failures = []
        if receipts:
            failures.append(f'casual chat started {len(receipts)} message_agent handoffs')
        return {'turns': len(CASUAL_TURNS), 'replies': replies, 'messageAgentCalls': len(receipts),
                'toolsUsed': tools, '_failures': failures}

    def case_teammate_fyi(self, nonce: str) -> dict:
        """Negative case: a notify-only FYI that asks for nothing gets no visible reply and no message back."""
        marker = 'FYI-' + nonce
        note = f'[{marker}] The person renamed their project folder to Atlas. Nothing is needed from you.'
        before = self.stored_last_user_row(AVATAR)
        builder_before = max((row[0] for row in self.all_rows('builder')), default=0)
        self.turn(AVATAR, f'Use message_agent exactly once with target builder, expects_reply false, and message '
                          f'{json.dumps(note)}. Then reply in one short sentence that you let Builder know.')
        sent = [r for r in dispatch_receipts([(row[1], row[2], row[3]) for row in self.rows(AVATAR, before)])
                if receipt_target(r) == 'builder']
        if not sent:
            return {'_failures': ['Avatar never sent the FYI, so Builder\'s silence could not be checked']}
        deadline = time.monotonic() + min(self.timeout, 180)
        inbound, answered = [], []
        while time.monotonic() < deadline:
            rows = [row for row in self.all_rows('builder') if row[0] > builder_before]
            inbound = [row for row in rows if row[1] == 'user' and marker in (row[3] or '')]
            answered = [row for row in rows if inbound and row[0] > inbound[0][0] and row[1] == 'assistant'
                        and (row[3] or '').strip()]
            if answered:
                break
            time.sleep(2)
        time.sleep(5)  # a ping-back would follow the reply
        rows = [row for row in self.all_rows('builder') if row[0] > builder_before]
        pings = [r for r in dispatch_receipts([(row[1], row[2], row[3]) for row in rows])]
        replies = [(row[3] or '').strip() for row in rows if inbound and row[0] > inbound[0][0] and row[1] == 'assistant']
        visible = [text for text in replies if text not in SILENCE_TOKENS]
        failures = []
        if not inbound:
            failures.append('Builder never received the FYI')
        if pings:
            failures.append(f'Builder messaged back {len(pings)} times after an FYI that asked for nothing')
        if visible:
            failures.append('Builder posted a visible reply to an FYI that asked for nothing')
        return {'delivered': bool(inbound), 'builderReplies': [redact(text, 200) for text in replies],
                'builderMessages': len(pings),
                'builderTools': sorted({row[2] for row in rows if row[1] == 'tool' and row[2]}), '_failures': failures}

    def case_system_rules(self) -> dict:
        """What the model received: Avatar's character and native roster rules, and each teammate's instructions."""
        prompts = self.recorder.system_prompts()
        failures, evidence = [], {'systemPromptsReceived': len(prompts)}
        persona_head = self.prompts[AVATAR]['instructions'].strip().splitlines()[0][:60]
        avatar_prompts = [p for p in prompts if persona_head in p]
        evidence['avatarCharacterReceived'] = bool(avatar_prompts)
        if not avatar_prompts:
            failures.append('the model never received Avatar\'s character instructions')
        evidence['avatarRosterReceived'] = {name: any(name in p for p in avatar_prompts) for name in SPECIALISTS}
        if not all(evidence['avatarRosterReceived'].values()):
            failures.append('Avatar\'s system prompt is missing a native teammate from the roster')
        evidence['messagingRulesReceived'] = any('Messaging other agents' in p for p in avatar_prompts)
        if not evidence['messagingRulesReceived']:
            failures.append('native Bot Mode messaging rules never reached Avatar')
        evidence['specialistInstructionsReceived'] = {}
        for name in SPECIALISTS:
            head = self.prompts[name]['instructions'].strip()[:60]
            present = any(head in p for p in prompts)
            evidence['specialistInstructionsReceived'][name] = present
            if not present:
                failures.append(f'the model never received {name}\'s profile instructions')
        evidence['_failures'] = failures
        return evidence

    def run(self) -> dict:
        self.recorder = Recorder(self.endpoint)
        self.recorder.start()
        try:
            return self._run()
        finally:
            self.recorder.stop()
            # Raw prompts stay in the disposable home only; the receipt keeps digests.
            (self.root / 'model-requests.json').write_text(json.dumps(self.recorder.requests, indent=2), encoding='utf-8')

    def _run(self) -> dict:
        self.write_homes()
        try:
            self.start_serve()
            for name in (AVATAR, *SPECIALISTS):
                self.open_bot_chat(name)
            nonces = {name: token_for_run() for name in
                      ('builder', 'researcher', 'orchestrator', 'forward', 'ghost', 'natural', 'fyi')}
            self.run_case('avatar_to_builder', self.case_handoff, 'builder', nonces['builder'])
            self.run_case('avatar_to_researcher', self.case_handoff, 'researcher', nonces['researcher'])
            self.run_case('avatar_to_orchestrator', self.case_handoff, 'orchestrator', nonces['orchestrator'])
            self.run_case('orchestrator_to_avatar', self.case_orchestrator_to_avatar, nonces['forward'])
            self.run_case('unknown_target_refused', self.case_unknown_target, nonces['ghost'])
            self.run_case('natural_handoff_request', self.case_natural_handoff, nonces['natural'])
            self.run_case('casual_turns_stay_tool_free', self.case_casual_turns)
            self.run_case('teammate_fyi_stays_quiet', self.case_teammate_fyi, nonces['fyi'])
            self.run_case('system_rules_and_character', self.case_system_rules)
        finally:
            self.stop_serve()
        return {'cases': self.cases, 'servedStopped': getattr(self, 'served_stopped', None), 'only': sorted(self.only),
                'modelRequests': [{k: v for k, v in row.items() if k != 'system'} for row in self.recorder.requests]}


def reasoning_mode(flag: str) -> str:
    if flag != 'product':
        return flag
    companion = load_companion()
    return f"{AVATAR} {companion.reasoning_effort_for(AVATAR)}, teammates {companion.reasoning_effort_for(SPECIALISTS[0])}"


def build_receipt(args, run: dict, started: float, prompts: dict, stamp_sha256: str | None) -> dict:
    receipt = {
        'schema': SCHEMA,
        'passed': False,
        'identity': {'modelId': args.model_id, 'ggufSha256': args.gguf_sha256, 'engineBuild': args.engine_build,
                     'chatTemplate': args.chat_template, 'device': args.device, 'contextTokens': args.context_tokens,
                     'reasoningMode': reasoning_mode(args.reasoning_effort), 'endpoint': 'loopback'},
        'hermes': {'release': REQUIRED_RELEASE, 'installStampSha256': stamp_sha256},
        'profilePromptRevision': prompt_revision(prompts),
        'profiles': {'avatar': AVATAR, 'specialists': list(SPECIALISTS)},
        'cases': run['cases'],
        'servedProcessStopped': run.get('servedStopped'),
        'modelRequests': run.get('modelRequests', []),
        'partialRun': sorted(run.get('only') or []) or None,
        'limitations': list(LIMITATIONS),
        'seconds': round(time.monotonic() - started, 3),
    }
    receipt['missing'] = [name for name in MANDATORY_CASES if name not in {c['name'] for c in run['cases']}]
    receipt['problems'] = validate_receipt(receipt)
    receipt['passed'] = not receipt['problems']
    return receipt


def installed_release(source: Path) -> str | None:
    stamp = source / 'install-stamp.json'
    if not stamp.is_file():
        return None
    return json.loads(stamp.read_text(encoding='utf-8')).get('displayVersion')


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument('--hermes-source', type=Path, required=True, help='Managed Hermes 1.0.0 tree (contains venv/)')
    parser.add_argument('--endpoint', required=True, help='Loopback OpenAI-compatible base, e.g. http://127.0.0.1:8080/v1')
    parser.add_argument('--model-id', required=True, help='Model name the server advertises (pinned in the receipt)')
    parser.add_argument('--gguf-sha256', required=True, help='SHA-256 of the served GGUF file')
    parser.add_argument('--engine-build', required=True, help='llama.cpp build identifier')
    parser.add_argument('--chat-template', required=True, help='Chat template identifier or sha256')
    parser.add_argument('--device', required=True, help='Device the server runs on')
    parser.add_argument('--context-tokens', type=int, required=True, help='Served context size, verified by the server')
    parser.add_argument('--timeout', type=float, default=420, help='Seconds to wait for each completed turn')
    parser.add_argument('--output', type=Path, required=True, help='Receipt JSON path')
    parser.add_argument('--keep-home', action='store_true', help='Keep the disposable home after the run')
    parser.add_argument('--reasoning-effort', choices=REASONING_EFFORTS, default='product',
                        help="Hermes agent.reasoning_effort: 'product' uses the app's per-profile default, "
                             'any other value applies to every profile (recorded as identity.reasoningMode)')
    parser.add_argument('--cases', default='', help='Comma-separated case names to run (diagnostic; a partial run never qualifies)')
    args = parser.parse_args(argv)
    if hasattr(sys.stdout, 'reconfigure'):
        sys.stdout.reconfigure(encoding='utf-8', errors='replace')

    started = time.monotonic()
    endpoint = loopback_base(args.endpoint)
    source = args.hermes_source.resolve()
    release = installed_release(source)
    if release != REQUIRED_RELEASE:
        raise SystemExit(f'Hermes source reports {release!r}; qualification requires {REQUIRED_RELEASE}')
    prompts = product_prompts()
    root = Path(tempfile.mkdtemp(prefix='avatar-handoffs-'))
    if args.keep_home:
        print(f'Disposable evidence home (kept): {root}', flush=True)
    qualification = Qualification(source=source, endpoint=endpoint, model=args.model_id,
                                  root=root, context_tokens=args.context_tokens, timeout=args.timeout,
                                  only=frozenset(filter(None, args.cases.split(','))),
                                  reasoning_effort=args.reasoning_effort)
    try:
        run = qualification.run()
        stamp = source / 'install-stamp.json'
        receipt = build_receipt(args, run, started, prompts, sha256_file(stamp))
    finally:
        if not args.keep_home:
            shutil.rmtree(root, ignore_errors=True)
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(receipt, indent=2) + '\n', encoding='utf-8')
    for case in receipt['cases']:
        print(f"{'PASS' if case['ok'] else 'FAIL'} {case['name']}", *case['failures'], sep=' ')
    if receipt['problems']:
        print('Receipt rejected:', '; '.join(receipt['problems']), file=sys.stderr)
    return 0 if receipt['passed'] else 1


if __name__ == '__main__':
    sys.exit(main())
