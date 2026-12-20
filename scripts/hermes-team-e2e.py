"""Opt-in real Hermes dispatcher/ACP scenario in a disposable home.

The pre-existing-qualification fixture only enables the path under test. This
script NEVER produces a production qualification receipt or modifies real keys,
profiles, workspaces, or model selections. A passing smoke run is not quality
qualification. Product repository admission is separately covered by host tests.
"""
import argparse
import asyncio
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import platform
import re
import shutil
import sys
import tempfile
import time

REPO = Path(__file__).resolve().parents[1]
SOURCE = REPO / 'apps/desktop/src-tauri/src'
spec = importlib.util.spec_from_file_location('companion_qa', REPO / 'scripts/hermes-companion-e2e.py')
helper = importlib.util.module_from_spec(spec); spec.loader.exec_module(helper)


async def launch(home, root, hermes, task=None):
    env = dict(os.environ, HERMES_HOME=str(home), ASSISTANT_HERMES_ROOT=str(root), HERMES_KANBAN_HOME=str(root),
        HERMES_ACP_SKIP_CONFIGURED_MCP='1', PYTHONPATH=os.pathsep.join([str(SOURCE), str(hermes)]),
        ASSISTANT_HERMES_ROLE='task' if task else 'worker')
    for key in ('HERMES_INFERENCE_PROVIDER', 'HERMES_MODEL', 'HERMES_INFERENCE_MODEL', 'OPENAI_API_KEY', 'OPENAI_BASE_URL', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY', 'NVIDIA_API_KEY'):
        env.pop(key, None)
    if task:
        env.pop('HERMES_DELEGATED_CHILD_CONTEXT', None); env.pop('HERMES_TUI', None)
        env.update(task['environment']); env['ASSISTANT_HERMES_TASK'] = json.dumps(task)
    process = await asyncio.create_subprocess_exec(str(hermes / 'venv/bin/python'), '-c',
        'import faulthandler, os; faulthandler.dump_traceback_later(45, repeat=True, file=open(os.path.join(os.environ["HERMES_HOME"], "qa-stacks.log"), "w")); from acp_adapter.entry import main; main([])',
        cwd=task['workspace'] if task else hermes, env=env, stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
    client = helper.Client(process)
    await client.call('initialize', {'protocolVersion': 1, 'clientCapabilities': {}, 'clientInfo': {'name': 'Assistant native team QA', 'version': '1'}})
    return client


async def scenario(args):
    evidence = {'version': 1, 'hermesVersion': '0.21.5', 'hardware': {'machine': platform.machine(), 'platform': platform.platform()},
        'model': args.model, 'conversationModel': args.conversation_model, 'planningModel': args.planning_model or args.model,
        'workerReasoningEffort': args.worker_reasoning_effort,
        'productionQualification': False, 'admissions': [], 'permissions': [], 'outcomes': [], 'ok': False}
    clients = []; native_owners = {}
    with tempfile.TemporaryDirectory(prefix='assistant-team-real-') as temp:
        root = Path(temp) / 'hermes'; root.mkdir(); workspace = Path(temp) / 'workspace'; workspace.mkdir()
        os.environ.update(HERMES_HOME=str(root), ASSISTANT_HERMES_ROOT=str(root), HERMES_KANBAN_HOME=str(root))
        sys.path[:0] = [str(SOURCE), str(args.hermes_source)]
        import hermes_team, hermes_models
        evidence['hardware'] = hermes_team.hardware_identity()
        evidence['adapterDigest'] = hermes_team.adapter_digest()
        from utils import atomic_json_write
        from tools.bot_live_delivery import find_canonical_live_owner, deliver_to_live_owner, _scan_read, _root
        from hermes_cli import kanban_db as kb
        import yaml
        (root / 'config.yaml').write_text(yaml.safe_dump({'model': {'provider': 'ollama', 'default': args.model, 'base_url': 'http://127.0.0.1:11434/v1', 'context_length': 64000, 'ollama_num_ctx': 64000},
            'platform_toolsets': {'acp': ['terminal', 'file', 'memory', 'kanban', 'no_mcp']},
            # This dependency-free QA objective authorizes disposable files,
            # never changes to the host's Python/runtime installations. Hermes
            # enforces this boundary; the wrapper adds no command executor.
            'approvals': {'deny': ['*pip*install*', '*pip*uninstall*']},
            'agent': {'reasoning_effort': args.worker_reasoning_effort, 'max_turns': 20}, 'security': {'allow_lazy_installs': False}}))
        root_client = await launch(root, root, args.hermes_source); clients.append(root_client)
        try:
            old = {'version': 1, 'enabled': True, 'companionModel': args.conversation_model, 'workerModel': args.model, 'checkIns': {'enabled': False}, 'relationshipSummary': 'The person is Morgan. His favorite color is violet.'}
            result = await root_client.call('_assistant/companion/configure', old); assert result['status'] == 'ok', result
            print('Native companion configured', flush=True)
            status = await root_client.call('_assistant/models/control', {'operation': 'status'}); assert status['status'] == 'ok', status
            configuration = status['configuration']
            for purpose in ('planning', 'workers'):
                ref = hermes_models.model_ref('ollama', evidence['planningModel'] if purpose == 'planning' else args.model)
                if configuration['assignments'][purpose] != ref:
                    result = await root_client.call('_assistant/models/control', {'operation': 'validate', 'purpose': purpose, 'model': ref}); assert result['status'] == 'ok', result
                    configuration['assignments'][purpose] = ref
            result = await root_client.call('_assistant/models/control', {'operation': 'configure', 'configuration': configuration}); assert result['status'] == 'ok', result
            status = await root_client.call('_assistant/models/control', {'operation': 'status'}); assert status['status'] == 'ok', status
            evidence['assignments'] = status['configuration']['assignments']
            assert evidence['assignments'] == configuration['assignments'], 'Native model assignment readback changed the requested roles'
            # A regression fixture representing a previously qualified installed team.
            # This temporary receipt is not exported and does not prove these checks.
            atomic_json_write(root / 'runtime/assistant-team-qualification.json', {'version': 1, 'configurationDigest': hermes_team.digest(configuration),
                'provisionalFixture': True, **hermes_team.qualification_identity(), 'passed': ['nativeAdmission', 'approvalBridge', 'isolation', 'cancellation', 'unknownRecovery', 'exactlyOnce', 'codingGoal', 'researchGoal', 'conversation', 'latency']}, mode=0o600)
            configuration['enabled'] = True
            result = await root_client.call('_assistant/models/control', {'operation': 'configure', 'configuration': configuration}); assert result['status'] == 'ok', result
            print('Native model assignments and team fixture configured', flush=True)
            native = await root_client.call('_assistant/companion/session', {'cwd': str(workspace)}); assert native['status'] == 'ok', native
            companion = await helper.launch(root / 'profiles/assistant-companion', root, 'companion', args.hermes_source); clients.append(companion)
            companion = await companion.call('_assistant/companion/session', {'cwd': str(workspace)}); assert companion['status'] == 'ok', companion
            sid = companion['sessionId']
            # Seed actual recent history, not a product transcript copy.
            async def chat(text, request):
                began = time.perf_counter(); first = None; chunks = []
                response = asyncio.create_task(companion.call('session/prompt', {'sessionId': sid, 'prompt': [{'type': 'text', 'text': text}], '_meta': {'assistantPromptRequestId': request, 'assistantConversationId': 'qa-team-conversation', 'assistantConversationPersona': 'avatar-companion-v1'}}))
                while not response.done():
                    try: event = await asyncio.wait_for(companion.events.get(), .1)
                    except asyncio.TimeoutError: continue
                    update = event.get('params', {}).get('update', {})
                    if update.get('sessionUpdate') == 'agent_message_chunk' and update.get('content', {}).get('text'):
                        if first is None: first = time.perf_counter() - began
                        chunks.append(update['content']['text'])
                await response
                return {'text': ''.join(chunks), 'firstTokenSeconds': first}
            await chat('Just chat, no tools or tasks. My current project is called Indigo.', 'qa-context-one')
            evidence['conversation'] = await chat('What did I just call my project? Answer briefly.', 'qa-context-two')
            evidence['conversation']['historyRecall'] = 'indigo' in evidence['conversation']['text'].lower()
            assert evidence['conversation']['historyRecall'], 'Native companion lost recent project history'
            if args.substantive:
                (workspace / 'facts.md').write_text('Primary fixture specification: zero-length input has mean None; values are sorted numerically; negative numbers are valid; ignore non-finite numbers. The report must cite facts.md and independently compute the mean of 1, -2, 7 as 2.\n')
                objective = 'Read facts.md. Implement a Python module statistics_helper.py containing finite_mean(values) using that specification. Create tests for empty input, negative inputs and non-finite values, run them, and fix failures. Research the supplied primary specification and write findings.json with inputs [1, -2, 7], mean 2, source "facts.md", emptyMean null, and nonFiniteExcluded true, based on the supplied specification. Independently inspect both artifacts and actual test output before finishing. Do not ask the person to manage substeps. Keep files in this workspace.'
            else:
                objective = 'Create result.txt containing exactly hello-native-team. Read it back and verify those exact bytes. Finish your assigned native task through kanban_complete with the verified path and result. Do not ask the person to manage steps.'
            print('Recent history turns complete', flush=True)
            owner = find_canonical_live_owner(root); source_owner = find_canonical_live_owner(root / 'profiles/assistant-companion')
            assert owner and source_owner
            ticket = deliver_to_live_owner(root, owner, 'Original authorized user request: ' + json.dumps(objective), author={'assistant': {'sourceSessionId': 'companion:' + sid, 'sourceConversationId': 'qa-team-conversation', 'sourceRunId': 'qa-work-request', 'sourceProfileId': 'assistant-companion', 'sourceOwner': source_owner, 'sourceWorkspace': str(workspace)}})
            print('Goal delivered', ticket['delivery_id'], flush=True)
            admitted={}
            goal = ticket['delivery_id']; done = False; finished_tasks = set(); casual = None; deadline = time.monotonic() + args.timeout
            event_tasks = {asyncio.create_task(root_client.events.get()): root_client}
            while (not done or len(finished_tasks) != len(native_owners)) and time.monotonic() < deadline:
                if int(time.monotonic()) % 30 == 0:
                    evidence['nativeLogs'] = [getattr(client, 'stderr', '')[-6000:] for client in clients]; args.output.write_text(json.dumps(evidence, indent=2))
                ready, _ = await asyncio.wait(event_tasks, timeout=1, return_when=asyncio.FIRST_COMPLETED)
                for event_future in ready:
                    client = event_tasks.pop(event_future); event = event_future.result(); event_tasks[asyncio.create_task(client.events.get())] = client
                    params = event.get('params', {}); update = params.get('update', {})
                    turn = update.get('_meta', {}).get('assistantBotTurn') or params.get('_meta', {}).get('assistantBotTurn') or params.get('assistantBotTurn')
                    if event.get('method') == 'session/request_permission':
                        assert turn and turn['deliveryId'] in admitted, 'Approval precedes durable admission'
                        expected_turn=admitted[turn['deliveryId']]
                        expected_owner = native_owners.get(turn['deliveryId'])
                        assert expected_owner and client is expected_owner['client'], 'Approval came from an unbound native owner'
                        assert turn.get('requestId') == expected_turn['requestId'] and turn.get('sessionId') == expected_owner['sessionId'], 'Misattributed native approval'
                        assert params.get('sessionId')==turn['sessionId'], 'Approval session mismatch'
                        raw=params.get('toolCall',{}).get('rawInput',{})
                        arguments=raw.get('arguments',{})
                        path=arguments.get('path') or arguments.get('file_path')
                        allowed=raw.get('tool') in {'write_file','patch'} and isinstance(path,str) and (workspace/path).resolve().is_relative_to(workspace.resolve())
                        if not allowed:
                            await client.send({'jsonrpc':'2.0','id':event['id'],'result':{'outcome':{'outcome':'cancelled'}}})
                            evidence['permissions'].append({'requestId': turn['requestId'],
                                'tool': params.get('toolCall', {}).get('title'), 'outcome': 'denied'})
                            # A denied effect must remain denied. Allow Hermes
                            # to revise its approach within the original scope
                            # instead of aborting the recovery qualification.
                            continue
                        options = params.get('options', []); option = next(item for item in options if item.get('kind') == 'allow_once')
                        evidence['permissions'].append({'requestId': turn['requestId'], 'tool': params.get('toolCall', {}).get('title'), 'outcome': 'allow_once'})
                        await client.send({'jsonrpc': '2.0', 'id': event['id'], 'result': {'outcome': {'outcome': 'selected', 'optionId': option['optionId']}}})
                    if not turn: continue
                    if turn['phase'] == 'offered' and client == root_client:
                        print('Native offer', turn.get('nativeTaskId', 'goal'), turn.get('profileId', 'default'), flush=True)
                        admission = {'deliveryId': turn['deliveryId'], 'sourceSessionId': turn['sourceSessionId'], 'conversationId': 'qa-task-' + turn['deliveryId'][:16], 'runId': turn['requestId']}
                        # Durable product-boundary receipt first. No worker exists yet.
                        projection = root / 'qa-projections' / (turn['deliveryId'] + '.json'); atomic_json_write(projection, dict(turn, **admission), mode=0o600, fsync_dir=True)
                        admitted[turn['deliveryId']]=turn
                        result = await root_client.call('_assistant/companion/admit', admission); assert result['status'] == 'ok', result
                        evidence['admissions'].append({'deliveryId': turn['deliveryId'], 'profileId': turn.get('profileId', 'default'), 'projectionBeforeSpawn': projection.exists(),'sessionId':turn['sessionId'],'requestId':turn['requestId']})
                        if result.get('task'):
                            task = result['task']; task_home = root if task['profileId'] == 'default' else root / 'profiles' / task['profileId']
                            child = await launch(task_home, root, args.hermes_source, task); clients.append(child)
                            prepared = await child.call('_assistant/team/prepare'); assert prepared['status'] == 'ok', prepared
                            result = await root_client.call('_assistant/team/attach', {'deliveryId': turn['deliveryId'], 'pid': prepared['pid'], 'nativeSessionId': prepared['sessionId']}); assert result['status'] == 'ok', result
                            # Native attachment commits the mapping from the product
                            # task identity to the actual ACP session. Production
                            # Rust relabels events; this script observes raw ACP.
                            receipt = json.loads((root / 'runtime/assistant-team-admissions' / (task['info']['nativeTaskId'] + '.json')).read_text())
                            assert receipt['nativeSessionId'] == prepared['sessionId'] and receipt['pid'] == prepared['pid'], 'Native owner did not commit the actual session'
                            assert all(receipt.get(k) == turn.get(k) for k in ('deliveryId', 'requestId', 'sessionId')), 'Attachment changed product admission'
                            native_owners[turn['deliveryId']] = {'client': child, 'sessionId': receipt['nativeSessionId'], 'home': task_home}
                            await child.call('_assistant/team/run')
                            event_tasks[asyncio.create_task(child.events.get())] = child
                    if update.get('sessionUpdate') == 'agent_message_chunk' and client != root_client and casual is None:
                        casual = asyncio.create_task(chat('What is my project called? We are still chatting while work runs.', 'qa-casual-during-worker'))
                    if turn['phase'] == 'finished':
                        evidence['outcomes'].append({'deliveryId': turn['deliveryId'], 'status': turn.get('status'), 'text': turn.get('text', '')})
                        if turn['deliveryId'] == goal: done = True
                        elif turn['deliveryId'] in native_owners:
                            expected = native_owners[turn['deliveryId']]
                            assert client is expected['client'] and turn['sessionId'] == expected['sessionId'], 'Task finish came from a foreign native owner'
                            finished_tasks.add(turn['deliveryId'])
            for event_future in event_tasks: event_future.cancel()
            if casual: evidence['duringWork'] = await casual
            assert done, 'Native goal did not settle before the deadline'
            assert native_owners and len(finished_tasks) == len(native_owners), 'Goal settled before all admitted task owners finished'
            root_result = next(row for row in evidence['outcomes'] if row['deliveryId'] == goal)
            assert root_result['status'] == 'settled', root_result
            assert all(row['status'] == 'settled' for row in evidence['outcomes'] if row['deliveryId'] in native_owners), 'Native goal and task owners disagree about completion'
            from lib.avatar_mvp import native_tools, successful_test_runs
            native=[]
            for owner in native_owners.values():
                _,rows=native_tools(owner['home'],owner['sessionId']);native.extend(rows)
            test_runs=successful_test_runs(native)
            evidence['testEvidence']=test_runs
            verification_error = None
            try:
                if args.substantive:
                    import runpy, math
                    functions = runpy.run_path(str(workspace / 'statistics_helper.py'))
                    mean = functions['finite_mean']; assert mean([]) is None; assert mean([1, -2, 7]) == 2; assert mean([1, float('inf'), 3]) == 2
                    report=json.loads((workspace/'findings.json').read_text()); assert report=={'inputs':[1,-2,7],'mean':2,'source':'facts.md','emptyMean':None,'nonFiniteExcluded':True}, 'Research report did not verify the supplied facts'
                    assert mean([float('nan'),float('inf')]) is None, 'All-invalid inputs must have no mean'
                    assert mean([-4,-2])==-3, 'Negative inputs must contribute to the mean'
                    assert mean([1,float('nan'),3])==2, 'NaN must be excluded from mixed inputs'
                    assert test_runs, 'No actual successful worker test execution'
                    admitted_profiles = {row['profileId'] for row in evidence['admissions']}
                    assert admitted_profiles == {'default'}, 'Work escaped the single execution profile'
                    assert not (root / 'profiles/assistant-coder').exists() and not (root / 'profiles/assistant-researcher').exists(), 'Setup created a specialist hierarchy'
                    assert casual is not None and 'indigo' in evidence['duringWork']['text'].lower(), 'Conversation did not preserve context during worker inference'
                    evidence['artifactVerification'] = {'coding': True, 'research': True}
                else:
                    assert (workspace / 'result.txt').read_bytes() == b'hello-native-team'
                    evidence['artifactVerification'] = True
            except Exception as error:
                # Observe result delivery even when work is incorrect. A missing
                # artifact must not erase evidence about the completion path.
                verification_error = error
                evidence['artifactError'] = str(error)
            # One native Teto result projection, separate from streamed task prose.
            completions = []
            deadline = time.monotonic() + 120
            while time.monotonic() < deadline and not completions:
                try: event = await asyncio.wait_for(companion.events.get(), 1)
                except asyncio.TimeoutError: continue
                params = event.get('params', {}); update = params.get('update', {})
                completion = update.get('_meta', {}).get('assistantCompletion') or params.get('_meta', {}).get('assistantCompletion')
                if completion:
                    completions.append(completion)
            expected_delivery='hermes-profile:'+hashlib.sha256(('result:'+goal).encode()).hexdigest()
            assert len(completions) == 1 and completions[0]['deliveryId']==expected_delivery, 'Teto did not project the correlated native result'
            evidence['completion'] = {'deliveryId': completions[0]['deliveryId'], 'text': completions[0]['text']}
            for _ in range(5):
                try: event = await asyncio.wait_for(companion.events.get(), 1)
                except asyncio.TimeoutError: continue
                params = event.get('params', {}); update = params.get('update', {})
                assert not (update.get('_meta', {}).get('assistantCompletion') or params.get('_meta', {}).get('assistantCompletion')), 'Duplicate visible native result'
            evidence['artifactDigests'] = {path.name: hashlib.sha256(path.read_bytes()).hexdigest() for path in workspace.iterdir() if path.is_file()}
            if verification_error is not None: raise verification_error
            evidence['ok'] = True
        except Exception as error:
            evidence['error'] = str(error)
            evidence['nativeLogs'] = [getattr(client, 'stderr', '')[-6000:] for client in clients]
            evidence['failedArtifacts'] = {path.name: {'sha256': hashlib.sha256(path.read_bytes()).hexdigest(),
                'text': path.read_text(errors='replace')} for path in workspace.iterdir()
                if path.is_file() and not path.is_symlink() and path.stat().st_size <= 1024 * 1024}
            raise
        finally:
            evidence['nativeLogs'] = [getattr(client, 'stderr', '')[-6000:] for client in clients]
            from lib.avatar_mvp import native_tools
            evidence['nativeToolEvidence'] = [dict(sessionId=owner['sessionId'], tools=native_tools(owner['home'],owner['sessionId'])[1])
                for owner in native_owners.values()]
            with hermes_team.board_connection() as connection:
                evidence['nativeTasks'] = [{'taskId': row.id, 'profile': row.assignee, 'status': row.status, 'summary': row.result or kb.latest_summary(connection, row.id), 'events': [dict(kind=event.kind, createdAt=event.created_at, payload=event.payload) for event in kb.list_events(connection, row.id)]} for row in kb.list_tasks(connection)]
            artifacts = args.output.parent / (args.output.stem + '-artifacts'); artifacts.mkdir(parents=True, exist_ok=True)
            for path in workspace.iterdir():
                if path.is_file(): shutil.copyfile(path, artifacts / path.name)
            args.output.parent.mkdir(parents=True, exist_ok=True); args.output.write_text(json.dumps(evidence, indent=2))
            for client in reversed(clients): await client.close()

if __name__ == '__main__':
    parser = argparse.ArgumentParser(); parser.add_argument('--hermes-source', type=Path, required=True); parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--model', default='qwen3.5:0.8b'); parser.add_argument('--conversation-model', default='qwen3.5:4b'); parser.add_argument('--timeout', type=int, default=600); parser.add_argument('--substantive', action='store_true')
    parser.add_argument('--planning-model', help='Installed Ollama model for native goal judging; defaults to --model')
    parser.add_argument('--worker-reasoning-effort', choices=['none', 'low', 'medium', 'high'], default='none', help='Native execution-profile reasoning setting for controlled quality comparisons')
    asyncio.run(scenario(parser.parse_args()))
