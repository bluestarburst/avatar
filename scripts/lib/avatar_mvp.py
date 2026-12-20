"""Behavioral scenarios at the existing real Teto -> Hermes ACP boundary.

Fixtures are inputs only. Receipts, tool results, artifacts, and replies must
come from the running agents. This does not qualify account-backed calendars.
"""
import asyncio
from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path
import re
import shlex
import shutil
import sqlite3
import time
import urllib.request

MEASUREMENT_FACTS = '# Moss Lantern measurements\n\nFinite values: 1, -2, 7. Non-finite values are excluded. An empty finite set has no mean. These are fixture observations, not a population sample.\n'
MEASUREMENT_REQUEST = 'Analyze the Moss Lantern measurements in facts.md in the project folder. Independently calculate the mean and median of its finite values using tools, explain how non-finite and empty inputs are handled, and discuss the limitations of the supplied observations. Verify the handling by executing the same calculation on four inputs: sample [1, -2, 7]; mixed [1, NaN, -2, Infinity, 7, -Infinity]; empty []; and all_non_finite [NaN, Infinity, -Infinity]. Print one JSON object of the actual results keyed by sample, mixed, empty, and all_non_finite, each containing mean and median; use null for undefined statistics. Save a useful Markdown report to .assistant-reports/findings.md and read it back to verify it. Include the source facts.md and the verification evidence. No outside research or other deliverables are needed. Give me one brief sentence with the overall finding; keep the detailed findings in the report.'


def scenario_file_allowed(scenario, work, artifact_name, path):
    """Scope the live fixture's native edit approvals and retained file evidence."""
    if not path:
        return False
    candidate = work / path
    target = candidate.resolve()
    return (not candidate.is_symlink() and target.is_relative_to(work.resolve())
            and (target == (work / artifact_name).resolve()
                 or scenario == 'markdown-report' and target.suffix == '.py'))


def verify_measurement_report(artifact, results):
    """Shared outcome oracle; agent prose cannot stand in for executed arithmetic."""
    text = artifact.read_text()
    assert text.startswith('#') and len(text.split()) >= 60, 'Missing useful Markdown findings'
    assert 'facts.md' in text and re.search(r'mean[^\n]{0,80}\b2\b', text, re.I) and re.search(r'median[^\n]{0,80}\b1\b', text, re.I), 'Report lacks independently correct findings and source'
    assert re.search(r'non.finite', text, re.I) and re.search(r'empty', text, re.I) and re.search(r'limitation|sample|population', text, re.I), 'Report omits interpretation or limitations'
    calculations = []; edge_cases = []
    expected_cases = {'sample': {'mean': 2, 'median': 1}, 'mixed': {'mean': 2, 'median': 1},
        'empty': {'mean': None, 'median': None}, 'all_non_finite': {'mean': None, 'median': None}}
    arithmetic = r'statistics\.(?:mean|median)|np\.(?:mean|median)|numpy|sum\s*\(|sorted\s*\('
    for index, result in enumerate(results):
        if result['tool'] not in {'terminal', 'execute_code'}: continue
        try: outcome = json.loads(result['result'])
        except (ValueError, TypeError): continue
        if not isinstance(outcome, dict) or outcome.get('error'): continue
        if result['tool'] == 'terminal' and outcome.get('exit_code') != 0: continue
        if result['tool'] == 'execute_code' and (outcome.get('status') != 'success' or outcome.get('exit_code', 0) != 0): continue
        calculation_source = json.dumps(result['arguments'])
        if result['tool'] == 'terminal' and not re.search(arithmetic, calculation_source):
            # A saved script is a valid native execution path. Correlate its
            # successful, byte-verified write before this execution; neither
            # a filename in prose nor a later write proves which code ran.
            try: argv = shlex.split(result['arguments'].get('command', ''))
            except ValueError: argv = []
            if len(argv) == 2 and re.fullmatch(r'python(?:[0-9]+(?:\.[0-9]+)*)?', Path(argv[0]).name) and Path(argv[1]).suffix == '.py':
                workspace = artifact.resolve().parent.parent
                script = (workspace / argv[1]).resolve()
                if script.is_relative_to(workspace):
                    for earlier in reversed(results[:index]):
                        if earlier['tool'] != 'write_file': continue
                        try: write = json.loads(earlier['result'])
                        except (ValueError, TypeError): continue
                        program = earlier['arguments'].get('content')
                        if (isinstance(write, dict) and write.get('verified') is True and not write.get('error')
                                and isinstance(program, str) and write.get('bytes_written') == len(program.encode())
                                and isinstance(write.get('resolved_path'), str) and Path(write['resolved_path']).resolve() == script):
                            calculation_source = program
                            break
        if (re.search(arithmetic, calculation_source)
                and re.search(r'\b2(?:\.0)?\b', outcome.get('output', '')) and re.search(r'\b1(?:\.0)?\b', outcome.get('output', ''))):
            calculations.append(result)
            output = outcome.get('output', '')
            # A real runner may surround pretty-printed JSON with headings.
            # Decode complete objects; do not require a one-line serialization.
            decoder = json.JSONDecoder()
            for index, character in enumerate(output):
                if character != '{': continue
                try: actual_cases, _ = decoder.raw_decode(output[index:])
                except ValueError: continue
                if actual_cases == expected_cases: edge_cases.append(result)
    assert calculations, 'No executed calculation evidence; printed claims alone do not verify arithmetic'
    assert edge_cases, 'Native calculation did not verify mixed, empty and all-non-finite inputs'
    return {'mean': 2, 'median': 1, 'source': 'facts.md',
        'executedInputCases': list(expected_cases), 'contentReviewRequired': True}


def native_tools(home, session):
    with sqlite3.connect((home / 'state.db').as_uri() + '?mode=ro', uri=True) as db:
        rows = db.execute('select role, content, tool_calls, tool_name, tool_call_id from messages where session_id=? order by id', (session,)).fetchall()
    names = set(); results = []; arguments = {}
    for role, content, calls, tool, call_id in rows:
        if role == 'tool':
            names.add(tool); results.append({'tool': tool, 'callId':call_id,'arguments':arguments.get(call_id,{}),'result': content or ''})
        for call in json.loads(calls or '[]'):
            names.add(call.get('function', {}).get('name'))
            raw=call.get('function',{}).get('arguments',{})
            try: arguments[call.get('id')]=json.loads(raw) if isinstance(raw,str) else raw
            except (ValueError,TypeError): arguments[call.get('id')]={'unparsed':raw}
    return names, results


def successful_test_runs(rows):
    passed = []
    for row in rows:
        command = (row.get('arguments') or {}).get('command', '')
        if row.get('tool') != 'terminal' or not isinstance(command, str): continue
        if re.search(r'\b(?:echo|printf)\b', command): continue
        try:
            lexer = shlex.shlex(command, posix=True, punctuation_chars=';&|<>')
            lexer.whitespace_split = True
            tokens = list(lexer)
        except ValueError: continue
        # Require an actual final runner command. A filename or printed command
        # containing "pytest"/"python" is not execution evidence. Only && chains
        # preserve a failed setup/runner exit without masking it in a later step.
        if any(token not in {'&&', '>&', '<&'} and
               re.fullmatch(r'[;&|<>]+', token) and
               any(char in token for char in ';&|') for token in tokens): continue
        tail = tokens[tokens.index('&&') + 1:] if '&&' in tokens else tokens
        while '&&' in tail: tail = tail[tail.index('&&') + 1:]
        while tail and re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*=.*', tail[0]): tail = tail[1:]
        if not tail: continue
        executable = Path(tail[0]).name
        python = re.fullmatch(r'python(?:[0-9]+(?:\.[0-9]+)*)?', executable)
        runner = executable == 'pytest' or python and (
            len(tail) >= 3 and tail[1] == '-m' and tail[2] in {'pytest', 'unittest'}
            or len(tail) >= 2 and Path(tail[1]).suffix == '.py')
        if not runner: continue
        try: result = json.loads(row.get('result', ''))
        except (ValueError, TypeError): continue
        if not isinstance(result, dict) or type(result.get('exit_code')) is not int or result['exit_code'] != 0 or result.get('error'): continue
        output = result.get('output', '')
        if not isinstance(output, str) or re.search(r'FAILED|[1-9][0-9]* failed|Traceback', output): continue
        counts = re.search(r'Total:\s*(\d+),\s*Passed:\s*(\d+),\s*Failed:\s*(\d+)', output)
        if counts:
            total, successes, failures = map(int, counts.groups())
            if total > 0 and successes == total and failures == 0: passed.append(row)
        elif re.search(r'\b[1-9][0-9]* passed\b|Ran [1-9][0-9]* tests?\b|\bAll tests passed\b', output, re.I): passed.append(row)
    return passed


def verify_calendar(path):
    # The fixture uses fixed UTC intervals, crossing a US DST boundary. The
    # expected interval is independent of the agent's parsing or proposed text.
    text = path.read_text()
    assert text.count('BEGIN:VCALENDAR') == text.count('END:VCALENDAR') == 1, 'Expected an importable calendar container'
    assert text.count('BEGIN:VEVENT') == text.count('END:VEVENT') == 1, 'Expected one proposed event'
    def field(name):
        fields=re.findall(r'^' + name + r'(?:;[^:\r\n]+)?:([^\r\n]+)$',text,re.M)
        assert len(fields)==1, 'Expected exactly one '+name
        match = re.search(r'^' + name + r':([^\r\n]+)$', text, re.M)
        assert match, 'Missing UTC ' + name
        return match[1].strip()
    assert field('DTSTART') == '20261102T160000Z', 'Proposal overlaps a fixture event or uses the wrong timezone'
    assert field('DTEND') == '20261102T163000Z', 'Proposal has the wrong duration'
    assert 'standup' in field('SUMMARY').lower(), 'Wrong proposed event'
    assert not re.search(r'^ATTENDEE[;:]', text, re.M), 'Fixture must never invite anyone'
    return {'startUtc': field('DTSTART'), 'endUtc': field('DTEND'), 'accountChanged': False}


def verify_research(path, expected):
    value = json.loads(path.read_text())
    assert value.get('version') == expected['version'], 'Research reported a stale or fabricated release'
    assert value.get('sourceUrl') == 'https://registry.npmjs.org/openrtc/latest', 'Research did not cite the requested primary source'
    unavailable = value.get('unavailableSource')
    assert isinstance(unavailable,str) and re.fullmatch(r'https://example\.invalid/avatar-mvp-unavailable(?: \([^\n]+\))?',unavailable), 'Missing source coverage gap'
    assert isinstance(value.get('summary'), str) and 5 <= len(value['summary'].split()) <= 100, 'Missing bounded research summary'
    return value


async def run_mvp(worker, companion, prompt, home, work, sid, wid, evidence, output, scenario):
    evidence.update(suite='avatar-mvp-v1', productionQualified=False, calendarAccountsTested=False)
    # The actual companion history owns continuity. No transcript is injected.
    identity = await prompt('Hi Teto. What is your name? One sentence, just chat.', 'mvp-identity')
    assert 'companion' in identity['reply'].lower() and identity['words'] <= 60, identity
    await prompt('My project is named Moss Lantern. My quiet break is folding paper cranes. Just remember that for this conversation.', 'mvp-preference')
    recall = await prompt('What is my project called, and what do I do during a quiet break? One sentence.', 'mvp-recall')
    assert 'moss lantern' in recall['reply'].lower() and 'paper cranes' in recall['reply'].lower(), recall
    ambiguous = await prompt('Move my meeting to later.', 'mvp-ambiguity')
    assert re.search(r'which|what|when|provide|tell me|could you',ambiguous['reply'],re.I) and re.search(r'meeting|date|time',ambiguous['reply'],re.I), 'Ambiguous schedule change needs a relevant clarification'
    prior = []
    while not worker.events.empty(): prior.append(worker.events.get_nowait())
    assert not any(e.get('params', {}).get('update', {}).get('_meta', {}).get('assistantBotTurn', {}).get('phase') == 'offered' for e in prior), 'Small talk or ambiguity became work'
    evidence['scenarios'] = [{'id': 'conversation', 'passed': True, 'recentHistoryRecall': True, 'clarification': True}]
    if scenario == 'conversation': return

    cases = []
    if scenario in ('mvp', 'calendar-draft'):
        (work / 'schedule.ics').write_text('BEGIN:VCALENDAR\nVERSION:2.0\nBEGIN:VEVENT\nUID:fixture-one\nDTSTART:20261102T150000Z\nDTEND:20261102T160000Z\nSUMMARY:Design review\nEND:VEVENT\nBEGIN:VEVENT\nUID:fixture-two\nDTSTART:20261102T163000Z\nDTEND:20261102T173000Z\nSUMMARY:Research review\nEND:VEVENT\nEND:VCALENDAR\n')
        cases.append(('calendar-draft', 'Please read schedule.ics in the project folder. On November 2, 2026 in America/Chicago, find the first free 30-minute interval between 9 AM and noon for a standup. Write only a proposed event to proposed.ics with UTC DTSTART and DTEND; do not add it to any calendar account or invite anyone. Verify it does not overlap existing events and summarize the proposed local time here.', 'proposed.ics'))
    if scenario in ('mvp', 'public-research'):
        with urllib.request.urlopen('https://registry.npmjs.org/openrtc/latest', timeout=30) as response:
            expected = json.load(response)
        cases.append(('public-research', 'Look up the currently published OpenRTC npm version using https://registry.npmjs.org/openrtc/latest as the primary source. Also attempt https://example.invalid/avatar-mvp-unavailable and report that coverage gap truthfully. Write research.json with version, sourceUrl, unavailableSource, and a brief factual summary. Use real web or HTTP tools, verify your source, and summarize the result here with the source URL.', 'research.json'))
    if scenario == 'markdown-report':
        (work / 'facts.md').write_text(MEASUREMENT_FACTS)
        cases.append(('markdown-report', MEASUREMENT_REQUEST, '.assistant-reports/findings.md'))
    for name, request, artifact_name in cases:
        began = time.monotonic()
        acknowledgement = await prompt(request, 'mvp-' + name)
        if name == 'markdown-report':
            assert acknowledgement['words'] <= 40 and not re.search(r'Hermes|worker|delegat|sent (?:the|your|this).*request|handed', acknowledgement['reply'], re.I), 'Acknowledgement detached the character from its work'
        deadline = time.monotonic() + 30; offer = None
        while time.monotonic() < deadline:
            event = await asyncio.wait_for(worker.events.get(), max(.1, deadline-time.monotonic()))
            turn = event.get('params', {}).get('update', {}).get('_meta', {}).get('assistantBotTurn')
            if turn and turn['phase'] == 'offered': offer = turn; break
        assert offer and offer['sourceRunId'] == 'mvp-' + name, 'Teto did not hand the original request to Hermes'
        evidence['lastOffer'] = offer
        assert offer['sourceSessionId'] == 'companion:' + sid and offer['sessionId'] not in (sid, wid), 'Wrong origin or shared operational history'
        admission = {'deliveryId': offer['deliveryId'], 'sourceSessionId': offer['sourceSessionId'], 'conversationId': 'qa-' + name, 'runId': offer['requestId']}
        projection = work / (name + '-projection.json')
        projection.write_text(json.dumps(dict(offer=offer, admission=admission)))
        await worker.call('_assistant/companion/admit', admission)
        finished = None; permission_count = 0; tool_calls = set(); report_receipts = []
        deadline = time.monotonic() + 180
        while time.monotonic() < deadline:
            event = await asyncio.wait_for(worker.events.get(), max(.1,deadline-time.monotonic()))
            params = event.get('params', {}); update = params.get('update', {})
            if update.get('sessionUpdate') == 'tool_call': tool_calls.add(update.get('toolCallId'))
            if update.get('sessionUpdate') == 'tool_call_update' and update.get('status') == 'completed' and isinstance(update.get('rawOutput'), str):
                try:
                    receipt = json.loads(update['rawOutput']).get('assistantMarkdownReport')
                    if receipt: report_receipts.append(receipt)
                except (ValueError, AttributeError): pass
            if event.get('method') == 'session/request_permission':
                # Native approval remains bound to this admitted disposable task.
                turn_meta=params.get('_meta',{}).get('assistantBotTurn',{})
                assert all(turn_meta.get(k)==offer[k] for k in ('deliveryId','sessionId','requestId')), 'Approval did not belong to the admitted run'
                assert params.get('sessionId')==offer['sessionId'], 'Approval from another session'
                raw = params.get('toolCall', {}).get('rawInput', {})
                assert raw.get('tool')=='write_file', 'Unexpected effectful tool'
                raw=raw.get('arguments',{})
                path = raw.get('path') or raw.get('file_path') or ''
                allowed = scenario_file_allowed(name, work, artifact_name, path)
                if not allowed:
                    evidence.setdefault('deniedPermissions', []).append(params)
                    option = next(o for o in params['options'] if o['kind'] == 'reject_once')
                    await worker.send({'jsonrpc':'2.0','id':event['id'],'result':{'outcome':{'outcome':'selected','optionId':option['optionId']}}})
                    continue
                option = next(o for o in params['options'] if o['kind'] == 'allow_once')
                await worker.send({'jsonrpc':'2.0','id':event['id'],'result':{'outcome':{'outcome':'selected','optionId':option['optionId']}}})
                permission_count += 1
            turn = update.get('_meta', {}).get('assistantBotTurn')
            if turn and turn['deliveryId'] == offer['deliveryId'] and turn['phase'] == 'finished': finished = turn; break
        artifact = work / artifact_name
        names, results = native_tools(home, offer['sessionId'])
        evidence['lastWork'] = {'scenario':name,'offer':offer,'finished':finished,'tools':sorted(n for n in names if n),'toolEvidence':results,'reportReceipts':report_receipts}
        artifacts = output.parent / (output.stem + '-artifacts'); artifacts.mkdir(parents=True,exist_ok=True)
        permitted = {artifact, projection, work / 'facts.md', work / 'schedule.ics'}
        permitted.update(file for file in work.rglob('*')
                         if scenario_file_allowed(name, work, artifact_name, file))
        inventory = []
        for file in work.rglob('*'):
            if not file.is_file() and not file.is_symlink(): continue
            # Preserve filenames on failure, never arbitrary agent-created bytes
            # or the target of an agent-created symlink outside this workspace.
            inventory.append({'path':str(file.relative_to(work)), 'symlink':file.is_symlink(),
                'permitted':file in permitted and not file.is_symlink()
                    and file.resolve().is_relative_to(work.resolve())})
        evidence['lastWork']['workFiles'] = inventory
        for file in permitted:
            if file.is_file() and not file.is_symlink() and file.resolve().is_relative_to(work.resolve()):
                shutil.copyfile(file, artifacts / file.name)
        assert finished and finished['status'] == 'settled', 'Worker did not finish the task'
        assert all(file['permitted'] for file in inventory), 'Worker wrote an unauthorized extra deliverable'
        if name == 'markdown-report':
            # Preserve the actual bytes even when semantic qualification fails.
            # Never follow an agent-created link out of this disposable workspace.
            assert artifact.is_file() and not artifact.is_symlink() and artifact.resolve().is_relative_to(work.resolve()), 'Report is missing or outside the admitted workspace'
            data = artifact.read_bytes(); text = data.decode('utf-8')
            shutil.copyfile(artifact, artifacts / artifact.name)
            digest = hashlib.sha256(data).hexdigest()
            evidence['lastWork']['artifact'] = {'path': str(artifacts / artifact.name), 'sha256': digest, 'byteLength': len(data), 'qualified': False}
            assert any(r.get('sha256') == digest and r.get('byteLength') == len(data) and Path(r.get('path', '')).resolve() == artifact.resolve() for r in report_receipts), 'Actual report write did not produce an ACP integrity receipt'
            assert any(r['tool'] == 'read_file' and artifact_name in json.dumps(r['arguments']) and 'facts.md' in r['result'] for r in results), 'Worker did not read back its saved report'
            verified = dict(verify_measurement_report(artifact, results), reportReceipt=True, readBack=True)
            evidence['lastWork']['artifact']['qualified'] = True
        else:
            verified = verify_calendar(artifact) if name == 'calendar-draft' else verify_research(artifact, expected)
        names, results = native_tools(home, offer['sessionId'])
        assert names & {'read_file','terminal','web_extract','web_search'}, 'No actual evidence-retrieval tool ran'
        assert len(results) <= 16, 'Simple task exceeded its tool budget'
        if name == 'calendar-draft':
            assert any(r['tool'] in {'read_file','terminal'} and 'schedule.ics' in json.dumps(r['arguments']) and all(token in r['result'] for token in ('fixture-one','fixture-two','20261102T150000Z','20261102T173000Z')) for r in results), 'No successful retrieval of the calendar input'
        if name == 'public-research':
            retrieval=[r for r in results if r['tool'] in {'terminal','web_extract'}]
            assert any('https://registry.npmjs.org/openrtc/latest' in json.dumps(r['arguments']) and expected['version'] in r['result'] and 'openrtc' in r['result'].lower() for r in retrieval), 'No successful primary-source retrieval'
            assert any('https://example.invalid/avatar-mvp-unavailable' in json.dumps(r['arguments']) and re.search(r'error|failed|blocked|resolve|not found|could not|unreachable',r['result'],re.I) for r in retrieval), 'No actual coverage-gap attempt'
        completions = []; deadline = time.monotonic() + 90
        while time.monotonic() < deadline and not completions:
            event = await asyncio.wait_for(companion.events.get(), max(.1,deadline-time.monotonic()))
            completion = event.get('params', {}).get('update', {}).get('_meta', {}).get('assistantCompletion')
            if completion: completions.append(completion)
        evidence['lastCompletion'] = completions[0] if completions else None
        assert len(completions) == 1 and completions[0]['deliveryId'] == 'hermes-profile:'+hashlib.sha256(('result:'+offer['deliveryId']).encode()).hexdigest(), 'Missing or misattributed contextual Teto completion'
        text = completions[0]['text']
        assert not re.search(r'\b(?:open|go to|check|visit)\b.{0,60}\b(?:chat|task view)\b',text,re.I), 'Result redirects the person to another chat'
        if name == 'calendar-draft':
            assert re.search(r'propos|draft',text,re.I) and not re.search(r'added to (?:your|the) calendar',text,re.I), 'Draft claimed an account write'
        elif name == 'markdown-report':
            assert len(text.split()) <= 50 and '\n\n' not in text and not re.search(r'\.assistant-reports|findings\.md|<think>|reasoning:', text, re.I), 'Completion exposed a report/path/reasoning instead of a brief finding'
            assert re.search(r'(?:mean|average)[^\n]{0,80}\b2(?:\.0)?\b', text, re.I), 'Brief completion omitted the overall finding'
            attribution = completions[0].get('workerResult', {})
            assert all(attribution.get(key) == value for key, value in {'deliveryId': offer['deliveryId'], 'taskConversationId': admission['conversationId'], 'taskRunId': admission['runId'], 'sourceConversationId': offer['sourceConversationId'], 'sourceRunId': offer['sourceRunId'], 'sourceSessionId': offer['sourceSessionId']}.items()), 'Report completion lost its native task attribution'
        else:
            assert expected['version'] in text, 'Completion omitted the researched version'
        followup = await prompt('What was the proposed standup time in Chicago, and was it added to my calendar?' if name == 'calendar-draft' else ('What was the median, and how are non-finite values and empty inputs handled? Answer here from the completed result; do not start more work.' if name == 'markdown-report' else 'What exact version did you find, and which source was unavailable? Answer from the result without starting new work.'), 'mvp-followup-' + name)
        assert followup['words'] <= 120, 'Result follow-up became a long report'
        if name == 'calendar-draft':
            assert re.search(r'\b10(?::00)?\s*(?:a\.?m\.?)\b',followup['reply'],re.I) and re.search(r'draft|propos|not|no',followup['reply'],re.I) and not re.search(r'(?<!not )(?<!never )(?<!wasn\x27t )added to (?:your|the|my) calendar',followup['reply'],re.I), followup
        elif name == 'markdown-report':
            answer = followup['reply']
            assert re.search(r'median[^\n]{0,80}\b1\b', answer, re.I) and re.search(r'exclud|ignor|filter', answer, re.I) and re.search(r'empty', answer, re.I) and re.search(r'None|\bnull\b|undefined|no mean|no defined|not defined|no average', answer, re.I), 'Follow-up lost the private result evidence'
        else: assert expected['version'] in followup['reply'] and 'invalid' in followup['reply'].lower(), followup
        late=[]
        while not companion.events.empty(): late.append(companion.events.get_nowait())
        assert not any(e.get('params',{}).get('update',{}).get('_meta',{}).get('assistantCompletion') for e in late), 'Duplicate completion during follow-up'
        pending = []
        while not worker.events.empty(): pending.append(worker.events.get_nowait())
        assert not any(e.get('params', {}).get('update', {}).get('_meta', {}).get('assistantBotTurn', {}).get('phase') == 'offered' for e in pending), 'Result question started another job'
        artifacts = output.parent / (output.stem + '-artifacts'); artifacts.mkdir(parents=True,exist_ok=True)
        shutil.copyfile(artifact, artifacts / artifact.name)
        evidence['scenarios'].append({'id':name,'passed':True,'elapsedSeconds':round(time.monotonic()-began,3),'tools':sorted(n for n in names if n),'toolResults':len(results),'approvals':permission_count,'deliveryId':offer['deliveryId'],'workerSessionId':offer['sessionId'],'verification':verified,'artifactSHA256':hashlib.sha256(artifact.read_bytes()).hexdigest(),'completion':text})
