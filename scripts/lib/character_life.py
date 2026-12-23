"""Reads what Avatar did on its own from a real install. Opens everything read-only and
returns counts and topics only: no conversation text leaves this module."""
import json
from pathlib import Path
import re
import sqlite3

import character_bench as score


def rows(path, query, args=()):
    # mode=ro, never immutable: the app may be writing.
    db = sqlite3.connect(f'file:{Path(path).as_posix()}?mode=ro', uri=True, timeout=5)
    try:
        return db.execute(query, args).fetchall()
    finally:
        db.close()


def unwrapped(name, arguments):
    """Hermes reaches tools it did not list up front through its own `tool_call`; name the real ones."""
    if name == 'tool_call':
        try:
            inner = json.loads(arguments)
            listed = inner.get('calls') or inner
            return [{'name': call['name'], 'arguments': call['arguments'] if isinstance(call.get('arguments'), str)
                     else json.dumps(call.get('arguments') or {}, ensure_ascii=False)} for call in (listed if isinstance(listed, list) else [listed])]
        except (ValueError, KeyError, TypeError, AttributeError):
            pass
    return [{'name': name, 'arguments': arguments}]


def tool_calls(database, sources=('cron',)):
    """[{session, startedMs, seconds, calls: [{name, arguments, result}]}], oldest first."""
    marks = ','.join('?' * len(sources))
    runs = []
    for session, started, ended in rows(database, f'select id, started_at, ended_at from sessions where source in ({marks}) '
                                        'order by started_at', sources):
        calls, waiting = [], {}
        for role, raw, call_id, name, content in rows(database, 'select role, tool_calls, tool_call_id, tool_name, content from messages '
                                                      'where session_id = ? order by id', (session,)):
            if role == 'assistant' and raw:
                for call in json.loads(raw):
                    function = call.get('function') or {}
                    entries = unwrapped(function.get('name') or call.get('name'), function.get('arguments') or '')
                    calls += entries
                    waiting[call.get('id')] = entries
            elif role == 'tool' and call_id in waiting:
                for entry in waiting[call_id]:
                    entry['result'] = content or ''
        runs.append({'session': session, 'startedMs': int(started * 1000), 'calls': calls,
                     'seconds': round(ended - started) if ended else None})
    return runs


def recorded(call):
    """The discovery a call saved, or None when it was refused."""
    if call['name'] != 'avatar_discovery_record' or '"recorded"' not in str(call['result']):
        return None
    try:
        found = json.loads(call['arguments'])
    except ValueError:
        return None
    # Avatar has the last word on sharing. Runs from before that rule report only what the model asked for.
    said = re.search(r'"worthSharing":\s*(true|false)', str(call['result']))
    return {**found, 'worthSharing': said[1] == 'true'} if said else found


def live(data):
    """Scores for a real app-data folder."""
    data = Path(data)
    mind = json.loads((data / 'avatar-mind.json').read_text(encoding='utf-8'))
    profiles = data / 'hermes' / 'home' / 'profiles'
    curious = tool_calls(profiles / 'curiosity' / 'state.db')
    personal = tool_calls(profiles / 'personality' / 'state.db')
    activities, finds, repeats = [], [], 0
    for run in curious:
        found = [entry for entry in map(recorded, run['calls']) if entry]
        finds += found
        repeats += sum(call['name'] == 'avatar_discovery_record' for call in run['calls']) - len(found)
        activities.append({'atMs': run['startedMs'], 'kind': 'read', 'finished': bool(found),
                           'topic': found[0]['topic'] if found else ''})
    hours = (max(a['atMs'] for a in activities) - min(a['atMs'] for a in activities)) / score.HOUR_MS if len(activities) > 1 else 0
    # Traits only move when the person accepts a suggestion, and those keep their date.
    moved = [s for s in mind['suggestions'] if s['kind'] == 'trait' and s['status'] == 'accepted']
    history = [{'atMs': 0, 'traits': mind['traits']}, {'atMs': 1, 'traits': mind['traits']}] if not moved else []
    seconds = sorted(run['seconds'] for run in curious if run['seconds'] is not None)
    used = {}
    for run in curious + personal:
        for call in run['calls']:
            used[call['name']] = used.get(call['name'], 0) + 1
    return {
        'sections': {'Real choices': score.choices(activities),
                     'Same someone': score.same_someone([], history)[1:],
                     'Worth it': score.worth_it(len(finds), sum(f.get('worthSharing') is True for f in finds), 0, hours)},
        'facts': {'curiosityRuns': len(curious), 'personalityRuns': len(personal), 'daysCovered': round(hours / 24, 1),
                  'medianRunSeconds': seconds[len(seconds) // 2] if seconds else None, 'refusedRecords': repeats, 'toolsUsed': used,
                  'topics': [f['topic'] for f in finds], 'learned': len(mind['learned']),
                  'waitingForThePerson': sum(s['status'] == 'pending' for s in mind['suggestions'])},
    }
