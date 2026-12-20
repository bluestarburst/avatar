"""Run pinned alternative local inference engines (Strata) against the qualification workload."""

import argparse
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import shutil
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


def sha256(path):
    with path.open('rb') as file:
        return hashlib.file_digest(file, 'sha256').hexdigest()


def artifact(path):
    return {'bytes': path.stat().st_size, 'sha256': sha256(path)}


def canonical_sha256(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(',', ':')).encode()).hexdigest()


def directory_bundle(root):
    files = [{'path': file.relative_to(root).as_posix(), **artifact(file)}
             for file in sorted(root.rglob('*')) if file.is_file()]
    return {'bundleBytes': sum(file['bytes'] for file in files), 'bundleSha256': canonical_sha256(files)}


def milliseconds(seconds):
    return round(seconds * 1000, 1)


def request(base, route, body=None, timeout=300):
    payload = json.dumps(body).encode() if body is not None else None
    return HTTP.open(Request(base + route, payload, {'Content-Type': 'application/json'}), timeout=timeout)


def get_json(base, route):
    with request(base, route, timeout=5) as response:
        return json.load(response)


def stream(base, model, messages):
    begin = time.monotonic()
    first = visible = last = None
    usage, timings, parts = {}, {}, []
    complete = False
    with request(base, '/v1/chat/completions', {
        'model': model, 'messages': messages, 'stream': True, 'max_tokens': 160,
        'temperature': 0, 'cache_prompt': True, 'stream_options': {'include_usage': True},
    }) as response:
        for raw in response:
            if not raw.startswith(b'data:'):
                continue
            event = raw[5:].strip()
            if event == b'[DONE]':
                complete = True
                break
            chunk = json.loads(event)
            usage.update(chunk.get('usage') or {})
            timings.update(chunk.get('timings') or {})
            delta = (chunk.get('choices') or [{}])[0].get('delta') or {}
            content = delta.get('content') or ''
            if content or delta.get('reasoning_content') or delta.get('reasoning'):
                last = time.monotonic()
                first = first or last
                if content.strip():
                    visible = visible or last
                parts.append(content)
    completion = usage.get('completion_tokens')
    cached = (usage.get('prompt_tokens_details') or {}).get('cached_tokens', timings.get('cache_n'))
    reasoning_tokens = (usage.get('completion_tokens_details') or {}).get('reasoning_tokens')
    decode = ((completion - 1) / (last - first)
              if completion and completion > 1 and first is not None and last > first else None)
    row = {
        'complete': complete,
        'firstVisibleMs': milliseconds(visible - begin) if visible else None,
        'firstDeltaMs': milliseconds(first - begin) if first else None,
        'wallMs': milliseconds(time.monotonic() - begin),
        'promptTokens': usage.get('prompt_tokens'), 'completionTokens': completion,
        'cachedPromptTokens': cached, 'decodeTokensPerSecond': round(decode, 2) if decode else None,
    }
    if reasoning_tokens is not None:
        row['reasoningTokens'] = reasoning_tokens
    return row, ''.join(parts)


def native_worker(source, home, base, model, deps):
    os.environ.update(HERMES_HOME=str(home), HERMES_NO_DOTENV='1', NO_COLOR='1')
    sys.path[:0] = [str(source), *deps]
    from run_agent import AIAgent
    from hermes_constants import resolve_reasoning_config

    first = None

    def visible(text, *_args, **_kwargs):
        nonlocal first
        if first is None and isinstance(text, str) and text.strip():
            first = time.monotonic()

    agent = AIAgent(model=model, provider='custom', api_mode='chat_completions', base_url=base + '/v1',
                    api_key='no-key-required', enabled_toolsets=['file'], max_iterations=4, max_tokens=1024,
                    reasoning_config=resolve_reasoning_config({'agent': {'reasoning_effort': 'low'}}, model),
                    quiet_mode=True, skip_memory=True, skip_context_files=True, skip_background_review=True,
                    run_budget_seconds=120, stream_delta_callback=visible)
    nonce = uuid4().hex
    (home / 'sample.txt').write_text(nonce, encoding='ascii')
    results = {}
    for test, prompt, expected in (
        ('chat', 'Reply with only this exact text: HELLO_ASSISTANT', 'HELLO_ASSISTANT'),
        ('fileToolReadback', f'Use read_file to read {home.joinpath("sample.txt").as_posix()}. '
                             'Reply with only the exact text in that file.', nonce),
    ):
        first = None
        begin = time.monotonic()
        result = agent.run_conversation(prompt)
        messages = result.get('messages') or []
        tool_readback = any(m.get('role') == 'tool' and nonce in str(m.get('content')) for m in messages)
        reply = (result.get('final_response') or '').strip()
        matches = reply == expected if test == 'chat' else bool(re.search(rf'\b{nonce}\b', reply))
        passed = result.get('completed') is True and first is not None and matches
        results[test] = {
            'passed': passed and (test == 'chat' or tool_readback),
            'completed': result.get('completed') is True, 'expectedReply': matches,
            'firstVisibleMs': milliseconds(first - begin) if first else None,
            'wallMs': milliseconds(time.monotonic() - begin),
        }
        if test == 'fileToolReadback':
            results[test]['nonceInToolResult'] = tool_readback
            results[test]['toolResultCount'] = sum(m.get('role') == 'tool' for m in messages)
    print('QUALIFICATION ' + json.dumps(results), flush=True)


def hermes_checks(args, root, base, model):
    home = root / 'hermes'
    home.mkdir()
    essentials = {'PATH', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'TEMP', 'TMP', 'TMPDIR', 'PATHEXT', 'LANG', 'LC_ALL'}
    env = {key: value for key, value in os.environ.items() if key.upper() in essentials}
    for key in ('HOME', 'USERPROFILE', 'XDG_CONFIG_HOME', 'APPDATA', 'LOCALAPPDATA'):
        env[key] = str(home)
    command = [str(args.hermes_python), '-I', str(Path(__file__).resolve()), '_native_worker',
               str(args.hermes_source), str(home), base, model, *map(str, args.hermes_deps)]
    child = subprocess.run(command, cwd=home, env=env, capture_output=True, text=True,
                           encoding='utf-8', errors='replace', timeout=280)
    for line in reversed(child.stdout.splitlines()):
        if child.returncode == 0 and line.startswith('QUALIFICATION '):
            return json.loads(line[14:])
    tail = [re.sub(r'[A-Za-z]:\\[^\s"\']+', '<path>', ln)[:160]
            for ln in (child.stderr or '').splitlines()[-4:] if ln.strip()]
    return {'chat': {'passed': False}, 'fileToolReadback': {'passed': False},
            'workerExitCode': child.returncode, 'workerStderrTail': tail}


def nvidia(device):
    output = subprocess.check_output(['nvidia-smi', '-i', device, '--format=csv,noheader,nounits',
                                      '--query-gpu=name,uuid,driver_version,memory.total,memory.used'],
                                     text=True, timeout=5)
    name, uuid, driver, total, used = (field.strip() for field in output.strip().split(','))
    return name, uuid, driver, int(total) * MIB, int(used) * MIB


def architecture():
    arch = platform.machine().lower()
    return {'amd64': 'x64', 'x86_64': 'x64', 'aarch64': 'arm64'}.get(arch, arch)


def hardware(args, psutil):
    os_name = platform.system().lower()
    host = {'os': {'darwin': 'macos'}.get(os_name, os_name), 'osRelease': platform.release(),
            'osVersion': platform.version(), 'arch': architecture(), 'backend': 'cuda',
            'accelerator': None, 'cpu': args.cpu_model or platform.processor() or None,
            'totalRamBytes': psutil.virtual_memory().total, 'totalVramBytes': None,
            'memoryKind': 'dedicated', 'driver': None}
    name, uuid, driver, total, _ = nvidia(args.nvidia_device)
    host.update(accelerator=name, totalVramBytes=total, driver=driver)
    device_env = {'CUDA_VISIBLE_DEVICES': uuid}
    read_vram = lambda: nvidia(uuid)[-1]
    return host, device_env, read_vram


def sample(psutil, process, read_vram, stop, samples, io_peaks):
    observers = {}
    while not stop.is_set():
        rss = private = 0
        cpu = 0.0
        try:
            processes = [process, *process.children(recursive=True)]
        except psutil.Error:
            break
        for child in processes:
            child = observers.setdefault(child.pid, child)
            try:
                mem = child.memory_info()
                rss += mem.rss
                private += getattr(mem, 'private', 0)
                cpu += child.cpu_percent()
                io = child.io_counters()
                io_peaks[child.pid] = (io.read_bytes, io.read_count, child.name())
            except psutil.Error:
                continue
        try:
            vram = read_vram()
        except (OSError, ValueError, subprocess.SubprocessError):
            vram = None
        total_read_bytes = sum(v[0] for v in io_peaks.values())
        total_read_count = sum(v[1] for v in io_peaks.values())
        samples.append((time.monotonic(), rss, private, cpu, vram, psutil.virtual_memory().available,
                        total_read_bytes, total_read_count))
        stop.wait(0.25)


def memory_summary(samples, idle, baseline_vram, baseline_ram, install_bytes, idle_io_bytes, io_peaks):
    peak_ram = max((x[1] for x in samples), default=None)
    private = max((x[2] for x in samples), default=None) if os.name == 'nt' else None
    minimum_ram = min((x[5] for x in samples), default=None)
    peak_vram = max((x[4] for x in samples if x[4] is not None), default=None)
    total_read_bytes = max((x[6] for x in samples), default=sum(v[0] for v in io_peaks.values()))
    total_read_count = max((x[7] for x in samples), default=sum(v[1] for v in io_peaks.values()))
    added = lambda value: max(0, value - baseline_vram) if value is not None and baseline_vram is not None else None
    post_load_read = (max(0, total_read_bytes - idle_io_bytes)
                      if total_read_bytes is not None and idle_io_bytes is not None else None)
    return {'installBytes': install_bytes, 'idleRamBytes': idle[1] if idle else None, 'peakRamBytes': peak_ram,
            'peakPrivateCommitBytes': private, 'peakCpuPercentOfOneCore': max((x[3] for x in samples), default=None),
            'minimumAvailableRamBytes': minimum_ram,
            'peakSystemRamDeltaBytes': max(0, baseline_ram - minimum_ram) if minimum_ram is not None else None,
            'baselineVramBytes': baseline_vram,
            'idleVramBytes': added(idle[4]) if idle else None,
            'peakVramBytes': added(peak_vram),
            'totalProcessReadBytes': total_read_bytes,
            'totalProcessReadCount': total_read_count,
            'loadProcessReadBytes': idle_io_bytes,
            'inferenceProcessReadBytes': post_load_read}


def run_trials(base, alias, launch_time, repeat):
    trials = {}
    paragraph = ('The studio measures memory, throughput, and latency for local models using identical prompts. '
                 'It records runtime settings and versions for every comparison. ')
    for label, count, start in [('coldShort', 8, 1), ('warmShort', 8, 9), ('freshLong', repeat, 2),
                                ('reusedLong', repeat, 12), ('reusedLong2', repeat, 23)]:
        started_after_launch = milliseconds(time.monotonic() - launch_time)
        prefix = 'Short benchmark. ' if label.endswith('Short') else 'Long benchmark. '
        trials[label], _ = stream(base, alias, [
            {'role': 'system', 'content': prefix + paragraph * count},
            {'role': 'user', 'content': f'List 100 lunch ideas, one sentence each, starting with number {start}.'},
        ])
        if label == 'coldShort' and trials[label]['firstVisibleMs'] is not None:
            trials[label]['firstVisibleFromLaunchMs'] = round(started_after_launch + trials[label]['firstVisibleMs'], 1)
    return trials


def wait_for_strata(base, server):
    deadline = time.monotonic() + 240
    while time.monotonic() < deadline and server.poll() is None:
        try:
            health = get_json(base, '/health')
            if health.get('status') == 'ok' and health.get('loaded') is True:
                return health
        except (URLError, HTTPError, OSError, ValueError):
            pass
        time.sleep(0.25)
    raise RuntimeError('Strata server failed to become healthy')


def ensure_tokenizer(engine_exe, control_root, weight_path, dest_dir):
    if (dest_dir / 'vocab.json').is_file():
        return
    export_dir = dest_dir.with_name(dest_dir.name + '-export')
    shutil.rmtree(export_dir, ignore_errors=True)
    export_dir.mkdir(parents=True, exist_ok=True)
    subprocess.run([str(engine_exe), '--export-tokenizer', str(weight_path), str(export_dir)],
                   cwd=engine_exe.parent, check=True, capture_output=True, text=True, timeout=60)
    control_py = control_root / 'python' / 'python.exe'
    tok_script = control_root / 'tools' / 'inkling_tokenizer.py'
    subprocess.run([str(control_py), str(tok_script),
                    '--hf-json', str(export_dir / 'tokenizer.hf.json'),
                    '--template', str(export_dir / 'chat_template.jinja'),
                    '--out', str(dest_dir)],
                   cwd=control_root, check=True, capture_output=True, text=True, timeout=60)


def parse_strata_placement(log_text, metrics_json):
    placement = {}
    if metrics_json:
        engine_info = metrics_json.get('engine') or {}
        for key in ('vram', 'vram_free_mib', 'arena_mib', 'kv', 'drafter', 'images', 'batch_slots', 'version'):
            if key in engine_info and engine_info[key] is not None:
                placement[key] = engine_info[key]
        if metrics_json.get('totals'):
            placement['totals'] = metrics_json['totals']
        if metrics_json.get('conversation_cache'):
            placement['conversationCache'] = metrics_json['conversation_cache']
        requests = list(reversed(metrics_json.get('requests') or []))
        if requests:
            keys = ('prompt_tokens', 'prompt_read', 'reused', 'output_tokens', 'hit_rate', 'pcie_share',
                    'ram_blobs', 'file_blobs', 'file_mb', 'prompt_ms', 'decode_ms', 'decode_tok_s')
            placement['requestHistory'] = [{k: row.get(k) for k in keys if k in row} for row in requests]
    for line in log_text.splitlines():
        if line.startswith('INFO '):
            kv = {}
            for tok in line[5:].split():
                if '=' in tok:
                    k, v = tok.split('=', 1)
                    kv[k] = v
            if kv:
                placement['infoLine'] = kv
        elif any(w in line.lower() for w in ('expert', 'vram', 'ssd', 'offload', 'arena', 'kv ', 'kv:', 'layer', 'tier', 'cache')):
            if len(line) < 240 and not re.search(r'[A-Za-z]:\\', line):
                placement.setdefault('notes', []).append(line.strip())
    if 'notes' in placement:
        placement['notes'] = placement['notes'][:35]
    return placement


def execute(args, host, device_env, read_vram, psutil, receipt):
    with socket.socket() as reservation:
        reservation.bind(('127.0.0.1', 0))
        port = reservation.getsockname()[1]
    base = f'http://127.0.0.1:{port}'
    alias = args.model_alias
    control_py = args.control_root / 'python' / 'python.exe'
    baseline_vram = read_vram()
    baseline_ram = psutil.virtual_memory().available
    samples = []
    io_peaks = {}
    idle = None
    idle_io_bytes = None
    checks = receipt['checks']
    with tempfile.TemporaryDirectory(prefix='assistant-strata-qual-') as tmp:
        root = Path(tmp)
        tok_dir = args.tokenizer_dir or (root / 'tokenizer')
        ensure_tokenizer(args.engine_exe, args.control_root, args.weight, tok_dir)
        engine_args = [
            '--native', str(args.weight),
            '--max-context', str(args.context_tokens),
            '--parallel', '1',
            '--draft', 'off',
            '--gpu', args.nvidia_device,
        ]
        if args.kv:
            engine_args += ['--kv', args.kv]
        if args.kv_offload:
            engine_args += ['--kv-offload', args.kv_offload]
        if args.vram_experts_gb is not None:
            engine_args += ['--vram-experts-gb', f'{args.vram_experts_gb:g}']
        if args.ram_experts_gb is not None:
            engine_args += ['--ram-experts-gb', f'{args.ram_experts_gb:g}']
        if args.ssd_experts:
            engine_args += ['--ssd-experts']
        if args.vram_reserve_mib is not None:
            engine_args += ['--vram-reserve-mib', str(args.vram_reserve_mib)]

        engine_log_path = root / 'strata-engine.log'
        server_log_path = root / 'strata-server.log'
        cfg = {
            'arch': 'inkling2_loop',
            'backend': 'cuda',
            'exe': str(args.engine_exe),
            'lib_dirs': [str(args.engine_exe.parent)],
            'args': engine_args,
            'cwd': str(args.engine_exe.parent),
            'log': str(engine_log_path),
            'tokenizer': str(tok_dir),
            'model_name': alias,
            'parallel': 1,
            'fit_max_tokens': False,
            'strict_model': True,
            'open_browser': False,
        }
        if args.reasoning_effort is not None:
            cfg['reasoning_effort'] = args.reasoning_effort
        if args.reasoning_budget_tokens is not None:
            cfg['reasoning_budget_tokens'] = args.reasoning_budget_tokens
        if args.inkling_thinking_budget is not None:
            cfg['inkling_thinking_budget'] = args.inkling_thinking_budget

        cfg_path = root / 'strata-config.json'
        cfg_path.write_text(json.dumps(cfg, indent=2), encoding='utf-8')

        command = [
            str(control_py), '-s', '-m', 'serve.server',
            '--engine', 'strata',
            '--config', str(cfg_path),
            '--host', '127.0.0.1',
            '--port', str(port),
            '--no-api-key',
            '--no-fit-max-tokens',
            '--strict-model',
        ]
        env = {key: value for key, value in os.environ.items()
               if not key.upper().startswith(('STRATA_', 'PYTHON'))}
        env['PYTHONPATH'] = str(args.control_root)
        env['PYTHONNOUSERSITE'] = '1'
        env['STRATA_NO_PRESET'] = '1'
        env |= device_env

        with server_log_path.open('wb') as log:
            launch = time.monotonic()
            server = subprocess.Popen(command, cwd=args.control_root, env=env,
                                      stdout=log, stderr=subprocess.STDOUT)
            stop = threading.Event()
            sampler = threading.Thread(target=sample, args=(psutil, psutil.Process(server.pid),
                                                            read_vram, stop, samples, io_peaks))
            sampler.start()
            try:
                health = wait_for_strata(base, server)
                receipt['readyAfterLaunchMs'] = milliseconds(time.monotonic() - launch)
                models = get_json(base, '/v1/models').get('data') or []
                model_entry = next((m for m in models if m.get('id') == alias), {})
                receipt['servedContextTokens'] = health.get('max_context') or model_entry.get('max_model_len')
                checks['modelAlias'] = bool(model_entry)
                process = psutil.Process(server.pid)
                procs = [process, *process.children(recursive=True)]
                idle_ram = sum(item.memory_info().rss for item in procs)
                idle_io_bytes = sum(item.io_counters().read_bytes for item in procs)
                idle = (time.monotonic(), idle_ram, None, None, read_vram(), None)
                receipt['trials'] = run_trials(base, alias, launch, args.long_repeat)
                metrics_json = get_json(base, '/metrics')
                checks['hermes'] = hermes_checks(args, root, base, alias)
                checks['vision'] = None
                receipt['residencyReport'] = parse_strata_placement('', metrics_json)
            finally:
                stop.set()
                sampler.join()
                if server.poll() is None:
                    server.terminate()
                    try:
                        server.wait(timeout=15)
                    except subprocess.TimeoutExpired:
                        server.kill()
                        server.wait()
                receipt['envelope'] = memory_summary(samples, idle, baseline_vram, baseline_ram,
                                                     receipt['installBytes'], idle_io_bytes, io_peaks)
        elog = engine_log_path.read_text(encoding='utf-8', errors='replace') if engine_log_path.exists() else ''
        slog = server_log_path.read_text(encoding='utf-8', errors='replace') if server_log_path.exists() else ''
        parsed_extra = parse_strata_placement(elog + '\n' + slog, None)
        receipt.setdefault('residencyReport', {}).update(parsed_extra)
        checks['backend'] = bool(re.search(r'CUDA|RTX|NVIDIA|sm_\d+', elog + '\n' + slog, re.IGNORECASE))


def qualification_gates(receipt, context_tokens):
    trials, checks, envelope = (receipt[key] for key in ('trials', 'checks', 'envelope'))
    fresh = trials['freshLong']
    gates = {
        'modelAlias': checks['modelAlias'],
        'backend': checks['backend'],
        'servedContext': receipt.get('servedContextTokens') == context_tokens,
        'streaming': all(row['complete'] and row['firstVisibleMs'] is not None
                         and row['decodeTokensPerSecond'] is not None for row in trials.values()),
        'longPrompt': (fresh['promptTokens'] or 0) >= 8192,
        'prefixReuse': all((trials[key]['cachedPromptTokens'] or 0) >= 0.8 * (fresh['promptTokens'] or 8192)
                           for key in ('reusedLong', 'reusedLong2')),
        'nativeHermes': all(checks['hermes'][key]['passed'] for key in ('chat', 'fileToolReadback')),
        'vision': checks['vision'] is not False,
        'resources': all(envelope[key] is not None for key in ('peakRamBytes', 'idleRamBytes', 'installBytes',
                                                               'peakCpuPercentOfOneCore', 'minimumAvailableRamBytes',
                                                               'peakVramBytes', 'idleVramBytes'))
                     and bool(receipt['host']['totalVramBytes']),
    }
    return gates


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--variant-id', required=True)
    parser.add_argument('--engine-exe', type=Path, required=True)
    parser.add_argument('--control-root', type=Path, required=True)
    parser.add_argument('--weight', type=Path, required=True)
    parser.add_argument('--weight-source', required=True, help='e.g. ggml-org/Inkling-2-Mini-GGUF')
    parser.add_argument('--weight-quantization', required=True, help='e.g. IQ4_NL')
    parser.add_argument('--release', required=True, help='Strata release tag, e.g. v0.2.27')
    parser.add_argument('--tokenizer-dir', type=Path)
    parser.add_argument('--hermes-python', type=Path, required=True)
    parser.add_argument('--hermes-source', type=Path, required=True)
    parser.add_argument('--hermes-revision', required=True)
    parser.add_argument('--hermes-deps', type=Path, action='append', default=[])
    parser.add_argument('--placement', choices=['physical', 'constrained-placement', 'virtualized'], required=True)
    parser.add_argument('--context-tokens', type=int, default=65536)
    parser.add_argument('--long-repeat', type=int, default=400)
    parser.add_argument('--model-alias', default='inkling-2-mini')
    parser.add_argument('--kv', choices=['auto', 'fp16', 'fp8', 'k8v8', 'k8v4'])
    parser.add_argument('--kv-offload', choices=['auto', 'on', 'off'])
    parser.add_argument('--vram-experts-gb', type=float)
    parser.add_argument('--ram-experts-gb', type=float)
    parser.add_argument('--ssd-experts', action='store_true')
    parser.add_argument('--vram-reserve-mib', type=int)
    parser.add_argument('--reasoning-effort', choices=['none', 'low', 'medium', 'high'])
    parser.add_argument('--reasoning-budget-tokens', type=int)
    parser.add_argument('--inkling-thinking-budget', type=int)
    parser.add_argument('--cpu-model')
    parser.add_argument('--nvidia-device', default='0')
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    if args.output.exists():
        parser.error('Output receipt already exists')
    try:
        import psutil
    except ImportError:
        parser.error('Install psutil in the driver Python environment')
    args.engine_exe, args.control_root, args.weight, args.hermes_python, args.hermes_source = (
        p.resolve() for p in (args.engine_exe, args.control_root, args.weight, args.hermes_python, args.hermes_source)
    )
    if args.tokenizer_dir:
        args.tokenizer_dir = args.tokenizer_dir.resolve()
    args.hermes_deps = [p.resolve() for p in args.hermes_deps]

    measured_weight = artifact(args.weight)

    ver = subprocess.run([str(args.engine_exe), '--version'], capture_output=True, text=True, timeout=10, check=True)
    engine_ver = (ver.stdout + ver.stderr).strip().splitlines()[0]
    control_ver = (args.control_root / 'VERSION').read_text(encoding='utf-8').strip()
    control_commit = (args.control_root / 'COMMIT').read_text(encoding='utf-8').strip()
    engine_bundle = directory_bundle(args.engine_exe.parent)
    control_bundle = directory_bundle(args.control_root)

    host, device_env, read_vram = hardware(args, psutil)
    placement = 'virtualized' if 'microsoft' in platform.release().lower() else args.placement

    sanitized_args = [
        '--max-context', str(args.context_tokens), '--parallel', '1', '--draft', 'off', '--gpu', args.nvidia_device,
    ]
    if args.kv:
        sanitized_args += ['--kv', args.kv]
    if args.kv_offload:
        sanitized_args += ['--kv-offload', args.kv_offload]
    if args.vram_experts_gb is not None:
        sanitized_args += ['--vram-experts-gb', f'{args.vram_experts_gb:g}']
    if args.ram_experts_gb is not None:
        sanitized_args += ['--ram-experts-gb', f'{args.ram_experts_gb:g}']
    if args.ssd_experts:
        sanitized_args += ['--ssd-experts']
    if args.vram_reserve_mib is not None:
        sanitized_args += ['--vram-reserve-mib', str(args.vram_reserve_mib)]

    receipt = {
        'schemaVersion': 1,
        'engineId': 'strata',
        'candidateId': 'inkling2-mini',
        'variantId': args.variant_id,
        'evidenceKind': placement,
        'recordedAt': datetime.now(timezone.utc).isoformat(timespec='seconds'),
        'host': host,
        'runtime': {
            'release': args.release,
            'engineRevision': engine_ver,
            'controlVersion': control_ver,
            'controlCommit': control_commit,
            'engineExeSha256': sha256(args.engine_exe),
            'engineBundleBytes': engine_bundle['bundleBytes'],
            'engineBundleSha256': engine_bundle['bundleSha256'],
            'controlBundleBytes': control_bundle['bundleBytes'],
            'controlBundleSha256': control_bundle['bundleSha256'],
            'bundleBytes': engine_bundle['bundleBytes'] + control_bundle['bundleBytes'],
            'provisioning': 'external-loopback',
            'sanitizedEngineArgs': sanitized_args,
            'serverConfigOverrides': {
                k: v for k, v in (
                    ('reasoning_effort', args.reasoning_effort),
                    ('reasoning_budget_tokens', args.reasoning_budget_tokens),
                    ('inkling_thinking_budget', args.inkling_thinking_budget),
                ) if v is not None
            },
        },
        'hermes': {'revision': args.hermes_revision, 'runAgentSha256': sha256(args.hermes_source / 'run_agent.py')},
        'weights': [{
            'role': 'model',
            'source': args.weight_source,
            'quantization': args.weight_quantization,
            **measured_weight,
        }],
        'installBytes': engine_bundle['bundleBytes'] + control_bundle['bundleBytes'] + measured_weight['bytes'],
        'qualification': 'failed',
        'checks': {},
    }
    try:
        execute(args, host, device_env, read_vram, psutil, receipt)
        gates = receipt['gates'] = qualification_gates(receipt, args.context_tokens)
        if all(gates.values()):
            receipt['qualification'] = 'qualified' if placement == 'physical' else 'observed'
    except (OSError, ValueError, RuntimeError, KeyError, subprocess.SubprocessError) as error:
        receipt['errorType'] = type(error).__name__
        receipt['errorDetail'] = re.sub(r'[A-Za-z]:\\[^\s"\']+', '<path>', str(error))[:240]
    args.output.parent.mkdir(parents=True, exist_ok=True)
    with args.output.open('x', encoding='utf-8', newline='\n') as output:
        json.dump(receipt, output, indent=2, allow_nan=False)
        output.write('\n')
    print(f'{args.variant_id}: {receipt["qualification"]}; receipt at {args.output}')
    return 1 if receipt['qualification'] == 'failed' else 0


if __name__ == '__main__':
    if sys.argv[1:2] == ['_native_worker']:
        _, _, source, home, base, model, *deps = sys.argv
        native_worker(Path(source), Path(home), base, model, deps)
    else:
        raise SystemExit(main())
