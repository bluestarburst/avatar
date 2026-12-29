"""Qualify Strata (and other local OpenAI-compatible engines) against Hermes 1.0.0,
prefix/conversation KV reuse, and concurrent multi-profile varying-context workloads.
"""

import argparse
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import socket
import subprocess
import sys
import tempfile
import threading
import time
from urllib.error import HTTPError, URLError
from urllib.request import ProxyHandler, Request, build_opener
from uuid import uuid4


MIB = 1024 ** 2
HTTP = build_opener(ProxyHandler({}))


def sha256(path: Path) -> str:
    with path.open('rb') as file:
        return hashlib.file_digest(file, 'sha256').hexdigest()


def milliseconds(seconds: float) -> float:
    return round(seconds * 1000, 1)


def request(base: str, route: str, body=None, timeout: int = 300):
    payload = json.dumps(body).encode() if body is not None else None
    headers = {'Content-Type': 'application/json'}
    return HTTP.open(Request(base + route, payload, headers), timeout=timeout)


def get_json(base: str, route: str, timeout: int = 10):
    with request(base, route, timeout=timeout) as response:
        return json.load(response)


def stream_chat(base: str, model: str, messages: list, *, max_tokens: int = 160,
                temperature: float = 0.0, timeout: int = 300):
    begin = time.monotonic()
    first = visible = last = None
    usage, timings, parts = {}, {}, []
    complete = False
    error = None
    try:
        with request(base, '/v1/chat/completions', {
            'model': model, 'messages': messages, 'stream': True, 'max_tokens': max_tokens,
            'temperature': temperature, 'cache_prompt': True, 'stream_options': {'include_usage': True},
        }, timeout=timeout) as response:
            for raw in response:
                if not raw.startswith(b'data:'):
                    continue
                event = raw[5:].strip()
                if event == b'[DONE]':
                    complete = True
                    break
                chunk = json.loads(event)
                if chunk.get('usage'):
                    usage.update(chunk['usage'])
                if chunk.get('timings'):
                    timings.update(chunk['timings'])
                delta = (chunk.get('choices') or [{}])[0].get('delta') or {}
                content = delta.get('content') or ''
                reasoning = delta.get('reasoning_content') or delta.get('reasoning') or ''
                if content or reasoning:
                    last = time.monotonic()
                    first = first or last
                    if content.strip():
                        visible = visible or last
                    parts.append(content)
    except Exception as exc:
        error = f'{type(exc).__name__}: {exc}'
    end = time.monotonic()
    completion = usage.get('completion_tokens') or timings.get('predicted_n')
    cached = (usage.get('prompt_tokens_details') or {}).get('cached_tokens')
    if cached is None:
        cached = timings.get('cache_n')
    prompt_tokens = usage.get('prompt_tokens')
    if prompt_tokens is None and timings.get('prompt_n') is not None:
        prompt_tokens = (timings.get('cache_n') or 0) + timings['prompt_n']
    reasoning_tokens = (usage.get('completion_tokens_details') or {}).get('reasoning_tokens')
    decode = None
    if completion and completion > 1 and first is not None and last is not None and last > first:
        decode = round((completion - 1) / (last - first), 2)
    elif timings.get('predicted_per_second'):
        decode = round(float(timings['predicted_per_second']), 2)
    row = {
        'complete': complete and error is None and bool(completion and completion > 0),
        'firstVisibleMs': milliseconds(visible - begin) if visible else None,
        'firstDeltaMs': milliseconds(first - begin) if first else None,
        'wallMs': milliseconds(end - begin),
        'promptTokens': prompt_tokens,
        'completionTokens': completion,
        'cachedPromptTokens': cached,
        'decodeTokensPerSecond': decode,
        'startedAt': round(begin, 3),
        'finishedAt': round(end, 3),
    }
    if reasoning_tokens is not None:
        row['reasoningTokens'] = reasoning_tokens
    if error:
        row['error'] = error[:240]
    return row, ''.join(parts)


def native_worker(source: Path, home: Path, base: str, model: str, mode: str, deps: list):
    os.environ.update(HERMES_HOME=str(home), HERMES_NO_DOTENV='1', NO_COLOR='1')
    sys.path[:0] = [str(source), *deps]
    from run_agent import AIAgent
    from hermes_constants import resolve_reasoning_config

    first = None

    def visible(text, *_args, **_kwargs):
        nonlocal first
        if first is None and isinstance(text, str) and text.strip():
            first = time.monotonic()

    agent = AIAgent(
        model=model, provider='custom', api_mode='chat_completions', base_url=base + '/v1',
        api_key='no-key-required', enabled_toolsets=['file'], max_iterations=4, max_tokens=1024,
        reasoning_config=resolve_reasoning_config({'agent': {'reasoning_effort': 'low'}}, model),
        quiet_mode=True, skip_memory=True, skip_context_files=True, skip_background_review=True,
        run_budget_seconds=180, stream_delta_callback=visible,
    )
    nonce = uuid4().hex
    (home / 'sample.txt').write_text(nonce, encoding='ascii')
    if mode == 'chat':
        cases = [('chat', 'Reply with only this exact text: HELLO_ASSISTANT', 'HELLO_ASSISTANT')]
    elif mode == 'tool':
        cases = [('fileToolReadback',
                  f'Use read_file to read {home.joinpath("sample.txt").as_posix()}. '
                  'Reply with only the exact text in that file.', nonce)]
    else:
        cases = [
            ('chat', 'Reply with only this exact text: HELLO_ASSISTANT', 'HELLO_ASSISTANT'),
            ('fileToolReadback',
             f'Use read_file to read {home.joinpath("sample.txt").as_posix()}. '
             'Reply with only the exact text in that file.', nonce),
        ]
    results = {}
    for test, prompt, expected in cases:
        first = None
        begin = time.monotonic()
        result = agent.run_conversation(prompt)
        messages = result.get('messages') or []
        tool_readback = any(m.get('role') == 'tool' and nonce in str(m.get('content')) for m in messages)
        reply = (result.get('final_response') or '').strip()
        matches = (reply == expected) if test == 'chat' else bool(re.search(rf'\b{nonce}\b', reply))
        passed = result.get('completed') is True and first is not None and matches
        results[test] = {
            'passed': passed and (test == 'chat' or tool_readback),
            'completed': result.get('completed') is True,
            'expectedReply': matches,
            'firstVisibleMs': milliseconds(first - begin) if first else None,
            'wallMs': milliseconds(time.monotonic() - begin),
        }
        if test == 'fileToolReadback':
            results[test]['nonceInToolResult'] = tool_readback
            results[test]['toolResultCount'] = sum(m.get('role') == 'tool' for m in messages)
    print('QUALIFICATION ' + json.dumps(results), flush=True)


def run_hermes_worker(args, home: Path, base: str, model: str, mode: str = 'both'):
    home.mkdir(parents=True, exist_ok=True)
    essentials = {'PATH', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'TEMP', 'TMP', 'TMPDIR', 'PATHEXT', 'LANG', 'LC_ALL'}
    env = {key: value for key, value in os.environ.items() if key.upper() in essentials}
    for key in ('HOME', 'USERPROFILE', 'XDG_CONFIG_HOME', 'APPDATA', 'LOCALAPPDATA'):
        env[key] = str(home)
    command = [str(args.hermes_python), '-I', str(Path(__file__).resolve()), '_native_worker',
               str(args.hermes_source), str(home), base, model, mode, *map(str, args.hermes_deps)]
    child = subprocess.run(command, cwd=home, env=env, capture_output=True, text=True,
                           encoding='utf-8', errors='replace', timeout=300)
    for line in reversed(child.stdout.splitlines()):
        if child.returncode == 0 and line.startswith('QUALIFICATION '):
            return json.loads(line[14:])
    tail = [re.sub(r'[A-Za-z]:\\[^\s"\']+', '<path>', ln)[:180]
            for ln in (child.stderr or '').splitlines()[-6:] if ln.strip()]
    return {'passed': False, 'workerExitCode': child.returncode, 'workerStderrTail': tail}


def hermes_checks(args, root: Path, base: str, model: str):
    single = run_hermes_worker(args, root / 'hermes-single', base, model, 'both')
    # Concurrent Hermes profiles: companion (chat) + builder (read_file tool) simultaneously
    begin = time.monotonic()
    with ThreadPoolExecutor(max_workers=2) as pool:
        f_chat = pool.submit(run_hermes_worker, args, root / 'hermes-conc-companion', base, model, 'chat')
        f_tool = pool.submit(run_hermes_worker, args, root / 'hermes-conc-builder', base, model, 'tool')
        conc_chat = f_chat.result()
        conc_tool = f_tool.result()
    conc_wall = milliseconds(time.monotonic() - begin)
    conc_ok = bool((conc_chat.get('chat') or {}).get('passed') and (conc_tool.get('fileToolReadback') or {}).get('passed'))
    return {
        'chat': single.get('chat') or {'passed': False, **single},
        'fileToolReadback': single.get('fileToolReadback') or {'passed': False, **single},
        'concurrentProfiles': {
            'passed': conc_ok,
            'wallMs': conc_wall,
            'companionChat': conc_chat.get('chat') or conc_chat,
            'builderTool': conc_tool.get('fileToolReadback') or conc_tool,
        },
    }


def nvidia(device: str):
    output = subprocess.check_output([
        'nvidia-smi', '-i', device, '--format=csv,noheader,nounits',
        '--query-gpu=name,uuid,driver_version,memory.total,memory.used',
    ], text=True, timeout=5)
    name, uuid, driver, total, used = (field.strip() for field in output.strip().split(','))
    return name, uuid, driver, int(total) * MIB, int(used) * MIB


def sample_resources(psutil, process, read_vram, stop, samples):
    observers = {}
    while not stop.is_set():
        rss = private = 0
        cpu = 0.0
        if process is not None:
            try:
                processes = [process, *process.children(recursive=True)]
            except psutil.Error:
                processes = []
            for child in processes:
                child = observers.setdefault(child.pid, child)
                try:
                    mem = child.memory_info()
                    rss += mem.rss
                    private += getattr(mem, 'private', 0)
                    cpu += child.cpu_percent()
                except psutil.Error:
                    continue
        try:
            vram = read_vram()
        except Exception:
            vram = None
        samples.append((time.monotonic(), rss, private, cpu, vram, psutil.virtual_memory().available))
        stop.wait(0.25)


def make_corpus(tag: str, target_tokens: int) -> str:
    # ~28 tokens per sentence block; vary line indices so tokenizer doesn't trivially compress repeats
    lines = []
    n_blocks = max(1, target_tokens // 28)
    for idx in range(n_blocks):
        lines.append(
            f'[{tag} section {idx:04d}] Module alpha_{idx % 97} processes pipeline stage {idx % 13} '
            f'with latency budget {(idx * 7) % 500 + 20}ms, memory pool {(idx * 11) % 64 + 4}MiB, '
            f'and checkpoint revision rev-{idx:05d}.'
        )
    return '\n'.join(lines)


def run_standard_trials(base: str, alias: str, launch_time: float, repeat: int):
    trials = {}
    paragraph = (
        'The studio measures memory, throughput, and latency for local models using identical prompts. '
        'It records runtime settings and versions for every comparison. '
    )
    for label, count, start in [
        ('coldShort', 8, 1),
        ('warmShort', 8, 9),
        ('freshLong', repeat, 2),
        ('reusedLong', repeat, 12),
        ('reusedLong2', repeat, 23),
    ]:
        started_after_launch = milliseconds(time.monotonic() - launch_time)
        prefix = 'Short benchmark. ' if label.endswith('Short') else 'Long benchmark. '
        trials[label], _ = stream_chat(base, alias, [
            {'role': 'system', 'content': prefix + paragraph * count},
            {'role': 'user', 'content': f'List 100 lunch ideas, one sentence each, starting with number {start}.'},
        ], max_tokens=160)
        if label == 'coldShort' and trials[label]['firstVisibleMs'] is not None:
            trials[label]['firstVisibleFromLaunchMs'] = round(started_after_launch + trials[label]['firstVisibleMs'], 1)

    # Growing multi-turn conversation (active Hermes chat turn append)
    sys_msg = 'Conversation cache test. ' + paragraph * repeat
    conv = [
        {'role': 'system', 'content': sys_msg},
        {'role': 'user', 'content': 'Give three brief engineering principles in 3 bullet points.'},
    ]
    r1, text1 = stream_chat(base, alias, conv, max_tokens=120)
    trials['appendTurn1'] = r1
    conv.append({'role': 'assistant', 'content': text1 or 'Keep changes small, tested, and reversible.'})
    conv.append({'role': 'user', 'content': 'Now summarize point 2 in one short sentence.'})
    r2, text2 = stream_chat(base, alias, conv, max_tokens=120)
    trials['appendTurn2'] = r2
    conv.append({'role': 'assistant', 'content': text2 or 'Automated tests catch regressions early.'})
    conv.append({'role': 'user', 'content': 'Add one final sentence about observability.'})
    r3, _ = stream_chat(base, alias, conv, max_tokens=120)
    trials['appendTurn3'] = r3
    return trials


def run_concurrent_profiles(base: str, alias: str, *, builder_ctx: int, researcher_ctx: int,
                            orchestrator_ctx: int, director_ctx: int):
    """Run 4 Hermes-like profiles concurrently with varying context lengths, then a round-2 follow-up."""
    profiles = {
        'builder': {
            'role': 'coding/building (large context)',
            'targetTokens': builder_ctx,
            'maxTokens': 220,
            'messages': [
                {'role': 'system', 'content': 'You are Builder, a senior systems engineer. Analyze the codebase notes below.\n' + make_corpus('BUILDER-CODE', builder_ctx)},
                {'role': 'user', 'content': 'Identify three concrete refactoring steps referencing specific module names from the notes above. Be concise.'},
            ],
            'followup': 'Now write a 4-line checklist for verifying step 1.',
        },
        'researcher': {
            'role': 'deep research (large context)',
            'targetTokens': researcher_ctx,
            'maxTokens': 220,
            'messages': [
                {'role': 'system', 'content': 'You are Research, an analyst synthesizing primary sources below.\n' + make_corpus('RESEARCH-DOSSIER', researcher_ctx)},
                {'role': 'user', 'content': 'Synthesize the key patterns across the pipeline stages in 4 concise bullet points.'},
            ],
            'followup': 'Which single metric should we monitor first? One sentence.',
        },
        'orchestrator': {
            'role': 'working/planning (medium context)',
            'targetTokens': orchestrator_ctx,
            'maxTokens': 180,
            'messages': [
                {'role': 'system', 'content': 'You are Orchestrator, coordinating teammates.\n' + make_corpus('ORCH-PLAN', orchestrator_ctx)},
                {'role': 'user', 'content': 'Produce a 3-step execution order assigning Builder and Research.'},
            ],
            'followup': 'Confirm the final verification gate in one sentence.',
        },
        'director': {
            'role': 'simple/director (low context, rapid bursts)',
            'targetTokens': director_ctx,
            'maxTokens': 80,
            'messages': [
                {'role': 'system', 'content': 'You are Avatar Director, picking short expression cues.\n' + make_corpus('DIRECTOR', director_ctx)},
                {'role': 'user', 'content': 'User said: "Awesome, the build passed!" Reply with a 1-line JSON cue {"face": "...", "motion": "..."}.'},
            ],
            'followup': 'User said: "Wait, why did that test fail?" Reply with a 1-line JSON cue.',
        },
    }

    def run_round(round_idx: int, replies: dict):
        t0 = time.monotonic()
        out = {}

        def invoke_profile(name: str, spec: dict):
            if name == 'director' and round_idx == 1:
                # Fire 3 rapid low-context director calls while the large-context profiles are active
                bursts = []
                for b in range(3):
                    msgs = list(spec['messages'])
                    if b > 0:
                        msgs = [msgs[0], {'role': 'user', 'content': f'Burst {b}: User said "Great job on task {b}!" Reply with a 1-line JSON cue.'}]
                    row, text = stream_chat(base, alias, msgs, max_tokens=spec['maxTokens'])
                    bursts.append(row)
                    if b == 0:
                        replies[name] = text
                return name, {'bursts': bursts, 'complete': all(x['complete'] for x in bursts),
                              'completionTokens': sum(x['completionTokens'] or 0 for x in bursts),
                              'promptTokens': bursts[0]['promptTokens'],
                              'firstVisibleMs': bursts[0]['firstVisibleMs'],
                              'burstFirstVisibleMs': [x['firstVisibleMs'] for x in bursts],
                              'decodeTokensPerSecond': round(sum(x['decodeTokensPerSecond'] or 0 for x in bursts) / len(bursts), 2),
                              'wallMs': milliseconds(sum((x['wallMs'] or 0) for x in bursts) / 1000.0)}
            msgs = list(spec['messages'])
            if round_idx == 2:
                msgs.append({'role': 'assistant', 'content': replies.get(name) or 'Acknowledged.'})
                msgs.append({'role': 'user', 'content': spec['followup']})
            row, text = stream_chat(base, alias, msgs, max_tokens=spec['maxTokens'])
            if round_idx == 1:
                replies[name] = text
            return name, row

        with ThreadPoolExecutor(max_workers=4) as pool:
            futs = [pool.submit(invoke_profile, name, spec) for name, spec in profiles.items()]
            for fut in as_completed(futs):
                name, res = fut.result()
                out[name] = res
        wall_s = time.monotonic() - t0
        total_out = sum(int(v.get('completionTokens') or 0) for v in out.values())
        total_in = sum(int(v.get('promptTokens') or 0) for v in out.values())
        all_ok = all(v.get('complete') for v in out.values())
        # Decode-phase aggregate: sum of per-stream decode tok/s when overlapping, plus overall throughput
        return {
            'wallMs': milliseconds(wall_s),
            'allComplete': all_ok,
            'totalPromptTokens': total_in,
            'totalCompletionTokens': total_out,
            'overallOutputTokensPerSecond': round(total_out / wall_s, 2) if wall_s > 0 else None,
            'profiles': out,
        }

    replies = {}
    r1 = run_round(1, replies)
    r2 = run_round(2, replies)
    return {'round1Cold': r1, 'round2WarmFollowup': r2}


def wait_for_health(base: str, server, timeout_s: int = 300):
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline and (server is None or server.poll() is None):
        try:
            health = get_json(base, '/health', timeout=5)
            if health.get('status') == 'ok' and health.get('loaded', True) is True:
                return health
            if health.get('loaded') is True:
                return health
        except Exception:
            pass
        time.sleep(0.3)
    raise RuntimeError('Inference server failed to become healthy within timeout')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--variant-id', required=True)
    parser.add_argument('--engine-id', default='strata')
    parser.add_argument('--model-alias', required=True)
    parser.add_argument('--external-url', help='Benchmark an already-running server (e.g. http://127.0.0.1:18480)')
    parser.add_argument('--strata-config', type=Path, help='Strata serve.server config JSON to launch')
    parser.add_argument('--control-root', type=Path)
    parser.add_argument('--release', default='v0.2.40')
    parser.add_argument('--context-tokens', type=int, default=262144)
    parser.add_argument('--long-repeat', type=int, default=400)
    parser.add_argument('--builder-ctx', type=int, default=32768)
    parser.add_argument('--researcher-ctx', type=int, default=24576)
    parser.add_argument('--orchestrator-ctx', type=int, default=12288)
    parser.add_argument('--director-ctx', type=int, default=1536)
    parser.add_argument('--hermes-python', type=Path)
    parser.add_argument('--hermes-source', type=Path)
    parser.add_argument('--hermes-revision', default='1.0.0')
    parser.add_argument('--hermes-deps', type=Path, action='append', default=[])
    parser.add_argument('--nvidia-device', default='0')
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()

    import psutil
    gpu_name, gpu_uuid, driver, total_vram, baseline_vram = nvidia(args.nvidia_device)
    baseline_ram = psutil.virtual_memory().available
    read_vram = lambda: nvidia(gpu_uuid)[-1]

    receipt = {
        'schemaVersion': 2,
        'engineId': args.engine_id,
        'variantId': args.variant_id,
        'modelAlias': args.model_alias,
        'release': args.release,
        'recordedAt': datetime.now(timezone.utc).isoformat(timespec='seconds'),
        'host': {
            'os': platform.system().lower(),
            'osVersion': platform.version(),
            'arch': platform.machine().lower(),
            'accelerator': gpu_name,
            'driver': driver,
            'totalVramBytes': total_vram,
            'totalRamBytes': psutil.virtual_memory().total,
        },
        'checks': {},
    }

    server = None
    samples = []
    stop = threading.Event()
    sampler = None
    launch = time.monotonic()

    with tempfile.TemporaryDirectory(prefix='strata-qual-', ignore_cleanup_errors=True) as tmp:
        root = Path(tmp)
        server_log = root / 'server.log'
        log_fp = None
        try:
            if args.external_url:
                base = args.external_url.rstrip('/')
                health = wait_for_health(base, None, timeout_s=15)
                receipt['readyAfterLaunchMs'] = 0.0
                sampler = threading.Thread(target=sample_resources, args=(psutil, None, read_vram, stop, samples))
                sampler.start()
            else:
                with socket.socket() as sock:
                    sock.bind(('127.0.0.1', 0))
                    port = sock.getsockname()[1]
                base = f'http://127.0.0.1:{port}'
                control_py = args.control_root / 'python' / 'python.exe'
                env = {k: v for k, v in os.environ.items() if not k.upper().startswith(('STRATA_', 'PYTHON'))}
                env['PYTHONPATH'] = str(args.control_root)
                env['PYTHONNOUSERSITE'] = '1'
                env['STRATA_NO_PRESET'] = '1'
                env['CUDA_VISIBLE_DEVICES'] = gpu_uuid
                cmd = [
                    str(control_py), '-s', '-m', 'serve.server',
                    '--engine', 'strata',
                    '--config', str(args.strata_config.resolve()),
                    '--host', '127.0.0.1',
                    '--port', str(port),
                    '--no-api-key',
                    '--no-fit-max-tokens',
                ]
                log_fp = server_log.open('wb')
                launch = time.monotonic()
                server = subprocess.Popen(cmd, cwd=args.control_root, env=env, stdout=log_fp, stderr=subprocess.STDOUT)
                sampler = threading.Thread(target=sample_resources, args=(psutil, psutil.Process(server.pid), read_vram, stop, samples))
                sampler.start()
                health = wait_for_health(base, server, timeout_s=300)
                receipt['readyAfterLaunchMs'] = milliseconds(time.monotonic() - launch)
                receipt['health'] = health

            models = get_json(base, '/v1/models').get('data') or []
            receipt['modelsEndpoint'] = models
            model_entry = next((m for m in models if m.get('id') == args.model_alias), models[0] if models else {})
            alias = model_entry.get('id') or args.model_alias
            receipt['resolvedModel'] = alias
            receipt['servedContextTokens'] = (
                (receipt.get('health') or {}).get('max_context')
                or model_entry.get('max_model_len')
                or (model_entry.get('meta') or {}).get('n_ctx_train')
            )
            idle_vram = read_vram()

            print(f'[{args.variant_id}] Running standard + prefix/append trials against {base} ({alias})...', flush=True)
            receipt['trials'] = run_standard_trials(base, alias, launch, args.long_repeat)

            print(f'[{args.variant_id}] Running 4-profile concurrent varying-context trials...', flush=True)
            receipt['concurrentProfiles'] = run_concurrent_profiles(
                base, alias,
                builder_ctx=args.builder_ctx,
                researcher_ctx=args.researcher_ctx,
                orchestrator_ctx=args.orchestrator_ctx,
                director_ctx=args.director_ctx,
            )

            if args.hermes_python and args.hermes_source:
                print(f'[{args.variant_id}] Running Hermes 1.0.0 single + concurrent checks...', flush=True)
                receipt['checks']['hermes'] = hermes_checks(args, root, base, alias)

            try:
                receipt['metrics'] = get_json(base, '/metrics', timeout=5)
            except Exception:
                pass
        finally:
            stop.set()
            if sampler:
                sampler.join(timeout=5)
            if server is not None and server.poll() is None:
                server.terminate()
                try:
                    server.wait(timeout=15)
                except subprocess.TimeoutExpired:
                    server.kill()
                    server.wait()
            if log_fp is not None:
                log_fp.close()
            if server_log.exists():
                receipt['serverLogTail'] = server_log.read_text(encoding='utf-8', errors='replace').splitlines()[-40:]

    peak_vram = max((x[4] for x in samples if x[4] is not None), default=None)
    peak_ram = max((x[1] for x in samples), default=None)
    peak_private = max((x[2] for x in samples), default=None)
    receipt['envelope'] = {
        'baselineVramBytes': baseline_vram,
        'idleVramAddedBytes': max(0, idle_vram - baseline_vram) if 'idle_vram' in locals() else None,
        'peakVramBytes': peak_vram,
        'peakVramAddedBytes': max(0, peak_vram - baseline_vram) if peak_vram is not None else None,
        'peakRamBytes': peak_ram,
        'peakPrivateCommitBytes': peak_private,
    }

    trials = receipt.get('trials') or {}
    fresh_tok = (trials.get('freshLong') or {}).get('promptTokens') or 8192
    conc = receipt.get('concurrentProfiles') or {}
    hermes = (receipt.get('checks') or {}).get('hermes') or {}
    gates = {
        'streaming': bool(trials) and all(v.get('complete') and v.get('decodeTokensPerSecond') for v in trials.values()),
        'longPrompt': ((trials.get('freshLong') or {}).get('promptTokens') or 0) >= 8192,
        'sharedPrefixReuse': all(((trials.get(k) or {}).get('cachedPromptTokens') or 0) >= 0.8 * fresh_tok for k in ('reusedLong', 'reusedLong2')),
        'conversationAppendReuse': all(((trials.get(k) or {}).get('cachedPromptTokens') or 0) >= 0.8 * ((trials.get('appendTurn1') or {}).get('promptTokens') or 8192)
                                       for k in ('appendTurn2', 'appendTurn3')),
        'concurrentMultiProfile': bool((conc.get('round1Cold') or {}).get('allComplete') and (conc.get('round2WarmFollowup') or {}).get('allComplete')),
        'nativeHermes': bool((hermes.get('chat') or {}).get('passed') and (hermes.get('fileToolReadback') or {}).get('passed')
                             and (hermes.get('concurrentProfiles') or {}).get('passed')) if hermes else None,
    }
    receipt['gates'] = gates
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(receipt, indent=2) + '\n', encoding='utf-8')
    print(f'[{args.variant_id}] DONE. Gates: {json.dumps(gates)}', flush=True)
    print(f'Receipt written to {args.output}', flush=True)


if __name__ == '__main__':
    if sys.argv[1:2] == ['_native_worker']:
        _, _, source, home, base, model, mode, *deps = sys.argv
        native_worker(Path(source), Path(home), base, model, mode, deps)
    else:
        main()
