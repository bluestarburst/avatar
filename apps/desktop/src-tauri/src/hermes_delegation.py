"""Read-only projection of Hermes Bot Mode handoffs as worker threads.

Hermes owns every handoff: message_agent delivery, the teammate's run and the reply notification.
This module only reads the durable records Hermes already keeps, so the app can show each teammate's
work as a task thread. It never starts, continues, retries or resumes work. The one thing it writes is
the owner's answer to an approval a teammate's turn is waiting on.
"""
import json
import os
import re
import subprocess
import sys
import threading
import time
from pathlib import Path

PROFILE = 'assistant-companion'
MAX_CHILDREN = 32
# Teammates a teammate asked, however deep, each shown as a thread under the one that asked.
MAX_NESTED_WORKERS = 64
# Thread ids are bounded at 128 characters; three nested levels fit under a worker.
MAX_NESTED_DEPTH = 3
MAX_TEXT = 16_000
MAX_TOOL_TEXT = 4_000
MAX_TURN_MESSAGES = 200


def _root():
    from hermes_companion import root_home
    return root_home()


def _companion_home():
    return _root() / 'profiles' / PROFILE


def _text(value, limit=MAX_TEXT):
    if isinstance(value, list):
        value = '\n'.join(part.get('text', '') for part in value if isinstance(part, dict))
    return value[:limit] if isinstance(value, str) else ''


def _turns(messages):
    """The child's conversation split at each instruction it received: the first is its task, every
    later one a parent's ``continue``. Each turn keeps its tool activity and final answer."""
    from agent.redact import redact_sensitive_text
    turns = []
    calls = {}
    for message in messages:
        role = message.get('role')
        if role == 'user':
            turns.append({'brief': _text(message.get('content')), 'text': '', 'tools': []})
            continue
        if not turns:
            continue
        turn = turns[-1]
        if role == 'assistant':
            for call in message.get('tool_calls') or []:
                function = call.get('function') or {}
                if len(turn['tools']) >= MAX_TURN_MESSAGES:
                    break
                tool = {'id': str(call.get('id') or len(turn['tools']))[:128], 'name': str(function.get('name') or 'tool')[:128],
                        'input': _text(redact_sensitive_text(_text(function.get('arguments'), MAX_TOOL_TEXT), force=True), MAX_TOOL_TEXT), 'result': None}
                turn['tools'].append(tool)
                calls[tool['id']] = tool
            content = _text(message.get('content'))
            if content.strip():
                turn['text'] = content
        elif role == 'tool':
            tool = calls.get(str(message.get('tool_call_id') or ''))
            if tool is not None:
                tool['result'] = _text(redact_sensitive_text(_text(message.get('content'), MAX_TOOL_TEXT), force=True), MAX_TOOL_TEXT)
    return turns


def _admission_messages(result, text):
    """Only the requested admission's own output, including after Hermes compaction."""
    messages = result.get('messages')
    if not isinstance(messages, list):
        return []
    if result.get('_messages_are_turn_suffix'):
        return messages
    from session_rules.results import reanchor_current_turn_user_idx
    anchor = reanchor_current_turn_user_idx(messages, text)
    if anchor < 0 or messages[anchor].get('content') != text:
        return []
    return messages[anchor + 1:]


def _bot_dispatches(messages):
    calls = {}
    for message in messages:
        if not isinstance(message, dict):
            continue
        if message.get('role') == 'assistant':
            for call in message.get('tool_calls') or ():
                function = call.get('function') or {}
                if function.get('name') == 'message_agent':
                    calls[call.get('id')] = _json_object(function.get('arguments')).get('message')
        elif message.get('role') == 'tool' and message.get('tool_call_id') in calls:
            value = _json_object(message.get('content'))
            deliveries = value.get('fan_out')
            if not isinstance(deliveries, list):
                deliveries = [value]
            for delivery in deliveries[:MAX_CHILDREN]:
                if not isinstance(delivery, dict):
                    continue
                profile, key = delivery.get('avatar_profile_id'), delivery.get('delivery_id')
                if (isinstance(profile, str) and re.fullmatch(r'[a-z0-9][a-z0-9_-]{0,63}', profile)
                        and isinstance(key, str) and re.fullmatch(r'(?:[a-f0-9]{32}|[a-f0-9]{64})', key)
                        and delivery.get('status') in ('queued', 'claimed', 'settled')):
                    process = delivery.get('process_id') or value.get('process_id')
                    yield key, profile, calls[message.get('tool_call_id')], process if isinstance(process, str) else None


def _json_object(text):
    try:
        value = json.loads(text)
    except (TypeError, ValueError):
        return {}
    return value if isinstance(value, dict) else {}


def _report_writes(messages):
    import hashlib

    writes, calls = {}, {}
    for message in messages:
        if not isinstance(message, dict):
            continue
        for call in message.get('tool_calls') or []:
            if not isinstance(call, dict) or not isinstance(call.get('id'), str):
                continue
            function = call.get('function')
            if isinstance(function, dict) and function.get('name') == 'write_file':
                calls[call['id']] = _json_object(function.get('arguments')).get('content')
        if message.get('role') != 'tool':
            continue
        content = calls.pop(message.get('tool_call_id'), None)
        result = _json_object(message.get('content'))
        path = result.get('resolved_path')
        if (not isinstance(content, str) or not isinstance(path, str) or len(path) > 4096
                or not Path(path).is_absolute() or result.get('error') or result.get('verified') is not True
                or not re.fullmatch(r'[0-9]{4}-[0-9]{2}-[0-9]{2}-[a-z0-9]+(?:-[a-z0-9]+)*\.md', Path(path).name)):
            continue
        try:
            data = content.encode('utf-8')
        except UnicodeError:
            continue
        if 0 < len(data) <= 1024 * 1024 and result.get('bytes_written') == len(data):
            writes[path] = {'path': path, 'sha256': hashlib.sha256(data).hexdigest(), 'byteLength': len(data)}
    return writes


def _completed_processes(descriptor):
    """The dispatched processes this woken admission answers."""
    processes = set()
    for identity in [descriptor.get('identity'), *(descriptor.get('identities') or ())]:
        try:
            parts = json.loads(identity)
        except (TypeError, ValueError):
            continue
        if isinstance(parts, list) and len(parts) >= 2 and parts[0] == 'completion' and isinstance(parts[1], str):
            processes.add(parts[1])
    return processes


def _woken_turns(store, session_id, first):
    """The later turns Hermes woke this session for to answer what the first turn dispatched."""
    from gateway.session_results import admission_result

    processes = {process for *_, process in _bot_dispatches(first) if process}
    turns = []
    lineage = store.lineage.lineage(store.lineage.tip(session_id))
    rows = sorted({row.seq: row for sid in lineage for row in
                   store.admissions.list(session_id=sid, pending_only=False)}.values(), key=lambda row: row.seq)[-128:]
    for row in rows:
        descriptor = row.payload.get('local_automation_v1') or {}
        if (descriptor.get('display_kind') != 'process_complete' or row.status != 'terminal'
                or not processes & _completed_processes(descriptor)):
            continue
        saved = (admission_result(store, row.admission_id) or {}).get('result') or {}
        messages = _admission_messages(saved, row.payload.get('text'))
        processes.update(process for *_, process in _bot_dispatches(messages) if process)
        turns.append((messages, row.outcome == 'completed'))
    return turns


def _stock_worker(root, delivery_id, profile, brief, follow=False):
    from agent.redact import redact_sensitive_text
    from gateway.session_results import admission_result
    from persistence_assembly import open_persistence_reader
    from bots.live_delivery import read_delivery_result

    home = root if profile == 'default' else root / 'profiles' / profile
    if home.resolve() != home.absolute() or not (home / 'state.db').is_file():
        return None
    receipt = read_delivery_result(home, delivery_id)
    if (not isinstance(receipt, dict) or receipt.get('delivery_id') != delivery_id
            or not isinstance(receipt.get('profile_home'), str) or Path(receipt['profile_home']).resolve() != home.resolve()
            or not isinstance(receipt.get('admission_id'), str)):
        return None
    with open_persistence_reader(home) as store:
        row = store.admissions.get(admission_id=receipt['admission_id'])
        if (row is None or row.request_id != 'bot:' + delivery_id or not receipt.get('principal_id')
                or receipt.get('session_id') not in store.lineage.lineage(store.lineage.tip(row.target_session_id))):
            return None
        status = receipt.get('status')
        if status not in ('queued', 'claimed', 'settled', 'failed', 'cancelled', 'ambiguous'):
            return None
        selected = receipt.get('retry_admission_id') or row.admission_id
        if selected != row.admission_id:
            from gateway.session_bot import _retry_identity
            retry = store.admissions.get(admission_id=selected)
            if (retry is None or retry.request_id != _retry_identity(delivery_id) or retry.principal_id != row.principal_id
                    or retry.target_session_id != row.target_session_id):
                return None
            row = retry
        saved = (admission_result(store, row.admission_id) or {}).get('result') or {}
        messages = _admission_messages(saved, row.payload.get('text'))
        woken = _woken_turns(store, row.target_session_id, messages) if follow else []
    turn = _turns([{'role': 'user', 'content': ''}, *(m for m in messages if isinstance(m, dict) and m.get('role') != 'user')])[0]
    return {
        'deliveryId': delivery_id, 'profileId': profile, 'status': status,
        'brief': _text(redact_sensitive_text(_text(brief or receipt.get('message')), force=True)),
        'text': _text(redact_sensitive_text(_text(receipt.get('reply')), force=True)),
        'tools': turn['tools'][:32],
        'reportWrites': _report_writes(messages) if status == 'settled' and row.outcome == 'completed' else {},
        **({'turns': [(messages, status == 'settled' and row.outcome == 'completed'), *woken]} if follow else {}),
    }


def _working_session(root, delivery_id, profile):
    """The teammate session whose turn runs this delivery now, or None."""
    from bots.live_delivery import read_delivery_result

    if (not isinstance(profile, str) or profile == PROFILE or not re.fullmatch(r'[a-z0-9][a-z0-9_-]{0,63}', profile)
            or not isinstance(delivery_id, str) or not re.fullmatch(r'(?:[a-f0-9]{32}|[a-f0-9]{64})', delivery_id)):
        raise ValueError('Name the teammate handoff')
    home = root if profile == 'default' else root / 'profiles' / profile
    if home.resolve() != home.absolute() or not (home / 'state.db').is_file():
        return None
    receipt = read_delivery_result(home, delivery_id)
    if (not isinstance(receipt, dict) or receipt.get('delivery_id') != delivery_id or receipt.get('status') != 'claimed'
            or not isinstance(receipt.get('profile_home'), str) or Path(receipt['profile_home']).resolve() != home.resolve()
            or not isinstance(receipt.get('session_id'), str) or not isinstance(receipt.get('admission_id'), str)):
        return None
    return home, receipt['session_id'], {receipt['admission_id'], receipt.get('retry_admission_id')}


class _TeammateGateway:
    """One client of a teammate's gateway, over Hermes' documented edge for outside programs:
    `hermes gateway attach --json` names the socket, and its JSON-RPC carries the calls."""

    def __init__(self, home):
        from websockets.sync.client import connect

        attached = subprocess.run(
            [sys.executable, '-m', 'hermes_cli.main', 'gateway', 'attach', '--json'], capture_output=True, text=True,
            encoding='utf-8', env={**os.environ, 'HERMES_HOME': str(home)}, stdin=subprocess.DEVNULL, timeout=30,
            creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
        if attached.returncode:
            raise RuntimeError("The teammate's Hermes gateway is not ready")
        target = json.loads(attached.stdout)
        self._socket = connect(target['url'], subprotocols=target['protocols'], proxy=None, ping_interval=None,
                               open_timeout=10, max_size=8 * 1024 * 1024)
        self._sequence = 0

    def rpc(self, method, **params):
        self._sequence += 1
        self._socket.send(json.dumps({'jsonrpc': '2.0', 'id': self._sequence, 'method': method, 'params': params}))
        deadline = time.monotonic() + 15
        while True:
            frame = json.loads(self._socket.recv(timeout=max(0.0, deadline - time.monotonic())))
            if frame.get('id') != self._sequence or 'method' in frame:
                continue  # an event, or a request to every viewer
            if 'error' in frame:
                raise RuntimeError(f"The teammate's gateway refused {method}")
            return frame['result']

    def close(self):
        self._socket.close()


# Finding a gateway starts a Hermes process, so a watched teammate keeps its connection between reads.
_GATEWAY_KEPT_SECONDS = 30
_gateways = {}
_gateways_lock = threading.Lock()
_bot_approvals_lock = threading.Lock()


def _drop_gateway(home, gateway):
    with _gateways_lock:
        kept = _gateways.get(home)
        if kept is None or kept[0] is not gateway:
            return
        del _gateways[home]
        kept[1].cancel()
    gateway.close()


def _with_waiting_turn(home, session_id, admissions, use):
    """Call ``use(gateway, approvals)`` while attached to this delivery's own turn, if it waits on someone.

    Hermes lists which sessions wait without joining them. Joining is brief on purpose: while a viewer
    is attached, a teammate's question waits for that viewer instead of being declined at once."""
    with _bot_approvals_lock:
        with _gateways_lock:
            kept = _gateways.pop(home, None)
            if kept:
                kept[1].cancel()
        gateway = kept[0] if kept else _TeammateGateway(home)
        try:
            result = _visit_waiting_turn(gateway, session_id, admissions, use)
        except BaseException:
            gateway.close()
            raise
        expiry = threading.Timer(_GATEWAY_KEPT_SECONDS, _drop_gateway, (home, gateway))
        expiry.daemon = True
        with _gateways_lock:
            _gateways[home] = gateway, expiry
        expiry.start()
        return result


def _visit_waiting_turn(gateway, session_id, admissions, use):
    listed = gateway.rpc('session.active_list')['sessions']
    if not any(row['id'] == session_id and row['status'] == 'waiting' for row in listed):
        return None
    turn = gateway.rpc('session.resume', session_id=session_id, omit_messages=True)
    try:
        if not any(row['admission_id'] in admissions and row['status'] == 'started' for row in turn['pending']):
            return None
        return use(gateway, [prompt for prompt in turn['prompts'] if prompt['kind'] == 'approval'])
    finally:
        gateway.rpc('session.detach', session_id=session_id, subscription_id=turn['subscription_id'])


def read_bot_approvals(deliveries):
    """The approvals these handoffs' own turns wait on. Hermes redacts commands before listing them."""
    if not isinstance(deliveries, list) or len(deliveries) > MAX_CHILDREN:
        raise ValueError('Name the teammate handoffs')
    waiting = []
    for delivery in deliveries:
        if not isinstance(delivery, dict) or set(delivery) != {'deliveryId', 'profileId'}:
            raise ValueError('Name the teammate handoffs')
        working = _working_session(_root(), delivery['deliveryId'], delivery['profileId'])
        for prompt in (_with_waiting_turn(*working, lambda _gateway, approvals: approvals) or []) if working else []:
            waiting.append({**delivery, 'promptId': prompt['prompt_id'], 'generation': prompt['execution_generation'],
                            'command': _text(prompt.get('command')), 'description': _text(prompt.get('description')),
                            'choices': prompt['choices']})
    return {'status': 'ok', 'botApprovals': waiting}


def answer_bot_approval(delivery_id, profile, prompt_id, generation, choice):
    """Give the owner's answer to exactly the approval they were shown."""
    def answer(gateway, approvals):
        shown = next((prompt for prompt in approvals if prompt['prompt_id'] == prompt_id
                      and prompt['execution_generation'] == generation), None)
        if shown is None or choice not in shown['choices']:
            return None
        return gateway.rpc('approval.respond', session_id=working[1], prompt_id=prompt_id,
                           execution_generation=generation, choice=choice)

    working = _working_session(_root(), delivery_id, profile)
    result = _with_waiting_turn(*working, answer) if working else None
    if not isinstance(result, dict) or result.get('status') != 'resolved':
        return {'status': 'conflict', 'reason': 'The teammate no longer waits for this approval.'}
    return {'status': 'ok'}


def _delegation(root, delivery_id, profile):
    """One teammate's work for the Conversation, including the teammates it asked: the messages
    they sent back to the Conversation and the reports they wrote."""
    sent, writes, seen, queue = set(), {}, set(), [(delivery_id, profile)]
    while queue and len(seen) < MAX_CHILDREN:
        key, name = queue.pop(0)
        if key in seen:
            continue
        seen.add(key)
        worker = _stock_worker(root, key, name, '', follow=True)
        for messages, completed in worker['turns'] if worker else ():
            if completed:
                writes.update(_report_writes(messages))
            for child, target, _, _ in _bot_dispatches(messages):
                if target == PROFILE:
                    sent.add(child)
                else:
                    queue.append((child, target))
    return sent, writes


def _nested_workers(root, parents):
    """The teammates each worker asked in turn, parents before children. A message back to the
    Conversation is its reply, not a worker; a delivery already listed is not listed again."""
    seen = {key for key, _ in parents}
    queue = [(key, profile, 1) for key, profile in parents]
    nested = []
    while queue and len(nested) < MAX_NESTED_WORKERS:
        parent, parent_profile, depth = queue.pop(0)
        followed = _stock_worker(root, parent, parent_profile, '', follow=True)
        for messages, _ in followed['turns'] if followed else ():
            for key, profile, brief, _ in _bot_dispatches(messages):
                if profile == PROFILE or key in seen or len(nested) >= MAX_NESTED_WORKERS:
                    continue
                seen.add(key)
                worker = _stock_worker(root, key, profile, brief)
                if not worker:
                    continue
                worker.pop('reportWrites')
                nested.append({**worker, 'parentDeliveryId': parent})
                if depth < MAX_NESTED_DEPTH:
                    queue.append((key, profile, depth + 1))
    return nested


def _report_lines(text, writes):
    """Replace the standalone Report lines that name an owned write with that write."""
    reports, lines = [], []
    for line in text.splitlines():
        report = writes.get(line.removeprefix('Report: ').strip()) if line.startswith('Report: ') else None
        if report and len(reports) < 8:
            if report not in reports:
                reports.append(report)
        else:
            lines.append(line)
    return '\n'.join(lines).strip(), reports


def read_bot_chat_history(session_id, after_seq=0):
    """Read owned stock Bot Chat deliveries, their exact, settled follow-on admissions, and the
    replies to teammate messages that carry a report from that delegated work.

    Only admissions after ``after_seq`` count: the Conversation records Hermes' admission head
    when it binds a session, so work that session did before belonged to another conversation.
    ``headSeq`` is the newest admission in the session's lineage, the watermark for a new binding."""
    from agent.redact import redact_sensitive_text
    from gateway.session_results import admission_result
    from gateway.response_filters import is_intentional_silence_response, strip_trailing_silence_marker
    from persistence_assembly import open_persistence_reader

    if not isinstance(session_id, str) or not 0 < len(session_id) <= 128:
        raise ValueError('Name the Conversation session')
    if type(after_seq) is not int or after_seq < 0:
        raise ValueError('The history watermark must be a non-negative admission number')
    home = _companion_home()
    workers, continuations, expected, recent = {}, [], set(), set()
    empty = {'status': 'ok', 'botHistory': {'workers': [], 'continuations': [], 'pending': False, 'headSeq': 0}}
    if not (home / 'state.db').is_file():
        return empty
    with open_persistence_reader(home) as store:
        if store.sessions.get(session_id) is None:
            return empty
        lineage = store.lineage.lineage(store.lineage.tip(session_id))
        rows = sorted({row.seq: row for sid in lineage for row in
                       store.admissions.list(session_id=sid, pending_only=False)}.values(), key=lambda row: row.seq)
        head_seq = rows[-1].seq if rows else 0
        rows = [row for row in rows if row.seq > after_seq][-128:]
        completed, relayed = [], []
        for row in rows:
            saved = (admission_result(store, row.admission_id) or {}).get('result') or {}
            messages = _admission_messages(saved, row.payload.get('text'))
            stamps = [message.get('timestamp') for message in messages if isinstance(message, dict)]
            stamp = next((value for value in stamps if type(value) in (int, float) and 0 < value < 10**11), None)
            for key, profile, brief, process in _bot_dispatches(messages):
                if profile == PROFILE:
                    continue
                workers[key] = (profile, brief, process)
                if stamp and time.time() - stamp < 600:
                    recent.add(key)
                    if process:
                        expected.add(process)
            descriptor = row.payload.get('local_automation_v1') or {}
            if descriptor.get('display_kind') == 'process_complete':
                completed.append((row, descriptor, saved))
            elif row.request_id.startswith('bot:'):
                relayed.append((row, saved))

        def reply(row, saved):
            text = saved.get('final_response')
            if (row.status != 'terminal' or row.outcome != 'completed' or not isinstance(text, str)
                    or not text.strip() or is_intentional_silence_response(text)):
                return None
            return strip_trailing_silence_marker(text).strip()

        processes = {process for _, _, process in workers.values() if process}
        for row, descriptor, saved in completed:
            related = processes & _completed_processes(descriptor)
            if not related or row.status != 'terminal':
                continue
            expected.difference_update(related)
            text = reply(row, saved)
            if text:
                continuations.append((row.seq, row.admission_id, text, related))
        # A teammate that already answered sends later results as a message of its own.
        relayed = [(row, text) for row, saved in relayed
                   if (text := reply(row, saved)) and 'Report: ' in text]
    snapshots, report_writes = [], {}
    for key, (profile, brief, process) in list(workers.items())[-MAX_CHILDREN:]:
        worker = _stock_worker(_root(), key, profile, brief)
        if worker:
            writes = worker.pop('reportWrites')
            if process and writes:
                report_writes.setdefault(process, {}).update(writes)
            snapshots.append(worker)
    snapshots.extend(_nested_workers(_root(), [(worker['deliveryId'], worker['profileId']) for worker in snapshots]))
    replies = [(seq, admission, text, {path: write for process in sorted(related, reverse=True)
                                       for path, write in report_writes.get(process, {}).items()}, False)
               for seq, admission, text, related in continuations]
    if relayed:
        delegations = [_delegation(_root(), key, profile)
                       for key, (profile, _, _) in list(workers.items())[-MAX_CHILDREN:]]
        for row, text in relayed:
            delivery = row.request_id.removeprefix('bot:')
            writes = next((writes for sent, writes in delegations if delivery in sent), {})
            replies.append((row.seq, row.admission_id, text, writes, True))
    continuations = []
    for _, admission, text, writes, only_report in sorted(replies, key=lambda item: item[0]):
        text, reports = _report_lines(text, writes)
        # The app already shows a teammate message's reply as it arrives; only a report adds to it.
        if only_report and not reports:
            continue
        continuations.append({'id': admission, 'text': _text(redact_sensitive_text(text, force=True), 60_000),
                              'reportWrites': reports})
    return {'status': 'ok', 'botHistory': {'workers': snapshots,
            'continuations': continuations[-MAX_CHILDREN:], 'headSeq': head_seq,
            'pending': bool(expected or any(item and item['deliveryId'] in recent and item['status'] in ('queued', 'claimed') for item in snapshots))}}
