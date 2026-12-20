"""Qualified Hermes dispatcher/goal-loop -> Assistant-owned ACP task admission.

Hermes owns the graph, claims, dependencies, budgets, heartbeats and termination.
This adapter only admits native dispatches to the existing ACP/approval owner.
"""
import asyncio
import contextlib
import dataclasses
import hashlib
import functools
import importlib
import inspect
import json
import os
from pathlib import Path
import stat
import time
import threading

BOARD = 'assistant-team'
# Product boundaries only. Hermes supplies operational skills, planning,
# verification, task lifecycle and provider behavior; do not duplicate them here.
COORDINATION = """Complete the original authorized objective as the configured assistant.
Use Hermes's native skills, tools, memory, planning, delegation and goal handling.
Keep the original constraints, workspace, acceptance criteria and existing approval
requirements. Work independently within that scope; ask only for necessary missing
information, consequential approval, exhausted limits or a concrete blocker.
Return factual outcomes, artifacts, verification evidence and uncertainties to this
same assistant conversation. Do not invent progress or repeat an uncertain side
effect after interruption. The delivery owner presents one acknowledgement and
one completion; do not send separate profile announcements or refer the person to
another chat for the answer. Internal profiles are one assistant identity.
This adapter has not qualified CLI child execution or generic cron inference
through its approval/admission bridge. Do not launch those workers or claim
a recurring watch is active. Independent admitted tasks remain available.

Use the configured Hermes computer-use capability and its native skill. Existing
input ownership and approvals apply; an automatic background task must not steal
focus. Do not automate protected OS permission dialogs or bypass the approved
input path. If a capability is unavailable or busy, return its concrete blocker.
For "show me how", guide one observed step at a time and use native clarification
while the person acts. Observing, opening and focusing the requested context is
allowed; clicking or typing on their behalf needs authorization for that step.
A person's "done" is a reason to observe again, not evidence of success. A pause
or take-over stops input until explicitly resumed; cancellation cannot become a
success announcement. Operational state stays in this work session.

Avatar placement, highlighting and pointing use only the presentation capability
advertised for this run, with current observation/display/coordinate identities.
Respect manual placement and clear the run's presentation when it ends, pauses,
is cancelled or loses its target. If unavailable, give the useful observed
instruction in this conversation. Never claim a gesture rendered from a queued
acknowledgement. A requested watch stays within its authorized sources, schedule
and notification destination; suggestions do not authorize calendar writes or
messages to other people.
"""



def result_evidence(conn, task):
    from hermes_cli import kanban_db as kb
    return task.result or kb.latest_summary(conn, task.id) or ''


def native_task_result(conn, task):
    """Read the settled-session publisher's result, never finish work here.

    Kanban's terminal tool can precede the native goal verdict and final saved
    reply. The qualified native-work publisher owns that commit; this consumer
    only binds its private receipt to the original native attempt and message.
    Legacy ACP tasks retain their separately qualified result path.
    """
    from hermes_cli import kanban_db as kb
    run = kb.latest_run(conn, task.id)
    owner = (run.metadata or {}).get('native_session_worker') if run else None
    if owner is None:
        return None
    try:
        if (not isinstance(owner, dict) or run.task_id != task.id
                or run.outcome != 'completed' or run.ended_at is None):
            raise ValueError('Native task attempt is not completed')
        key = hashlib.sha256(('native:' + task.id + ':' + str(run.id)).encode()).hexdigest()
        root = root_home()
        path = root / 'runtime/assistant-native-work' / (key + '.json')
        file_info = path.lstat()
        if (not stat.S_ISREG(file_info.st_mode) or file_info.st_uid != os.getuid()
                or file_info.st_mode & 0o077 or path.parent.is_symlink()):
            raise ValueError('Native result receipt is not private')
        with path.open('rb') as stream:
            raw = stream.read(128 * 1024 + 1)
        if len(raw) > 128 * 1024:
            raise ValueError('Native result receipt exceeds its limit')
        receipt = json.loads(raw)
        if (receipt['version'] != 1 or receipt['profileId'] != 'default'
                or receipt['deliveryId'] != key or receipt['nativeTaskId'] != task.id
                or receipt['nativeRunId'] != run.id or receipt['taskOwner'] != owner
                or receipt['sessionId'] != owner['session_id']
                or receipt['liveSessionId'] != owner['live_session_id']):
            raise ValueError('Native result belongs to another attempt')
        if receipt['state'] != 'completed':
            from hermes_cli.active_sessions import active_session_registry_snapshot
            leases = active_session_registry_snapshot(registry_home=root, strict=True)
            if receipt['state'] not in {'admitted', 'prepared', 'running', 'finishing'} or not any(
                    row.get('lease_id') == owner['lease_id']
                    and (row.get('metadata') or {}).get('live_session_id') == owner['live_session_id']
                    for row in leases):
                raise ValueError('Native result publisher is unavailable')
            return 'pending', '', ''
        completion = receipt['completion']
        if (completion['version'] != 1 or completion['deliveryId'] != key
                or completion['sessionId'] != receipt['sessionId']
                or completion['projectionSha256'] != receipt['projectionSha256']
                or completion['goalCreatedAt'] != receipt['goalCreatedAt']):
            raise ValueError('Native completion correlation changed')
        from hermes_cli.goals import GoalManager
        from hermes_native_conversation import session_lineage_tip, stored_message_window
        if session_lineage_tip(root, receipt['sessionId']) != completion['resultSessionId']:
            raise ValueError('Native result is outside the admitted session lineage')
        rows = stored_message_window(root, completion['resultSessionId'], completion['resultMessageId'])
        goal = GoalManager(completion['resultSessionId']).state
        row = rows[0] if rows else {}
        reply = row.get('content')
        if (not goal or goal.status != 'done' or goal.created_at != receipt['goalCreatedAt']
                or goal.turns_used != completion['goalTurns']
                or row.get('role') != 'assistant' or row.get('tool_calls')
                or row.get('finish_reason') != 'stop' or row.get('_compressed_summary')
                or row.get('id') != completion['resultMessageId'] or row['id'] <= receipt['userRowId']
                or not isinstance(reply, str) or not reply.strip() or len(reply.encode()) > 64 * 1024
                or hashlib.sha256(reply.encode()).hexdigest() != completion['replySha256']):
            raise ValueError('Native goal has no matching saved final response')
        return 'settled', reply, ''
    except (OSError, ValueError, KeyError, TypeError, RuntimeError):
        return 'ambiguous', '', 'Native completion is unavailable or changed; inspect its saved session and task before resuming'


def qualified():
    """The ACP team dispatcher is deleted. Goals run in the native conversation."""
    return False


def root_home():
    return Path(os.environ.get('ASSISTANT_HERMES_ROOT') or os.environ['HERMES_HOME']).resolve()


def digest(configuration):
    return hashlib.sha256(json.dumps(configuration, sort_keys=True).encode()).hexdigest()


def adapter_digest():
    value = os.environ.get('ASSISTANT_HERMES_ADAPTER_DIGEST')
    if value:
        return value
    files = ['hermes_models.py', 'hermes_team.py', 'hermes_companion.py', 'hermes_acp_lifecycle.py', 'hermes_backend.rs']
    return hashlib.sha256(b''.join((Path(__file__).parent / name).read_bytes() for name in files)).hexdigest()


@functools.lru_cache(maxsize=1)
def hardware_identity():
    import platform
    import subprocess
    result = {'machine': platform.machine(), 'platform': platform.platform()}
    if platform.system() == 'Darwin':
        for key in ('machdep.cpu.brand_string', 'hw.memsize'):
            result[key] = subprocess.check_output(['sysctl', '-n', key], text=True).strip()
    return result


def qualification_identity():
    from hermes_companion import native_release
    return {'adapterDigest': adapter_digest(), 'hardware': hardware_identity(),
            'hermesVersion': native_release()}


def qualification_matches(configuration):
    # Rollout receipt is written by opt-in qualification, never by the Settings toggle.
    path = root_home() / 'runtime' / 'assistant-team-qualification.json'
    try:
        receipt = json.loads(path.read_text())
        expected = dict(configuration, enabled=False)
        checks = {'nativeAdmission', 'approvalBridge', 'isolation', 'cancellation', 'unknownRecovery', 'exactlyOnce', 'codingGoal', 'researchGoal', 'conversation', 'latency'}
        return qualified() and all(receipt.get(key) == value for key, value in qualification_identity().items()) and receipt.get('version') == 1 and receipt.get('configurationDigest') == digest(expected) and checks <= set(receipt.get('passed', []))
    except (ValueError, OSError):
        return False


def enabled():
    from hermes_models import read_configuration
    return qualified() and read_configuration()['enabled'] and qualification_matches(read_configuration())


def board_connection():
    from hermes_cli import kanban_db_connect as kbc
    return kbc.connect_closing(board=BOARD)


def origin_path(key):
    if len(key) not in (32, 64) or any(c not in '0123456789abcdef' for c in key):
        raise ValueError('Invalid delivery identity')
    return root_home() / 'runtime' / 'assistant-team-origins' / (key + '.json')


def read_origin(key):
    try:
        return json.loads(origin_path(key).read_text())
    except (OSError, ValueError):
        return None


def task_origin(task):
    return read_origin(task.session_id or '')


def checkpoint_path(delivery):
    # Reuse the delivery identity validator; never accept a path from a control.
    origin_path(delivery)
    return root_home() / 'runtime' / 'assistant-task-checkpoints' / (delivery + '.json')


def read_checkpoint(delivery):
    try:
        return json.loads(checkpoint_path(delivery).read_text())
    except (OSError, ValueError):
        return None


def session_route_digest(state):
    # Bind the native route, without retaining or hashing an API credential.
    return digest({'model': state.model, **{name: getattr(state.agent, name, None)
        for name in ('provider', 'base_url', 'api_mode')}})


class ResumeUnavailable(ValueError):
    pass


PAUSE_REASON = 'Assistant goal paused; wait for explicit resume and inspect checkpoints.'


def resumed_attempt(conn, task, origin):
    """Return only an explicitly reconciled prior attempt, never a crash retry."""
    from hermes_cli import kanban_db as kb
    from hermes_cli.kanban_db_dispatch import _process_fingerprint
    receipt_path = root_home() / 'runtime' / 'assistant-team-admissions' / (task.id + '.json')
    if not receipt_path.exists():
        return None
    receipt = json.loads(receipt_path.read_text())
    if not isinstance(receipt, dict):
        raise ValueError('Malformed ACP admission receipt')
    delivery = (origin.get('resumeAttempts') or {}).get(task.id)
    checkpoint = read_checkpoint(delivery) if delivery else None
    previous = kb.get_run(conn, receipt.get('nativeRunId'))
    if (not isinstance(checkpoint, dict) or checkpoint.get('version') != 1 or checkpoint.get('state') != 'paused'
            or checkpoint.get('deliveryId') != receipt.get('deliveryId') or checkpoint.get('deliveryId') != delivery
            or checkpoint.get('nativeRunId') != receipt.get('nativeRunId')
            or checkpoint.get('pid') != receipt.get('pid')
            or checkpoint.get('nativeSessionId') != receipt.get('nativeSessionId')
            or checkpoint.get('nativeTaskId') != task.id or checkpoint.get('profileId') != task.assignee
            or checkpoint.get('goalDeliveryId') != origin['ticket']['delivery_id']
            or not previous or previous.task_id != task.id or previous.ended_at is None
            or type(checkpoint.get('turnsStarted')) is not int or type(checkpoint.get('goalMaxTurns')) is not int
            or not 1 <= checkpoint['goalMaxTurns'] <= 100
            or not isinstance(checkpoint.get('routeDigest'), str)
            or len(checkpoint['routeDigest']) != 64 or any(c not in '0123456789abcdef' for c in checkpoint['routeDigest'])
            or not isinstance(checkpoint.get('workspace'), str) or not checkpoint['workspace']
            or not Path(checkpoint['workspace']).is_absolute()
            or any(not isinstance(checkpoint.get(name), str) or not 0 < len(checkpoint[name]) <= 160
                or any(c.isspace() or ord(c) < 32 for c in checkpoint[name]) for name in ('model', 'provider'))
            or not isinstance(checkpoint.get('nativeSessionId'), str) or not checkpoint.get('nativeSessionId')
            or not isinstance(checkpoint.get('processFingerprint'), str) or '|' not in checkpoint['processFingerprint']
            or type(checkpoint.get('pid')) is not int):
        raise ValueError('Previous ACP attempt is not a stopped, resumable checkpoint')
    if not 0 <= checkpoint['turnsStarted'] < checkpoint['goalMaxTurns']:
        raise ResumeUnavailable('Hermes goal budget is exhausted; Pause/Resume does not reset it.')
    if kb._pid_alive(checkpoint['pid']):
        observed = _process_fingerprint(checkpoint['pid'])
        if observed is None or observed == checkpoint['processFingerprint']:
            raise ValueError('Previous ACP process is still live or cannot be identified')
    return checkpoint


def park_unknown(conn):
    """Veto every previously admitted attempt before native automatic reclaim can run."""
    from hermes_cli import kanban_db as kb
    from hermes_cli.kanban_db_dispatch import _worker_alive
    for task in kb.list_tasks(conn, status='running'):
        path = root_home() / 'runtime' / 'assistant-team-admissions' / (task.id + '.json')
        if not path.exists():
            continue
        receipt = json.loads(path.read_text())
        if receipt.get('nativeRunId') != task.current_run_id or not _worker_alive(receipt.get('pid'), conn.execute('SELECT worker_started_at FROM tasks WHERE id = ?', (task.id,)).fetchone()[0]):
            kb.block_task(conn, task.id, kind='needs_input', reason='Unknown admitted ACP outcome. Inspect receipts and artifacts before resuming side effects.', expected_run_id=task.current_run_id)


