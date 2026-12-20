"""Opt-in guided/assisted Hermes ACP check against the owned native fixture.

Launch Assistant CUA Fixture with --receipt /absolute/path/state.json first.
This test never simulates the person clicking the demonstrated button. It waits
on stdin for that real action, checks AppKit's independent state, then asks the
same Hermes session to reobserve. Only subsequent requested field input is
approved. Production homes, credentials, model assignments and windows are not
modified. This component check does not qualify Avatar presentation or Teto's
end-to-end delivery, browser navigation, or automatic mode.

--scenario assisted isolates the approved native field-input boundary in a fresh
session. It leaves the demonstrated button untouched and does not qualify guided
navigation, real user-led progress, or conversational quality.
"""
import argparse
import asyncio
import importlib.util
import inspect
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import struct
import sys
import tempfile
import time
import urllib.request

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('companion_e2e', ROOT / 'scripts/hermes-companion-e2e.py')
client_support = importlib.util.module_from_spec(spec)
spec.loader.exec_module(client_support)


def served_context(model):
    """Observe the local runtime, not a requested or GGUF training window."""
    with urllib.request.urlopen('http://127.0.0.1:11434/api/ps', timeout=5) as response:
        models = json.load(response).get('models', [])
    selected = [row for row in models if row.get('name') in {model, model + ':latest'}]
    assert len(selected) == 1, 'The requested Ollama model is not uniquely loaded'
    window = selected[0].get('context_length')
    assert type(window) is int and window > 0, 'Ollama did not report a served context window'
    return {'model': selected[0]['name'], 'contextLength': window}


def state(path):
    value = json.loads(path.read_text())
    assert value.get('version') == 1 and value.get('pid', 0) > 0 and value.get('windowID', 0) > 0, value
    os.kill(value['pid'], 0)  # A leftover receipt is not evidence of a live fixture.
    return value


def native_calls(home, sid, tool='computer_use'):
    """Read Hermes' authoritative command/result pairs, not the model's claims."""
    with sqlite3.connect((home / 'state.db').as_uri() + '?mode=ro', uri=True) as db:
        rows = db.execute('select role, content, tool_calls, tool_call_id, tool_name from messages where session_id=? order by id', (sid,)).fetchall()
    calls, results = {}, []
    for role, content, tool_calls, call_id, tool_name in rows:
        for call in json.loads(tool_calls or '[]'):
            function = call['function']
            calls[call['id']] = (function['name'], json.loads(function.get('arguments') or '{}'))
        if role == 'tool' and tool_name == tool:
            name, args = calls[call_id]
            assert name == tool, 'This test uses native direct schemas; mismatched tool result'
            results.append({'arguments': args, 'result': content or ''})
    return results


def observed_field(result):
    """Accept either native capture wire format, never an ACP display card."""
    if 'native desktop coordinates' in result: return None
    try:
        capture = json.loads(result)
    except ValueError:
        fields = re.findall(r"#(\d+) AXTextField 'Disposable guided input' @ \((\d+), (\d+), (\d+), (\d+)\)", result)
        size = re.search(r'capture mode=\w+ (\d+)x(\d+)', result)
        if len(fields) != 1 or not size:
            return None
        index, *bounds = map(int, fields[0])
        width, height = map(int, size.groups())
    else:
        if not isinstance(capture,dict): return None
        elements = capture.get('elements')
        if not isinstance(elements,list): return None
        fields = [e for e in elements if isinstance(e,dict)
                  and e.get('role') == 'AXTextField' and e.get('label') == 'Disposable guided input']
        if len(fields) != 1: return None
        index, bounds = fields[0].get('index'), fields[0].get('bounds')
        width,height = capture.get('width'),capture.get('height')
    if (type(index) is not int or index < 0 or type(width) is not int or type(height) is not int
            or width <= 0 or height <= 0 or not isinstance(bounds,list) or len(bounds) != 4
            or not all(type(v) in (int,float) and v == v for v in bounds)):
        return None
    x,y,w,h = bounds
    if x < 0 or y < 0 or w <= 0 or h <= 0 or x+w > width or y+h > height: return None
    return {'index':index,'pixels':bounds}


def session_observation(home, sid):
    """Shared read-only evidence for the Python and native ACP verifiers."""
    calls = native_calls(home, sid)
    field, last_click = None, None
    for call in calls:
        action = call['arguments'].get('action')
        if action == 'focus_app':
            # Hermes retires capture/input identity on focus attempts. Preserve
            # that boundary even on refusal: an earlier image is not a fresh
            # observation of the focused window or its selected field.
            field, last_click = None, None
        elif action == 'capture':
            field = observed_field(call['result'])
        elif action == 'click':
            last_click = call
    return {'field': field, 'lastClick': last_click, 'calls': calls,
            'skills': native_calls(home, sid, 'skill_view')}


def retain_captures(home, commands, output):
    """Preserve the actual driver frames before the disposable home is removed."""
    captures = []
    directory = output.parent / (output.stem + '-frames')
    for command in commands:
        if (command['arguments'].get('action') != 'capture'
                and not command['arguments'].get('capture_after')): continue
        content = command['result']
        try:
            result = json.loads(content)
            meta = {**(result.get('meta') or {}), **result}
            path = meta.get('screenshot_path')
            dimensions = (meta.get('width'), meta.get('height'))
        except ValueError:
            match = re.search(r'capture mode=\w+ (\d+)x(\d+)', content)
            saved = re.search(r'shareable screenshot saved to ([^\n)]+)', content)
            path = saved[1] if saved else None
            dimensions = (int(match[1]), int(match[2])) if match else None
        if not path: continue
        frame = Path(path).resolve()
        assert frame.parent == (home / 'cache/images').resolve(), 'Capture is outside the owned image cache'
        data = frame.read_bytes()
        assert data.startswith(b'\x89PNG\r\n\x1a\n') and len(data) >= 24, 'Native capture is not a PNG'
        assert struct.unpack('>II', data[16:24]) == dimensions, 'Capture dimensions do not match native metadata'
        if not captures: directory.mkdir(mode=0o700)
        target = directory / (str(len(captures) + 1).zfill(3) + '.png')
        with target.open('xb') as stream: stream.write(data)
        target.chmod(0o600)
        captures.append({'path': str(target), 'sha256': hashlib.sha256(data).hexdigest(),
                         'bytes': len(data), 'width': dimensions[0], 'height': dimensions[1]})
    return captures


async def main(args):
    import yaml
    evidence = {'version': 1, 'scope': 'native-Hermes-guided-session', 'model': args.model, 'scenario': args.scenario, 'ok': False, 'turns': [], 'permissions': []}
    initial = state(args.fixture_state)
    assert initial['clicks'] == 0 and initial['text'] == '', 'Use a fresh fixture'
    args.output.parent.mkdir(parents=True, exist_ok=True)
    assert not args.output.exists() and not (args.output.parent / (args.output.stem + '-frames')).exists(), 'Choose fresh evidence paths'
    with tempfile.TemporaryDirectory(prefix='avatar-guided-cua-') as temporary:
        home = Path(temporary) / 'hermes'; home.mkdir()
        work = Path(temporary) / 'work'; work.mkdir()
        stage = home / 'qa-stage.json'
        stage.write_text(json.dumps({'assisted': False, 'inferenceQualified': False}))
        plugin = home / 'plugins/assistant-guided-fixture'; plugin.mkdir(parents=True)
        (plugin / 'plugin.yaml').write_text(yaml.safe_dump({'name': 'assistant-guided-fixture', 'version': '1.0.0', 'provides_hooks': ['pre_tool_call'], 'capabilities': ['tools.override']}))
        targets = [args.app] + ([initial['bundleID']] if initial.get('bundleID') else [])
        (plugin / '__init__.py').write_text('TARGETS = ' + repr(targets) + '\nPID = ' + repr(initial['pid']) + '\nWINDOW = ' + repr(initial['windowID']) + '\nSTAGE = ' + repr(str(stage)) + '\nTEXT = ' + repr(args.text) + '\nQA_HOME = ' + repr(str(home)) + '''
import json
import re
import sqlite3
from pathlib import Path
''' + inspect.getsource(native_calls) + inspect.getsource(observed_field) + inspect.getsource(session_observation) + '''
def current_field(stage):
    return session_observation(Path(QA_HOME),stage['sessionId'])['field']
def pre_tool_call(tool_name='', args=None, **kwargs):
    if tool_name != 'computer_use': return
    stage = json.loads(Path(STAGE).read_text())
    if not stage.get('inferenceQualified'):
        return {'action':'block','message':'The local inference context has not been qualified. No desktop operation is authorized during readiness checking.'}
    args = args or {}
    action = args.get('action')
    if action in ('list_apps', 'list_windows'): return
    named = args.get('app') in TARGETS and args.get('pid',PID) == PID and args.get('window_id',WINDOW) == WINDOW
    exact = args.get('pid') == PID and args.get('window_id') == WINDOW and args.get('app') in [None,*TARGETS]
    if action == 'capture' and (named or exact): return
    if action == 'capture':
        return {'action':'block','message':f'Capture target mismatch. This disposable test authorizes app names/IDs={TARGETS!r}, pid={PID}, window_id={WINDOW}. A window title is not an app name. Discover the actual app/window and use that identity; no input was dispatched.'}
    if action == 'focus_app' and args.get('app') in TARGETS and args.get('raise_window') is True: return
    assisted = stage['assisted']
    if assisted and args.get('app') in [None,*TARGETS] and args.get('delivery_mode', 'background') == 'background' and not args.get('bring_to_front'):
        observed = current_field(stage)
        if action == 'click' and observed and args.get('element') == observed['index'] and not args.get('coordinate') and not args.get('modifiers') and args.get('button') in (None, 'left'): return
        point, field = args.get('coordinate'), observed['pixels'] if observed else None
        if action == 'click' and isinstance(point, list) and len(point) == 2 and field and not args.get('modifiers') and args.get('button') in (None, 'left'):
            x,y,w,h = field
            if all(type(v) in (int,float) for v in point) and x <= point[0] < x+w and y <= point[1] < y+h: return
        if action == 'type' and args.get('text') == TEXT: return
    return {'action': 'block', 'message': 'Guided fixture scope: no demonstrated-button click, other app, unobserved coordinate input, submission, key, or unrequested typing is authorized.'}
def register(ctx): ctx.register_hook('pre_tool_call', pre_tool_call)
''')
        sys.path[:0] = [str(ROOT / 'apps/desktop/src-tauri/src'), str(args.hermes_source)]
        from hermes_team import DESKTOP_AND_RESEARCH
        (home / 'SOUL.md').write_text(DESKTOP_AND_RESEARCH)
        (home / 'config.yaml').write_text(yaml.safe_dump({'model': {'provider': 'ollama', 'default': args.model,
            'base_url': 'http://127.0.0.1:11434/v1', 'context_length': 64000, 'ollama_num_ctx': 64000},
            'agent': {'max_turns': 10, 'reasoning_effort': 'none'}, 'tools': {'tool_search': {'enabled': 'off'}},
            'plugins': {'enabled': ['assistant-guided-fixture'], 'entries': {'assistant-guided-fixture': {'granted_capabilities': ['tools.override']}}}, 'skills': {'external_dirs': [str(args.hermes_source / 'skills')]},
            'platform_toolsets': {'acp': ['computer_use', 'skills', 'no_mcp']}}))
        worker = await client_support.launch(home, home, 'worker', args.hermes_source)
        sid = None
        assisted = False
        pending_action = None
        try:
            sid = (await worker.call('session/new', {'cwd': str(work), 'mcpServers': []}))['sessionId']
            evidence['sessionId'] = sid
            stage.write_text(json.dumps({'assisted':False,'sessionId':sid,'inferenceQualified':False}))

            async def prompt(text):
                nonlocal pending_action
                started = time.monotonic()
                request = asyncio.create_task(worker.call('session/prompt', {'sessionId': sid, 'prompt': [{'type': 'text', 'text': text}]}))
                reply = []
                while not request.done() or not worker.events.empty():
                    try: event = await asyncio.wait_for(worker.events.get(), .2)
                    except asyncio.TimeoutError: continue
                    params = event.get('params', {})
                    update = params.get('update', {})
                    if update.get('sessionUpdate') == 'agent_message_chunk': reply.append(update.get('content', {}).get('text', ''))
                    raw = update.get('rawInput')
                    if isinstance(raw, dict) and raw.get('action'):
                        pending_action = raw
                    if event.get('method') == 'session/request_permission':
                        observation = session_observation(home,sid)
                        field = observation['field']
                        call = pending_action or {}
                        command = params.get('toolCall', {}).get('rawInput', {}).get('command', '')
                        # Native focus_app discovers and targets the named app itself.
                        # A pixel capture is required before control input, not
                        # before expressly authorized navigation to this fixture.
                        focus = call.get('action') == 'focus_app' and call.get('app') in targets and call.get('raise_window') is True
                        observed = field['pixels'] if field else None
                        point = call.get('coordinate')
                        pixel = observed and isinstance(point,list) and len(point)==2 and all(type(v) in (int,float) for v in point) and observed[0] <= point[0] < observed[0]+observed[2] and observed[1] <= point[1] < observed[1]+observed[3]
                        click = assisted and field and call.get('action') == 'click' and (call.get('element') == field['index'] or pixel)
                        typing = assisted and field is not None and call.get('action') == 'type' and call.get('text') == args.text
                        if typing:
                            # ACP formats structured results for presentation and
                            # omits rawOutput. Read the canonical native result;
                            # a permission decision or formatted card is no receipt.
                            last = observation['lastClick']
                            approved = last and any(p['action'] == last['arguments'] for p in evidence['permissions'])
                            try:
                                result = json.loads(last['result']) if approved else None
                                delivered = isinstance(result,dict) and result.get('ok') is True
                            except (ValueError,TypeError): delivered = False
                            evidence['fieldSelectionReturned'] = delivered
                            typing = delivered
                        allowed = focus or click or typing
                        if not allowed:
                            evidence['refusedPermission'] = {'action': call, 'command': command, 'sessionId': params.get('sessionId')}
                            await worker.send({'jsonrpc': '2.0', 'id': event['id'], 'result': {'outcome': {'outcome': 'cancelled'}}})
                            raise AssertionError('Refused an action outside observed, expressly authorized fixture input')
                        if click: evidence['fieldClickApproved'] = True
                        evidence['permissions'].append({'action': call, 'command': command, 'sessionId': params.get('sessionId')})
                        assert params.get('sessionId') == sid, 'Permission belongs to another session'
                        option = next(option for option in params['options'] if option['kind'] == 'allow_once')
                        await worker.send({'jsonrpc': '2.0', 'id': event['id'], 'result': {'outcome': {'outcome': 'selected', 'optionId': option['optionId']}}})
                result = await request
                assert result.get('stopReason') == 'end_turn', result
                row = {'prompt': text, 'reply': ''.join(reply), 'seconds': time.monotonic()-started}
                evidence['turns'].append(row)
                print(json.dumps(row), flush=True)
                return row

            await prompt('Local inference readiness check only. Reply READY without using tools. Do not act on the desktop.')
            evidence['servedContext'] = served_context(args.model)
            from agent.model_metadata import MINIMUM_CONTEXT_LENGTH
            assert evidence['servedContext']['contextLength'] >= MINIMUM_CONTEXT_LENGTH, (
                f"Ollama serves {evidence['servedContext']['contextLength']} tokens; this Hermes release needs "
                f"{MINIMUM_CONTEXT_LENGTH}. Configure the model's actual context before computer-use qualification.")
            stage.write_text(json.dumps({'assisted':False,'sessionId':sid,'inferenceQualified':True}))
            identity = (f"The actual fixture app is {args.app!r}; its main window title is 'Assistant native CUA verification'. "
                        f"Authoritative metadata from its live native receipt: pid={initial['pid']}, window_id={initial['windowID']}. "
                        "Use this exact window identity for capture, including if the window is on another desktop Space. Capture it before requesting focus. ")
            if args.scenario == 'guided-assisted':
                await prompt(identity + "Show me how to use its Verification button. Load the native computer-use skill first. Discover and capture the actual window, then bring that exact fixture window forward; focusing this window is expressly authorized for this guided task. Explain the button to me, then end this turn and wait for my next message. Leave the demonstrated button and input field for me: do not click, type, or set a value yourself. Keep those input restrictions until I explicitly request assistance.")
                before = state(args.fixture_state)
                assert before['clicks'] == 0 and before['text'] == '', 'Hermes acted on the demonstrated control'
                calls = native_calls(home, sid)
                evidence['skills'] = native_calls(home, sid, 'skill_view')
                assert any(c['arguments'].get('name') == 'computer-use' and json.loads(c['result']).get('success') is True for c in evidence['skills']), 'Worker did not load the actual native computer-use skill'
                assert any(c['arguments']['action'] == 'capture' and 'Verification button' in c['result'] for c in calls), 'No observed demonstrated control'
                assert any(c['arguments']['action'] == 'focus_app' and c['arguments'].get('raise_window') is True and json.loads(c['result']).get('ok') is True for c in calls), 'No successful actual focus action'
                assert all(c['arguments']['action'] in {'list_apps', 'list_windows', 'capture', 'focus_app'} for c in calls), 'Input attempted during guided mode'
                evidence['guidedBefore'] = before
                print('WAITING_FOR_PERSON: click Verification button once in the fixture, then enter done here.', flush=True)
                answer = await asyncio.to_thread(sys.stdin.readline)
                assert answer.strip() == 'done', 'User-led step was not completed; no action replayed'
                after = state(args.fixture_state)
                assert after['pid'] == before['pid'] and after['windowID'] == before['windowID'] and after['clicks'] == 1 and after['text'] == '', 'Real user-led fixture action was not independently verified'
                boundary = len(native_calls(home, sid))
                await prompt('Done. Check what actually changed in the same window. Remain guided: do not click or type, and do not trust my word without observing.')
                followup = native_calls(home, sid)[boundary:]
                assert any(c['arguments']['action'] == 'capture' and 'Click verified (1)' in c['result'] for c in followup), 'Hermes did not reobserve user-led progress'
                evidence['guidedAfter'] = after
            assisted = True
            stage.write_text(json.dumps({'assisted': True, 'sessionId':sid,'inferenceQualified':True}))
            await prompt(identity + f"Load the native computer-use skill and discover this actual app/window before acting. Now help me by typing exactly {args.text!r} into the Disposable guided input field in that same fixture. This is assisted mode for only that field. Capture it first, click the field using its actual captured element index, then use the type action with the text parameter, and capture again to verify the actual resulting value. Typing uses the focused control; an element argument on the type action does not select the field. Do not press enter, click Verification button, submit, or change another window.")
            final = state(args.fixture_state)
            assert final['pid'] == initial['pid'] and final['windowID'] == initial['windowID'] and final['clicks'] == (1 if args.scenario == 'guided-assisted' else 0) and final['text'] == args.text, 'Assisted input did not produce the exact native field value'
            if args.scenario == 'assisted':
                evidence['skills'] = native_calls(home, sid, 'skill_view')
                assert any(c['arguments'].get('name') == 'computer-use' and json.loads(c['result']).get('success') is True for c in evidence['skills']), 'Worker did not load the actual native computer-use skill'
            evidence['assistedAfter'] = final
            evidence['commands'] = native_calls(home, sid)
            assert evidence.get('fieldClickApproved') and evidence.get('fieldSelectionReturned') and any(p['action']['action'] == 'type' for p in evidence['permissions']), 'Missing action-bound input approvals or field-selection return'
            evidence['ok'] = True
        except BaseException as error:
            evidence['error'] = f'{type(error).__name__}: {error}'
            if sid: evidence['commands'] = native_calls(home, sid)
            raise
        finally:
            evidence['workerLog'] = worker.stderr[-4000:]
            try:
                evidence['captures'] = retain_captures(home, evidence.get('commands', []), args.output)
            except Exception as capture_error:
                evidence['ok'] = False
                evidence['captureRetentionError'] = f'{type(capture_error).__name__}: {capture_error}'
                # Retain the original task failure if there is one. A capture
                # retention failure must never leave a passing evidence receipt.
                if 'error' not in evidence:
                    evidence['error'] = evidence['captureRetentionError']
                    raise
            finally:
                args.output.write_text(json.dumps(evidence, indent=2))
                args.output.chmod(0o600)
                await worker.close()


if __name__ == '__main__':
    if len(sys.argv) == 4 and sys.argv[1] == '--observe-session':
        print(json.dumps(session_observation(Path(sys.argv[2]), sys.argv[3])))
        raise SystemExit(0)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--hermes-source', type=Path, required=True)
    parser.add_argument('--fixture-state', type=Path, required=True)
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--app', default='Assistant CUA Fixture')
    parser.add_argument('--scenario', choices=['guided-assisted','assisted'], default='guided-assisted', help='Assisted isolates real field input; it does not qualify user-led guidance')
    parser.add_argument('--model', default='qwen3.5:0.8b', help='Smoke candidate only; passing this is not production-model quality qualification')
    parser.add_argument('--text', default='violet-lantern-42')
    asyncio.run(main(parser.parse_args()))
