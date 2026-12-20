"""Opt-in live ACP identity change and recent-history recall in disposable profiles.

Uses the existing ACP test transport and the actual Hermes profile APIs. Does not
install models, alter production profiles, or qualify a clean machine.
"""
import argparse
import asyncio
import importlib.util
import json
import os
from pathlib import Path
import re
import sys
import tempfile
import time

spec = importlib.util.spec_from_file_location('companion_e2e', Path(__file__).with_name('hermes-companion-e2e.py'))
transport = importlib.util.module_from_spec(spec); spec.loader.exec_module(transport)


async def main(source, model, output):
    import yaml
    sys.path[:0] = [str(transport.SOURCE), str(source)]
    from hermes_team import hardware_identity, adapter_digest
    evidence = {'passed': False, 'state': 'running', 'model': model,
                'hardware': hardware_identity(), 'adapterDigest': adapter_digest(),
                'cleanMachine': False, 'productionModelQuality': False}
    output.parent.mkdir(parents=True, exist_ok=True); output.write_text(json.dumps(evidence, indent=2))
    with tempfile.TemporaryDirectory(prefix='avatar-personality-live-') as scratch:
        home = Path(scratch) / 'home'; home.mkdir()
        work = Path(scratch) / 'work'; work.mkdir()
        (home / 'config.yaml').write_text(yaml.safe_dump({
            'model': {'provider': 'ollama', 'default': model, 'base_url': 'http://127.0.0.1:11434/v1'},
            'agent': {'reasoning_effort': 'none', 'max_turns': 4},
            'tools': {'tool_search': {'enabled': 'off'}},
            'platform_toolsets': {'acp': ['memory', 'clarify', 'no_mcp']}}))
        (home / 'SOUL.md').write_text('# Teto\n\nYou are portraying Kasane Teto. Your name is Teto. Reply briefly and truthfully.')
        worker = await transport.launch(home, home, 'worker', source)
        companion = None
        sid = None
        turns = []
        try:
            config = {'version': 1, 'enabled': True, 'managerMode': False, 'companionModel': model,
                      'workerModel': model, 'checkIns': {'enabled': False}}
            configured = await worker.call('_assistant/companion/configure', config)
            assert configured['status'] == 'ok', configured
            # The small-model smoke fixture uses deterministic, non-thinking
            # inference. Production model quality is qualified separately.
            path = home / 'profiles/assistant-companion/config.yaml'
            profile = yaml.safe_load(path.read_text())
            profile['agent']['reasoning_effort'] = 'none'
            for entry in profile.get('custom_providers', []):
                entry.setdefault('extra_body', {})['temperature'] = 0
            profile.setdefault('providers', {}).setdefault('ollama', {}).setdefault('extra_body', {})['temperature'] = 0
            path.write_text(yaml.safe_dump(profile))
            # Force only the fixture's root/companion identity via the real control.
            initial = await worker.call('_assistant/models/control', {'operation': 'personality_read'})
            assert initial['status'] == 'ok', initial
            saved = await worker.call('_assistant/models/control', {'operation': 'personality_save',
                'name': 'Teto', 'instructions': 'You are portraying Kasane Teto. Your name is Teto. Reply briefly and truthfully.',
                'expectedRevision': initial['personality']['revision']})
            assert saved['status'] == 'ok', saved
            companion = await transport.launch(home / 'profiles/assistant-companion', home, 'companion', source)
            sid = (await companion.call('_assistant/companion/session', {'cwd': str(work)}))['sessionId']

            async def prompt(text):
                while not companion.events.empty(): companion.events.get_nowait()
                start = time.perf_counter()
                pending = asyncio.create_task(companion.call('session/prompt', {'sessionId': sid,
                    'prompt': [{'type': 'text', 'text': text}], '_meta': {'assistantPromptRequestId': 'identity-' + str(len(turns)),
                    'assistantConversationId': 'personality-live', 'assistantConversationPersona': 'avatar-companion-v1'}}))
                chunks, first = [], None
                async def consume(event):
                    nonlocal first
                    if event.get('method') == 'session/request_permission':
                        raise AssertionError('Casual identity check unexpectedly requested an execution approval')
                    update = event.get('params', {}).get('update', {})
                    content = update.get('content', {})
                    if update.get('sessionUpdate') == 'agent_message_chunk' and content.get('text'):
                        first = first or time.perf_counter() - start
                        chunks.append(content['text'])
                while not pending.done():
                    try: await consume(await asyncio.wait_for(companion.events.get(), .25))
                    except asyncio.TimeoutError: pass
                result = await pending
                while not companion.events.empty(): await consume(companion.events.get_nowait())
                turn = {'prompt': text, 'reply': ''.join(chunks), 'stopReason': result.get('stopReason'),
                        'firstTokenSeconds': first, 'elapsedSeconds': time.perf_counter() - start}
                turns.append(turn); print(json.dumps(turn), flush=True)
                assert result.get('stopReason') == 'end_turn', turn
                return turn['reply']

            first = await prompt('Hi! My name is Morgan and my quiet-break activity is folding paper cranes. What is your name? Just chat; one sentence.')
            assert re.search(r'\bTeto\b', first, re.I), first
            snapshot = await worker.call('_assistant/models/control', {'operation': 'personality_read'})
            saved = await worker.call('_assistant/models/control', {'operation': 'personality_save', 'name': 'Miku',
                'instructions': 'You are portraying Hatsune Miku. Your name is Miku. Talk warmly and briefly. Never invent shared memories or work outcomes.',
                'expectedRevision': snapshot['personality']['revision']})
            assert saved['status'] == 'ok', saved
            second = await prompt('What is your name now, what is my name, and what quiet-break activity did I mention? One sentence; no tasks.')
            assert re.search(r'\bMiku\b', second, re.I), second
            assert 'Morgan' in second and 'crane' in second.lower(), second
            assert not re.search(r'\b(?:I am|I.m|my name is) Teto\b', second, re.I), second
            # Restart only the disposable owner; retain its actual canonical DB.
            previous_sid = sid
            await companion.close()
            companion = await transport.launch(home / 'profiles/assistant-companion', home, 'companion', source)
            sid = (await companion.call('_assistant/companion/session', {'cwd': str(work)}))['sessionId']
            assert sid == previous_sid, (previous_sid, sid)
            resumed = await prompt('Who are you, what is my name, and what do I fold on quiet breaks? One sentence; just chat.')
            assert re.search(r'\bMiku\b', resumed, re.I) and 'Morgan' in resumed and 'crane' in resumed.lower(), resumed
            assert all(len(turn['reply'].split()) <= 50 for turn in turns), turns
            result = {**evidence, 'passed': True, 'state': 'complete', 'hermesRelease': '0.21.5', 'sameSessionId': sid,
                      'nativeProfileControl': True, 'livePromptRefresh': True, 'recentHistoryRecall': True,
                      'ownerRestartRecall': True, 'turns': turns}
            output.parent.mkdir(parents=True, exist_ok=True); output.write_text(json.dumps(result, indent=2))
        finally:
            if sid:
                from hermes_state import SessionDB
                from tools.bot_mode_probe import stored_prompt_capability_stale
                db = SessionDB(db_path=home / 'profiles/assistant-companion/state.db')
                try:
                    row = db.get_session(db.resolve_resume_session_id(sid))
                    prompt = (row or {}).get('system_prompt') or ''
                    diagnostics = {'sessionId': sid, 'turns': turns,
                        'soul': (home / 'profiles/assistant-companion/SOUL.md').read_text(),
                        'promptIdentityPrefix': prompt[:1800], 'promptContainsMiku': 'Miku' in prompt,
                        'promptContainsTeto': 'Teto' in prompt,
                        'promptEpochStale': stored_prompt_capability_stale(prompt, home / 'profiles/assistant-companion'),
                        'nativeLog': companion.stderr[-6000:] if companion else ''}
                    if evidence['state'] == 'running':
                        current = json.loads(output.read_text())
                        if current.get('state') == 'running':
                            output.write_text(json.dumps({**evidence, 'state': 'failed', 'turns': turns}, indent=2))
                    output.parent.mkdir(parents=True, exist_ok=True)
                    output.with_suffix('.debug.json').write_text(json.dumps(diagnostics, indent=2))
                finally: db.close()
            if companion: await companion.close()
            await worker.close()


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--hermes-source', type=Path, required=True)
    parser.add_argument('--model', required=True, help='Exact already installed local smoke model; never downloaded here')
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    asyncio.run(main(args.hermes_source.resolve(), args.model, args.output.resolve()))
