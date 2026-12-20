"""Repeatable local inference quality and load measurements; no responses are persisted."""
import argparse
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from datetime import datetime, timezone
import importlib.util
import json
import os
from pathlib import Path
import socket
import subprocess
import tempfile
import threading
import time
import uuid

spec = importlib.util.spec_from_file_location('qualification', Path(__file__).with_name('hermes-local-inference-qualification.py'))
q = importlib.util.module_from_spec(spec)
spec.loader.exec_module(q)


def percentile(values, p):
    values = sorted(x for x in values if x is not None)
    if not values:
        return None
    pos = (len(values) - 1) * p / 100
    lo = int(pos)
    hi = min(lo + 1, len(values) - 1)
    return round(values[lo] + (values[hi] - values[lo]) * (pos - lo), 2)


def score_exact(answer, expected):
    return answer.strip() == expected


def score_json(answer, expected):
    try:
        return json.loads(answer) == expected
    except (ValueError, TypeError):
        return False


def stats(values):
    return {f'p{p}': percentile(values, p) for p in (50, 90, 99)}


def native_worker(source, home, base, model, deps):
    import sys
    sys.path[:0] = [str(source), *deps]
    os.environ.update(HERMES_HOME=str(home), HERMES_NO_DOTENV='1', NO_COLOR='1')
    from run_agent import AIAgent
    from hermes_constants import resolve_reasoning_config
    nonce = uuid.uuid4().hex
    (home / 'a.txt').write_text(nonce, encoding='ascii')
    effort = os.environ.pop('ASSISTANT_QUALITY_MANAGED_REASONING', None)
    if effort:
        # Hermes' managed llamacpp route through the ACP agent, with the same per-model
        # reasoning override Assistant writes when it binds the model.
        from acp_adapter.session import SessionManager
        from hermes_cli.config import save_config
        from hermes_constants import parse_reasoning_effort
        save_config({'model': {'provider': 'llamacpp', 'default': model}, 'local_runtime': {'enabled': True},
                     'agent': {'run_budget_seconds': 180, 'max_turns': 8, 'reasoning_overrides': {model: effort}}},
                    strip_defaults=False)
        agent = SessionManager()._make_agent(session_id=str(uuid.uuid4()), cwd=str(home), enabled_toolsets=['file'])
        if (str(agent.base_url).rstrip('/') != base + '/v1' or agent.model != model
                or agent.reasoning_config != parse_reasoning_effort(effort)):
            raise RuntimeError('ACP did not resolve the managed model with the requested reasoning override')
    else:
        agent = AIAgent(model=model, provider='custom', api_mode='chat_completions', base_url=base + '/v1',
                        api_key='no-key-required', enabled_toolsets=['file'], max_iterations=8, max_tokens=1024,
                        reasoning_config=resolve_reasoning_config({'agent': {'reasoning_effort': 'low'}}, model),
                        quiet_mode=True, skip_memory=True, skip_context_files=True, skip_background_review=True,
                        run_budget_seconds=180)
    result = agent.run_conversation(f'Use read_file to read {home.joinpath("a.txt").as_posix()}, then use write_file to write its exact contents to {home.joinpath("b.txt").as_posix()}, then read that second file and reply with its exact contents.')
    messages = result.get('messages') or []
    tools = [m for m in messages if m.get('role') == 'tool']
    passed = (result.get('completed') is True and len(tools) >= 3 and
              home.joinpath('b.txt').exists() and home.joinpath('b.txt').read_text().strip() == nonce and
              nonce in str(tools[-1].get('content')) and nonce in (result.get('final_response') or ''))
    print('QUALITY ' + json.dumps({'passed': passed, 'toolResultCount': len(tools)}), flush=True)


def native_check(args, root, base, alias):
    managed = bool(args.runtime_dir)
    home = root if managed else root / 'hermes'
    if not managed:
        home.mkdir()
    essentials = {'PATH', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'TEMP', 'TMP', 'PATHEXT'}
    env = {k: v for k, v in os.environ.items() if k.upper() in essentials}
    for key in ('HOME', 'USERPROFILE', 'XDG_CONFIG_HOME', 'APPDATA', 'LOCALAPPDATA'):
        env[key] = str(home)
    if managed:
        env['ASSISTANT_QUALITY_MANAGED_REASONING'] = args.reasoning_effort
    cmd = [str(args.hermes_python), '-I', str(Path(__file__).resolve()), '--native-worker', str(args.hermes_source), str(home), base, alias, *map(str, args.hermes_deps)]
    result = subprocess.run(cmd, cwd=home, env=env, capture_output=True, text=True, encoding='utf-8', errors='replace', timeout=240)
    for line in reversed(result.stdout.splitlines()):
        if result.returncode == 0 and line.startswith('QUALITY '):
            return json.loads(line[8:])
    return {'passed': False, 'workerExitCode': result.returncode}


# Managed runs send the route's credential and the reasoning effort Hermes would send.
ROUTE = {}


def measure(base, alias, prompt, max_tokens=160):
    return q.stream(base, alias, [{'role': 'user', 'content': prompt}], max_tokens=max_tokens,
                    **{key: value for key, value in ROUTE.items() if key in {'api_key', 'reasoning_effort'}})


def run_load(base, alias, seconds, name):
    started = time.monotonic()
    rows = []
    while time.monotonic() - started < seconds:
        metrics, _ = measure(base, alias, f'{name}: List 30 distinct practical ways to organize a small workshop. Explain each briefly.')
        rows.append(metrics)
    return rows


def summarize(rows):
    rates = [r['decodeTokensPerSecond'] for r in rows]
    return {'turns': len(rows), 'completed': sum(r['complete'] for r in rows),
            'decodeTokensPerSecond': stats(rates), 'firstVisibleMs': stats([r['firstVisibleMs'] for r in rows]),
            'wallMs': stats([r['wallMs'] for r in rows]),
            'firstHalfDecodeP50': percentile(rates[:len(rates)//2], 50),
            'secondHalfDecodeP50': percentile(rates[len(rates)//2:], 50)}


def tokenize(base, text):
    route = f"/tokenize?model={ROUTE['model']}" if ROUTE.get('model') else '/tokenize'
    body = {'content': text, **({'model': ROUTE['model']} if ROUTE.get('model') else {})}
    with q.request(base, route, body, api_key=ROUTE.get('api_key')) as response:
        return len(json.load(response)['tokens'])


def long_test(base, alias, max_tokens=160):
    filler = 'The archive contains ordinary records about weather, gardens, travel, and household supplies. '
    block = filler * 10
    unit = tokenize(base, block)
    count = max(1, int(59000 / unit))
    facts = ['amber-731', 'violet-824', 'cedar-516']
    sections = [block * (count // 3), block * (count // 3), block * (count - 2 * (count // 3))]
    prefix = ''.join(f'Secret marker {i + 1} is {fact}.\n{section}' for i, (fact, section) in enumerate(zip(facts, sections)))
    tokens = tokenize(base, prefix)
    prompt = prefix + '\nReturn the three secret markers in order separated by commas, with no spaces.'
    first, answer = measure(base, alias, prompt, max_tokens)
    second, answer2 = measure(base, alias, prompt, max_tokens)
    return {'inputTokens': tokens, 'factsCorrect': sum(f in answer for f in facts),
            'reusedFactsCorrect': sum(f in answer2 for f in facts), 'factsTotal': len(facts),
            'first': first, 'reused': second}


def run_suite(args, receipt, root, base, alias, samples, psutil):
    cases = [('What is 17 times 13? Reply only with the number.', '221'),
             ('Mira put the blue key in the left drawer and the red key on the shelf. Where is the blue key? Reply only with the location.', 'left drawer'),
             ('A train leaves at 14:20 and travels for 95 minutes. Reply only with the arrival time in 24-hour HH:MM.', '15:55')]
    scores, visible = [], []
    for prompt, expected in cases:
        metrics, answer = measure(base, alias, prompt, args.answer_max_tokens)
        scores.append(metrics['complete'] and score_exact(answer, expected))
        visible.append(metrics['firstVisibleMs'])
    metrics, answer = measure(base, alias, 'Return only a JSON object with keys "name" and "count", values "pear" and 3.',
                              args.answer_max_tokens)
    visible.append(metrics['firstVisibleMs'])
    native = [native_check(args, root, base, alias) for _ in range(args.native_trials)]
    receipt['quality'] = {'exactPassed': sum(scores), 'exactTotal': len(scores),
                          'jsonPassed': metrics['complete'] and score_json(answer, {'name': 'pear', 'count': 3}),
                          'nativeTools': native[0], 'firstVisibleMs': visible}
    if args.native_trials > 1:
        receipt['quality']['nativeToolTrials'] = {'passed': sum(row['passed'] for row in native), 'total': len(native)}
    receipt['sustained'] = summarize(run_load(base, alias, args.sustain_seconds, 'conversation'))
    concurrent_start = time.monotonic()
    with ThreadPoolExecutor(max_workers=3) as pool:
        futures = [pool.submit(run_load, base, alias, args.concurrency_seconds, name) for name in ('conversation', 'worker1', 'worker2')]
        receipt['concurrency'] = {name: summarize(f.result()) for name, f in zip(('conversation', 'worker1', 'worker2'), futures)}
    concurrent_end = time.monotonic()
    concurrent_samples = [s for s in samples if concurrent_start <= s[0] <= concurrent_end]
    required = max(4 * 1024**3, int(psutil.virtual_memory().total * .3))
    receipt['concurrencyMemory'] = {'minimumAvailableRamBytes': min((s[5] for s in concurrent_samples), default=None), 'reserveBytes': required, 'reserveMet': min(s[5] for s in concurrent_samples) >= required if concurrent_samples else None, 'peakRssBytes': max((s[1] for s in concurrent_samples), default=None), 'peakVramBytes': max((s[4] for s in concurrent_samples if s[4] is not None), default=None)}
    receipt['near64k'] = long_test(base, alias, args.answer_max_tokens)


def memory_summary(samples, psutil):
    reserve = max(4 * 1024**3, int(psutil.virtual_memory().total * .3))
    return {'rssBytes': stats([s[1] for s in samples]), 'vramBytes': stats([s[4] for s in samples]),
            'peakRssBytes': max((s[1] for s in samples), default=None), 'peakVramBytes': max((s[4] for s in samples if s[4] is not None), default=None),
            'minimumAvailableRamBytes': min((s[5] for s in samples), default=None), 'reserveBytes': reserve,
            'reserveMet': bool(samples) and min(s[5] for s in samples) >= reserve,
            'firstHalfRssP50': percentile([s[1] for s in samples[:len(samples)//2]], 50), 'secondHalfRssP50': percentile([s[1] for s in samples[len(samples)//2:]], 50)}


@contextmanager
def managed_server(args, variant, receipt, psutil):
    """Start the pinned engine through Hermes' own router in a disposable home inside the PM store."""
    binding = variant['managed']
    with tempfile.TemporaryDirectory(prefix='assistant-managed-quality-', dir=args.runtime_dir) as tmp:
        root = Path(tmp)
        device_uuid = q.nvidia(args.nvidia_device)[1]
        with q.managed_environment(args, root, {'CUDA_VISIBLE_DEVICES': device_uuid}):
            import pm.paths  # noqa: F401  Load the PM submodule used by Hermes' pin resolver.
            from hermes_cli.local_runtime import binaries, bootstrap, presets
            from hermes_cli.local_runtime.endpoint import managed_root
            engine = binaries.installed_engine('cuda', allow_outdated=False)
            if (engine is None or engine.tag != binding['engineTag']
                    or q.runtime_bundle(engine.binary.parent)['bundleSha256'] != binding['engineBundleSha256']):
                raise RuntimeError('The disposable PM store must contain the pinned engine')
            receipt['runtimeSha256'] = q.sha256(engine.binary)
            receipt['runtimeBundleSha256'] = binding['engineBundleSha256']
            models = bootstrap.models_dir()
            models.mkdir(parents=True, exist_ok=True)
            os.link(args.weight[0], models / binding['preset']['model'])
            with socket.socket() as reservation:
                reservation.bind(('127.0.0.1', 0))
                port = reservation.getsockname()[1]
            model_id = binding['modelId']
            try:
                supervisor = bootstrap.ensure_local_runtime({'local_runtime': {'enabled': True, 'backend': 'cuda', 'port': port}})
                endpoint = managed_root()
                if supervisor is None or endpoint is None or endpoint[0] != f'http://127.0.0.1:{port}':
                    raise RuntimeError('Hermes did not publish the pinned managed runtime')
                served = presets.read_preset_decisions().get(model_id)
                served_keys = {name: Path(val).name if name in q.PRESET_PATH_KEYS else val
                               for name, val in (served.keys if served else {}).items()}
                if served_keys != binding['preset']:
                    raise RuntimeError('Hermes rendered a different launch preset')
                supervisor.load_model(model_id)
                ROUTE.update(api_key=endpoint[1], model=model_id, reasoning_effort=args.reasoning_effort)
                yield root, endpoint[0], model_id, psutil.Process(supervisor.proc.pid)
            finally:
                bootstrap.shutdown_local_runtime()


def main():
    import sys
    if len(sys.argv) > 1 and sys.argv[1] == '--native-worker':
        native_worker(Path(sys.argv[2]), Path(sys.argv[3]), sys.argv[4], sys.argv[5], sys.argv[6:])
        return
    parser = argparse.ArgumentParser()
    parser.add_argument('variant')
    runtime = parser.add_mutually_exclusive_group(required=True)
    runtime.add_argument('--server', type=Path)
    runtime.add_argument('--runtime-dir', type=Path, help='Disposable Hermes PM store for a managed run')
    parser.add_argument('--reasoning-effort', choices=q.MANAGED_REASONING_EFFORTS,
                        help='Managed only: the Hermes per-model reasoning override to exercise')
    parser.add_argument('--nvidia-device', default='0')
    parser.add_argument('--weight', required=True, type=Path, action='append')
    parser.add_argument('--hermes-python', required=True, type=Path)
    parser.add_argument('--hermes-source', required=True, type=Path)
    parser.add_argument('--hermes-deps', type=Path, action='append', default=[])
    parser.add_argument('--output', required=True, type=Path)
    parser.add_argument('--sustain-seconds', type=int, default=600)
    parser.add_argument('--concurrency-seconds', type=int, default=300)
    parser.add_argument('--native-trials', type=int, default=1, help='Repeat the native tool task to estimate reliability')
    parser.add_argument('--answer-max-tokens', type=int, default=160,
                        help='Generation allowance for scored answers; reasoning modes need room before visible text')
    args = parser.parse_args()
    if bool(args.runtime_dir) != bool(args.reasoning_effort):
        parser.error('A managed run requires --reasoning-effort, and an external run does not take it')
    if args.native_trials < 1:
        parser.error('--native-trials must be positive')
    import psutil
    catalog = json.loads(q.CATALOG.read_text(encoding='utf-8'))
    candidate, variant = next((c, v) for c in catalog['candidates'] for v in c['variants'] if v['id'] == args.variant)
    if args.runtime_dir:
        if not variant.get('managed') or len(args.weight) != 1:
            parser.error('A managed run requires a managed single-file variant')
        args.runtime_dir = args.runtime_dir.resolve()
        args.hermes_source = args.hermes_source.resolve()
        args.hermes_deps = [path.resolve() for path in args.hermes_deps]
        args.weight = [path.resolve() for path in args.weight]
    else:
        runtime_hashes = {'qwen35-4b-upstream-q8': '0f8ec28998ac8f3eb2648d6432ef176817c44e6e81aa5d54ec95d331e76ef781', 'bonsai25-prism-mtp-q8': '9b486d30733d9cd25fedf91cf9e9b2ed69d9e4ccaf2624c9680e05a4216148a2', 'inkling2-unsloth-dspark-q8': '283a8d362ea7dd16e14c276d7b4a530e0456117489c599dc91e145cc3fd1c10a'}
        runtime_digest = q.sha256(args.server)
        if runtime_digest != runtime_hashes[args.variant]:
            raise ValueError('Runtime executable digest mismatch')
    for path, expected in zip(args.weight, variant['weights'], strict=True):
        if q.sha256(path) != expected['sha256']:
            raise ValueError('Weight digest mismatch')
    receipt = {'schemaVersion': 1, 'variantId': args.variant, 'recordedAt': datetime.now(timezone.utc).isoformat(),
               'runtimeRevision': variant['runtimeRevision'], 'weightsSha256': [w['sha256'] for w in variant['weights']],
               'sustainSeconds': args.sustain_seconds, 'concurrencySeconds': args.concurrency_seconds,
               'answerMaxTokens': args.answer_max_tokens}
    if args.runtime_dir:
        receipt['provisioning'] = 'hermes-managed'
        receipt['reasoning'] = {'profile': 'model-override', 'effort': args.reasoning_effort}
        with managed_server(args, variant, receipt, psutil) as (root, base, alias, process):
            stop = threading.Event()
            samples = []
            sampler = threading.Thread(target=q.sample, args=(psutil, process, lambda: q.nvidia(args.nvidia_device)[-1], stop, samples))
            sampler.start()
            try:
                run_suite(args, receipt, root, base, alias, samples, psutil)
            finally:
                stop.set()
                sampler.join()
                receipt['memory'] = memory_summary(samples, psutil)
    else:
        receipt['runtimeSha256'] = runtime_digest
        with socket.socket() as s:
            s.bind(('127.0.0.1', 0))
            port = s.getsockname()[1]
        base = f'http://127.0.0.1:{port}'
        alias = candidate['modelAlias']
        with tempfile.TemporaryDirectory(prefix='quality-') as tmp:
            root = Path(tmp)
            cmd = [str(args.server), *variant['args'], '--model', str(args.weight[0]), '--host', '127.0.0.1', '--port', str(port), '--alias', alias, '--ctx-size', '196608', '--parallel', '3']
            for flag, weight in zip(variant['extraWeightFlags'], args.weight[1:], strict=True):
                cmd.extend([flag, str(weight)])
            env = {k: v for k, v in os.environ.items() if not k.upper().startswith('LLAMA_ARG_')}
            with (root / 'server.log').open('wb') as log:
                server = subprocess.Popen(cmd, cwd=args.server.parent, env=env, stdout=log, stderr=subprocess.STDOUT)
                stop = threading.Event()
                samples = []
                sampler = threading.Thread(target=q.sample, args=(psutil, psutil.Process(server.pid), lambda: q.nvidia('0')[-1], stop, samples))
                sampler.start()
                try:
                    q.wait_for_server(base, server)
                    run_suite(args, receipt, root, base, alias, samples, psutil)
                finally:
                    stop.set()
                    sampler.join()
                    server.terminate()
                    try:
                        server.wait(timeout=10)
                    except subprocess.TimeoutExpired:
                        server.kill()
                        server.wait()
                    receipt['memory'] = memory_summary(samples, psutil)
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(receipt, indent=2) + '\n', encoding='utf-8', newline='\n')

if __name__ == '__main__':
    main()
