"""Measure pinned llama.cpp fixtures and native Hermes turns on loopback."""

import argparse
import base64
from contextlib import contextmanager, nullcontext, suppress
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import shutil
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
from urllib.error import URLError
from urllib.parse import quote
from urllib.request import ProxyHandler, Request, build_opener
from unittest.mock import patch
from uuid import uuid4
import zlib


CATALOG = Path(__file__).resolve().parents[1] / 'docs/local-inference-qualification/candidates.json'
MIB = 1024 ** 2
HTTP = build_opener(ProxyHandler({}))
PRESET_PATH_KEYS = frozenset({'model', 'mmproj', 'model-draft'})
MANAGED_WEIGHT_KEYS = {'model': 'model', 'projector': 'mmproj'}
HERMES_MANAGED_REVISION = '0.23.5+a428f534'
HERMES_AGENT_SHA256 = '73efa221f42be96a41a6b8a1ee144caf47041e06f5c7d32b3bbd898d8dc250b2'
QUALIFICATION_PROMPT = 'List 100 lunch ideas, one sentence each, starting with number {start}.'
READINESS_PROMPT = 'Reply with only this exact text: Local inference is ready for fixture {start}.'
# Hermes' own effort vocabulary for a per-model ``agent.reasoning_overrides`` entry.
MANAGED_REASONING_EFFORTS = ('none', 'low', 'medium')


# A reasoning-override variant gates only the native check of each role it names.
NATIVE_ROLE_CHECKS = {'conversation': 'chat', 'workers': 'fileToolReadback'}


def variant_roles(variant):
    managed = variant.get('managed') or {}
    if managed.get('reasoningProfile') == 'model-override' and managed.get('roles'):
        return list(managed['roles'])
    return list(NATIVE_ROLE_CHECKS)


def reasoning_variant(variant, effort):
    """The catalog shape of a managed variant bound to a Hermes per-model reasoning override."""
    managed = variant['managed']
    return {**variant, 'id': f"{variant['id']}-reasoning-{effort}",
            'managed': {**managed, 'reasoningEffort': effort, 'reasoningProfile': 'model-override',
                        'roles': list(NATIVE_ROLE_CHECKS)}}


def sha256(path):
    with path.open('rb') as file:
        return hashlib.file_digest(file, 'sha256').hexdigest()


def artifact(path):
    return {'bytes': path.stat().st_size, 'sha256': sha256(path)}


def canonical_sha256(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(',', ':')).encode()).hexdigest()


def runtime_bundle(root):
    files = [{'path': file.relative_to(root).as_posix(), **artifact(file)}
             for file in sorted(root.rglob('*')) if file.is_file()]
    return {'bundleBytes': sum(file['bytes'] for file in files), 'bundleSha256': canonical_sha256(files)}


def request(base, route, body=None, timeout=300, api_key=None):
    payload = json.dumps(body).encode() if body is not None else None
    headers = {'Content-Type': 'application/json'}
    if api_key:
        headers['Authorization'] = 'Bearer ' + api_key
    return HTTP.open(Request(base + route, payload, headers), timeout=timeout)


def get_json(base, route, api_key=None, *, timeout=5):
    with request(base, route, timeout=timeout, api_key=api_key) as response:
        return json.load(response)


def stream(base, model, messages, *, api_key=None, max_tokens=160, reasoning_effort=None, visible_chunks=None):
    begin = time.monotonic()
    first = visible = last = None
    usage, timings, parts = {}, {}, []
    complete = False
    payload = {
        'model': model, 'messages': messages, 'stream': True, 'max_tokens': max_tokens,
        'temperature': 0, 'cache_prompt': True, 'stream_options': {'include_usage': True},
    }
    if reasoning_effort is not None:
        payload['reasoning_effort'] = reasoning_effort
    with request(base, '/v1/chat/completions', payload, api_key=api_key) as response:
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
                if content and visible_chunks is not None:
                    visible_chunks.append((milliseconds(last - begin), content))
                parts.append(content)
    completion = usage.get('completion_tokens')
    cached = (usage.get('prompt_tokens_details') or {}).get('cached_tokens', timings.get('cache_n'))
    decode = ((completion - 1) / (last - first)
              if completion and completion > 1 and first is not None and last > first else None)
    return {
        'complete': complete,
        'firstVisibleMs': milliseconds(visible - begin) if visible else None,
        'firstDeltaMs': milliseconds(first - begin) if first else None,
        'wallMs': milliseconds(time.monotonic() - begin),
        'promptTokens': usage.get('prompt_tokens'), 'completionTokens': completion,
        'cachedPromptTokens': cached, 'decodeTokensPerSecond': round(decode, 2) if decode else None,
    }, ''.join(parts)


def milliseconds(seconds):
    return round(seconds * 1000, 1)


def png_url(rgb):
    def chunk(kind, data):
        return struct.pack('>I', len(data)) + kind + data + struct.pack('>I', zlib.crc32(kind + data))

    png = b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', 128, 128, 8, 2, 0, 0, 0))
    png += chunk(b'IDAT', zlib.compress((b'\0' + bytes(rgb) * 128) * 128)) + chunk(b'IEND', b'')
    return 'data:image/png;base64,' + base64.b64encode(png).decode('ascii')


def native_worker(source, home, base, model, deps):
    # Run under the declared Hermes Python. The parent owns home cleanup after exit.
    os.environ.update(HERMES_HOME=str(home), HERMES_NO_DOTENV='1', NO_COLOR='1')
    sys.path[:0] = [str(source), *deps]
    from run_agent import AIAgent
    from hermes_constants import resolve_reasoning_config

    first = None

    def visible(text, *_args, **_kwargs):
        nonlocal first
        if first is None and isinstance(text, str) and text.strip():
            first = time.monotonic()

    managed = os.environ.pop('ASSISTANT_QUAL_MANAGED', None) == '1'
    override = os.environ.pop('ASSISTANT_QUAL_REASONING_OVERRIDE', None)
    if managed:
        import httpx
        from acp_adapter.session import SessionManager
        from hermes_cli.config import save_config
        from hermes_constants import parse_reasoning_effort

        agent_config = {'run_budget_seconds': 120, 'max_turns': 4}
        if override:
            # The same Hermes per-model setting Assistant writes when it binds the model.
            agent_config['reasoning_overrides'] = {model: override}
        save_config({
            'model': {'provider': 'llamacpp', 'default': model},
            'local_runtime': {'enabled': True},
            'agent': agent_config,
        }, strip_defaults=False)
        agent = SessionManager()._make_agent(session_id=str(uuid4()), cwd=str(home), enabled_toolsets=['file'])
        expected = parse_reasoning_effort(override) if override else None
        if str(agent.base_url).rstrip('/') != base + '/v1' or agent.model != model or agent.reasoning_config != expected:
            raise RuntimeError('ACP did not resolve the managed model with the expected reasoning profile')
        agent.stream_delta_callback = visible
        send = httpx.Client.send

        def trace(client, request, *args, **kwargs):
            if str(request.url) == base + '/v1/chat/completions':
                body = json.loads(request.content)
                wire.append({
                    'stream': body.get('stream'),
                    'reasoning_effort': body.get('reasoning_effort'),
                    'thinking_override': (body.get('chat_template_kwargs') or {}).get('enable_thinking'),
                    'toolSchemas': bool(body.get('tools')),
                })
            return send(client, request, *args, **kwargs)

        capture = patch.object(httpx.Client, 'send', trace)
    else:
        agent = AIAgent(model=model, provider='custom', api_mode='chat_completions', base_url=base + '/v1',
                        api_key='no-key-required', enabled_toolsets=['file'], max_iterations=4, max_tokens=1024,
                        reasoning_config=resolve_reasoning_config({'agent': {'reasoning_effort': 'low'}}, model),
                        quiet_mode=True, skip_memory=True, skip_context_files=True, skip_background_review=True,
                        run_budget_seconds=120, stream_delta_callback=visible)
        capture = nullcontext()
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
        wire = []
        with capture:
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
        if managed:
            results[test]['wire'] = wire
    print('QUALIFICATION ' + json.dumps(results), flush=True)


def isolated_environment(home):
    # Retain execution essentials and leave inherited provider credentials and profiles out.
    essentials = {
        'PATH', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'TEMP', 'TMP', 'TMPDIR', 'PATHEXT', 'LANG', 'LC_ALL',
        'PROGRAMFILES',  # NVIDIA's Windows utilities use this to resolve NVML.
    }
    env = {key: value for key, value in os.environ.items() if key.upper() in essentials}
    for key in ('HOME', 'USERPROFILE', 'XDG_CONFIG_HOME', 'APPDATA', 'LOCALAPPDATA'):
        env[key] = str(home)
    return env


def hermes_checks(args, root, base, model, *, managed=False, reasoning_override=None):
    home = root if managed else root / 'hermes'
    if not managed:
        home.mkdir()
    env = isolated_environment(home)
    if managed:
        env['ASSISTANT_QUAL_MANAGED'] = '1'
    if reasoning_override:
        env['ASSISTANT_QUAL_REASONING_OVERRIDE'] = reasoning_override
    command = [str(args.hermes_python), '-I', '-B', str(Path(__file__).resolve()), '_native_worker',
               str(args.hermes_source), str(home), base, model, *map(str, args.hermes_deps)]
    child = subprocess.run(command, cwd=home, env=env, capture_output=True, text=True,
                           encoding='utf-8', errors='replace', timeout=280)
    for line in reversed(child.stdout.splitlines()):
        if child.returncode == 0 and line.startswith('QUALIFICATION '):
            return json.loads(line[14:])
    return {'chat': {'passed': False}, 'fileToolReadback': {'passed': False},
            'workerExitCode': child.returncode}


def nvidia(device):
    output = subprocess.check_output(['nvidia-smi', '-i', device, '--format=csv,noheader,nounits',
                                      '--query-gpu=name,uuid,driver_version,memory.total,memory.used'],
                                     text=True, timeout=5)
    name, uuid, driver, total, used = (field.strip() for field in output.strip().split(','))
    return name, uuid, driver, int(total) * MIB, int(used) * MIB


def nvidia_compute_pids(device):
    output = subprocess.check_output(['nvidia-smi', '-i', device, '--format=csv,noheader,nounits',
                                      '--query-compute-apps=pid'], text=True, timeout=5)
    return {int(line) for line in output.splitlines() if line.strip().isdigit()}


def architecture():
    arch = platform.machine().lower()
    return {'amd64': 'x64', 'x86_64': 'x64', 'aarch64': 'arm64'}.get(arch, arch)


def hardware(args, psutil):
    os_name = platform.system().lower()
    host = {'os': {'darwin': 'macos'}.get(os_name, os_name), 'osRelease': platform.release(),
            'osVersion': platform.version(), 'arch': architecture(), 'backend': args.backend,
            'accelerator': args.accelerator, 'cpu': args.cpu_model or platform.processor() or None,
            'totalRamBytes': psutil.virtual_memory().total, 'totalVramBytes': None,
            'memoryKind': args.memory_kind, 'driver': args.accelerator_driver}
    device_env = {}
    if args.backend == 'cuda':
        name, uuid, driver, total, _ = nvidia(args.nvidia_device)
        host.update(accelerator=name, totalVramBytes=total, driver=driver)
        device_env = {'CUDA_VISIBLE_DEVICES': uuid}
        read_vram = lambda: nvidia(uuid)[-1]
    elif args.vram_used_file:
        host['totalVramBytes'] = int(args.vram_total_file.read_text())
        read_vram = lambda: int(args.vram_used_file.read_text())
    else:
        read_vram = lambda: None
    return host, device_env, read_vram


def verify_device(args):
    devices = subprocess.run([str(args.server), '--list-devices'], capture_output=True, text=True,
                             timeout=15, check=True)
    observed = re.search(rf'^\s*{re.escape(args.runtime_device)}:\s*(.+)$', devices.stdout + devices.stderr, re.M)
    if not observed or args.accelerator.casefold() not in observed[1].casefold():
        raise ValueError('Selected runtime device does not match the specified accelerator')


def sample(psutil, process, read_vram, stop, samples):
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
            except psutil.Error:
                continue
        try:
            vram = read_vram()
        except (OSError, ValueError, subprocess.SubprocessError):
            vram = None
        samples.append((time.monotonic(), rss, private, cpu, vram, psutil.virtual_memory().available))
        stop.wait(0.25)


def memory_summary(samples, idle, baseline_vram, baseline_ram, memory_kind, install_bytes):
    peak_ram = max((x[1] for x in samples), default=None)
    private = max((x[2] for x in samples), default=None) if os.name == 'nt' else None
    minimum_ram = min((x[5] for x in samples), default=None)
    peak_vram = max((x[4] for x in samples if x[4] is not None), default=None)
    added = lambda value: max(0, value - baseline_vram) if value is not None and baseline_vram is not None else None
    return {'installBytes': install_bytes, 'idleRamBytes': idle[1] if idle else None, 'peakRamBytes': peak_ram,
            'peakPrivateCommitBytes': private, 'peakCpuPercentOfOneCore': max((x[3] for x in samples), default=None),
            'minimumAvailableRamBytes': minimum_ram,
            'peakSystemRamDeltaBytes': max(0, baseline_ram - minimum_ram) if minimum_ram is not None else None,
            'baselineVramBytes': baseline_vram,
            'idleVramBytes': 0 if memory_kind == 'host' else added(idle[4]) if idle else None,
            'peakVramBytes': 0 if memory_kind == 'host' else added(peak_vram)}


def run_trials(base, alias, launch_time, repeat, *, api_key=None, max_tokens=160, reasoning_effort=None,
               user_prompt=QUALIFICATION_PROMPT):
    trials = {}
    paragraph = ('The studio measures memory, throughput, and latency for local models using identical prompts. '
                 'It records runtime settings and versions for every comparison. ')
    for label, count, start in [('coldShort', 8, 1), ('warmShort', 8, 9), ('freshLong', repeat, 2),
                                ('reusedLong', repeat, 12), ('reusedLong2', repeat, 23)]:
        started_after_launch = milliseconds(time.monotonic() - launch_time)
        prefix = 'Short benchmark. ' if label.endswith('Short') else 'Long benchmark. '
        trials[label], _ = stream(base, alias, [
            {'role': 'system', 'content': prefix + paragraph * count},
            {'role': 'user', 'content': user_prompt.format(start=start)},
        ], api_key=api_key, max_tokens=max_tokens, reasoning_effort=reasoning_effort)
        if label == 'coldShort' and trials[label]['firstVisibleMs'] is not None:
            trials[label]['firstVisibleFromLaunchMs'] = round(started_after_launch + trials[label]['firstVisibleMs'], 1)
    return trials


def vision_checks(base, alias, *, api_key=None, max_tokens=160, reasoning_effort=None):
    results = []
    for color, rgb in [('red', (255, 0, 0)), ('blue', (0, 0, 255))]:
        measurement, answer = stream(base, alias, [{'role': 'user', 'content': [
            {'type': 'text', 'text': 'What is the single dominant color? Reply with just the color.'},
            {'type': 'image_url', 'image_url': {'url': png_url(rgb)}},
        ]}], api_key=api_key, max_tokens=max_tokens, reasoning_effort=reasoning_effort)
        results.append(measurement['complete'] and answer.strip().lower().rstrip('.') == color)
    return all(results)


def wait_for_server(base, server):
    deadline = time.monotonic() + 180
    while time.monotonic() < deadline and server.poll() is None:
        try:
            if get_json(base, '/health').get('status') == 'ok':
                return get_json(base, '/props')
        except URLError:
            pass
        time.sleep(0.2)
    raise RuntimeError('llama-server failed to become healthy')


def execute(args, candidate, variant, host, device_env, read_vram, psutil, receipt):
    with socket.socket() as reservation:
        reservation.bind(('127.0.0.1', 0))
        port = reservation.getsockname()[1]
    base = f'http://127.0.0.1:{port}'
    alias = candidate['modelAlias']
    command = [str(args.server), *variant['args'], '--model', str(args.weight[0]), '--host', '127.0.0.1',
               '--port', str(port), '--alias', alias, '--ctx-size', str(variant['contextTokens']),
               '--parallel', '1', '-lv', '4']
    # Split GGUF shards ('model-part') load from the first file; only drafts and projectors take a flag.
    extras = [path for path, pin in zip(args.weight[1:], variant['weights'][1:], strict=True)
              if pin['role'] != 'model-part']
    for weight, flag in zip(extras, variant['extraWeightFlags'], strict=True):
        command.extend([flag, str(weight)])
    if args.backend == 'cpu':
        if '--spec-type' in variant['args'] or '--ctkd' in variant['args']:
            raise RuntimeError('Use a non-speculative preset for CPU qualification')
        command.extend(['--n-gpu-layers', '0'])
    elif args.runtime_device:
        command.extend(['--device', args.runtime_device])
    env = {key: value for key, value in os.environ.items() if not key.upper().startswith('LLAMA_ARG_')}
    baseline_vram = read_vram()
    baseline_ram = psutil.virtual_memory().available
    samples = []
    idle = None
    checks = receipt['checks']
    with tempfile.TemporaryDirectory(prefix='assistant-local-qualification-') as tmp:
        root = Path(tmp)
        log_path = root / 'llama.log'
        try:
            _run_server_trials(args, command, env, device_env, log_path, base, alias, variant, receipt, checks,
                               host, read_vram, psutil, samples, baseline_vram, baseline_ram, root)
        except BaseException:
            # Keep the server log for diagnosis; the temporary directory is about to be removed.
            with suppress(OSError):
                shutil.copyfile(log_path, args.output.with_suffix('.llama.log'))
            raise


def _run_server_trials(args, command, env, device_env, log_path, base, alias, variant, receipt, checks,
                       host, read_vram, psutil, samples, baseline_vram, baseline_ram, root):
    idle = None
    with log_path.open('wb') as log:
        launch = time.monotonic()
        server = subprocess.Popen(command, cwd=args.server.parent, env=env | device_env,
                                  stdout=log, stderr=subprocess.STDOUT)
        stop = threading.Event()
        sampler = threading.Thread(target=sample, args=(psutil, psutil.Process(server.pid),
                                                        read_vram, stop, samples))
        sampler.start()
        try:
            props = wait_for_server(base, server)
            receipt['readyAfterLaunchMs'] = milliseconds(time.monotonic() - launch)
            receipt['servedContextTokens'] = (props.get('default_generation_settings') or {}).get('n_ctx')
            checks['modelAlias'] = any(model.get('id') == alias for model in get_json(base, '/v1/models')['data'])
            process = psutil.Process(server.pid)
            idle_ram = sum(item.memory_info().rss for item in [process, *process.children(recursive=True)])
            idle = (time.monotonic(), idle_ram, None, None, read_vram(), None)
            receipt['trials'] = run_trials(base, alias, launch, variant['longRepeat'])
            checks['hermes'] = hermes_checks(args, root, base, alias)
            checks['vision'] = (vision_checks(base, alias) if '--mmproj' in variant['extraWeightFlags'] else None)
        finally:
            stop.set()
            sampler.join()
            if server.poll() is None:
                server.terminate()
                try:
                    server.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    server.kill()
                    server.wait()
            receipt['envelope'] = memory_summary(samples, idle, baseline_vram, baseline_ram,
                                                 host['memoryKind'], receipt['installBytes'])
    log = log_path.read_text(encoding='utf-8', errors='replace')
    offload = re.findall(r'offloaded (\d+)/(\d+) layers to (?:GPU|device)', log, re.IGNORECASE)
    # Old releases vary log wording, so omission for an accelerator requires review.
    checks['gpuLayersOffloaded'] = max((int(count) for count, _ in offload), default=0)
    backend_marker = {'cuda': 'CUDA', 'metal': 'Metal', 'vulkan': 'Vulkan', 'rocm': '(?:ROCm|HIP)'}.get(args.backend)
    checks['backend'] = (checks['gpuLayersOffloaded'] == 0 if args.backend == 'cpu' else
                         bool(checks['gpuLayersOffloaded'] and re.search(backend_marker, log, re.IGNORECASE)))


def qualification_gates(receipt, variant):
    trials, checks, envelope = (receipt[key] for key in ('trials', 'checks', 'envelope'))
    fresh = trials['freshLong']
    gates = {
        'modelAlias': checks['modelAlias'], 'backend': checks['backend'],
        'servedContext': receipt['servedContextTokens'] == variant['contextTokens'],
        'streaming': all(row['complete'] and row['firstVisibleMs'] is not None
                         and row['decodeTokensPerSecond'] is not None for row in trials.values()),
        'longPrompt': (fresh['promptTokens'] or 0) >= 8192,
        'prefixReuse': all((trials[key]['cachedPromptTokens'] or 0) >= 0.8 * (fresh['promptTokens'] or 8192)
                           for key in ('reusedLong', 'reusedLong2')),
        'nativeHermes': all(checks['hermes'][NATIVE_ROLE_CHECKS[role]]['passed'] for role in variant_roles(variant)),
        'vision': checks['vision'] is not False,
        'resources': all(envelope[key] is not None for key in ('peakRamBytes', 'idleRamBytes', 'installBytes',
                                                               'peakCpuPercentOfOneCore', 'minimumAvailableRamBytes')),
    }
    if receipt['host']['memoryKind'] == 'dedicated':
        gates['resources'] &= all(envelope[key] is not None for key in ('peakVramBytes', 'idleVramBytes'))
        gates['resources'] &= bool(receipt['host']['totalVramBytes'])
    return gates


@contextmanager
def managed_environment(args, root, device_env):
    old_env = os.environ.copy()
    old_path = sys.path[:]
    env = isolated_environment(root)
    cuda_cache = args.runtime_dir / 'qualification-cuda-cache'
    cuda_cache.mkdir(exist_ok=True)
    try:
        os.environ.clear()
        os.environ.update(env)
        os.environ.update(HERMES_HOME=str(root), HERMES_RUNTIME_DIR=str(args.runtime_dir),
                          HERMES_NO_DOTENV='1', NO_COLOR='1', CUDA_CACHE_PATH=str(cuda_cache))
        os.environ.update(device_env)
        sys.path[:0] = [str(args.hermes_source), *map(str, args.hermes_deps)]
        yield
    finally:
        sys.path[:] = old_path
        os.environ.clear()
        os.environ.update(old_env)


def execute_managed(args, variant, host, device_env, read_vram, psutil, receipt):
    binding = variant['managed']
    with tempfile.TemporaryDirectory(prefix='assistant-managed-qualification-', dir=args.runtime_dir) as tmp:
        root = Path(tmp)
        with managed_environment(args, root, device_env):
            import pm.paths  # Load the PM submodule used by Hermes' pin resolver.
            from hermes_cli.local_runtime import binaries, bootstrap, catalog, presets
            from hermes_cli.local_runtime.endpoint import managed_root
            from hermes_cli.local_runtime.gguf import model_id_from_stem
            from hermes_cli.version_info import get_version_info

            if get_version_info().base_version != binding['hermesRelease']:
                raise RuntimeError('The executing Hermes release does not match the pin')
            engine = binaries.installed_engine(args.backend, allow_outdated=False)
            if engine is None or engine.tag != binding['engineTag'] or binaries.pinned_tag(args.backend) != engine.tag:
                raise RuntimeError('The disposable PM store must contain the pinned engine')
            receipt['runtime'] = {
                'revision': server_revision(engine.binary), **artifact(engine.binary),
                **runtime_bundle(engine.binary.parent), 'device': None, 'provisioning': 'hermes-managed',
            }
            if (receipt['runtime']['revision'] != variant['runtimeRevision']
                    or receipt['runtime']['bundleSha256'] != binding['engineBundleSha256']):
                raise RuntimeError('Installed engine bytes do not match the managed pin')

            models = bootstrap.models_dir()
            staged = {}
            for weight, original in zip(receipt['weights'], args.weight, strict=True):
                key = MANAGED_WEIGHT_KEYS[weight['role']]
                folder = models if key == 'model' else bootstrap.assets_dir()
                folder.mkdir(parents=True, exist_ok=True)
                filename = binding['preset'][key]
                if Path(filename).name != filename or not filename.lower().endswith('.gguf'):
                    raise ValueError('A staged asset must use a GGUF basename')
                staged[key] = folder / filename
                os.link(original, staged[key])
            match = catalog.find_entry_for_model(binding['modelId'])
            catalog_id = match[0].id if match else None
            catalog_quant = match[1].quant if match else None
            if (bootstrap.staged_models() != [staged['model']]
                    or model_id_from_stem(staged['model'].stem) != binding['modelId']
                    or catalog_id != binding.get('catalogEntry') or catalog_quant != binding.get('catalogQuant')):
                raise RuntimeError('Hermes did not recognize the expected staged model')
            if match:
                files = match[0].download_files(match[1])
                expected_files = [(path.name, path.stat().st_size) for path in staged.values()]
                if [(asset.local or Path(asset.path).name, asset.size_bytes) for asset in files] != expected_files:
                    raise RuntimeError('The staged model and projector do not match the native catalog descriptors')
            receipt['installBytes'] = receipt['runtime']['bundleBytes'] + sum(w['bytes'] for w in receipt['weights'])
            with socket.socket() as reservation:
                reservation.bind(('127.0.0.1', 0))
                port = reservation.getsockname()[1]
            config = {'local_runtime': {'enabled': True, 'backend': args.backend, 'port': port}}
            baseline_vram, baseline_ram = read_vram(), psutil.virtual_memory().available
            checks = receipt['checks']
            stop, samples, idle, sampler = threading.Event(), [], None, None
            model_id = binding['modelId']
            launch = time.monotonic()
            try:
                supervisor = bootstrap.ensure_local_runtime(config)
                endpoint = managed_root()
                if supervisor is None or bootstrap.serving_engine() != engine or endpoint is None:
                    raise RuntimeError('Hermes did not publish the pinned managed runtime')
                base, key = endpoint
                if base != f'http://127.0.0.1:{port}':
                    raise RuntimeError('Hermes published a different endpoint')
                process = psutil.Process(supervisor.proc.pid)
                sampler = threading.Thread(target=sample, args=(psutil, process, read_vram, stop, samples))
                sampler.start()
                served = presets.read_preset_decisions().get(model_id)
                if served is None or not served.keys:
                    raise RuntimeError('Hermes did not provide a served launch preset')
                served_keys = {name: Path(val).name if name in PRESET_PATH_KEYS else val
                               for name, val in served.keys.items()}
                checks['managedPreset'] = (
                    served_keys == binding['preset'] and served.window == variant['contextTokens']
                    and not served.spilled and all(Path(served.keys[key]) == path for key, path in staged.items())
                )
                receipt['managed'] = {
                    'hermesRelease': binding['hermesRelease'], 'engineTag': engine.tag, 'modelId': model_id,
                    'window': served.window, 'managedPresetSha256': canonical_sha256(served_keys),
                }
                if match:
                    receipt['managed'].update(catalogEntry=catalog_id, catalogQuant=catalog_quant)
                if binding.get('reasoningProfile') == 'model-override':
                    receipt['managed'].update(reasoningEffort=binding['reasoningEffort'],
                                              reasoningProfile='model-override', roles=variant_roles(variant))
                if not checks['managedPreset']:
                    raise RuntimeError('Hermes rendered a different launch preset')
                supervisor.load_model(model_id)
                props = get_json(base, '/props?model=' + quote(model_id, safe=''), api_key=key, timeout=60)
                receipt['readyAfterLaunchMs'] = milliseconds(time.monotonic() - launch)
                receipt['servedContextTokens'] = (props.get('default_generation_settings') or {}).get('n_ctx')
                checks['modelAlias'] = supervisor.models().get(model_id) in {'loaded', 'ready'}
                children = process.children(recursive=True)
                idle_ram = sum(item.memory_info().rss for item in [process, *children])
                idle = (time.monotonic(), idle_ram, None, None, read_vram(), None)
                compute_pids = nvidia_compute_pids(device_env['CUDA_VISIBLE_DEVICES'])
                checks['nvidiaComputeChild'] = any(
                    child.pid in compute_pids and Path(child.exe()) == engine.binary for child in children
                )
                receipt['trials'] = run_trials(base, model_id, launch, variant['longRepeat'],
                                               api_key=key, max_tokens=binding['maxTokensPerTrial'],
                                               reasoning_effort=binding['reasoningEffort'],
                                               user_prompt=binding['userPrompt'])
                profile = binding.get('reasoningProfile', 'implicit')
                if profile not in {'implicit', 'model-override'} or (
                        profile == 'implicit' and binding['reasoningEffort'] != 'medium'):
                    raise ValueError('Unsupported managed reasoning profile')
                checks['hermes'] = hermes_checks(
                    args, root, base, model_id, managed=True,
                    reasoning_override=binding['reasoningEffort'] if profile == 'model-override' else None)
                chat_wire = checks['hermes']['chat'].get('wire') or []
                tool_wire = checks['hermes']['fileToolReadback'].get('wire') or []
                expected_effort = binding['reasoningEffort']
                checks['nativeReasoningProfile'] = (
                    any(row['stream'] is True and row['reasoning_effort'] == expected_effort for row in chat_wire)
                    and any(row['stream'] is True and row['reasoning_effort'] == expected_effort
                            and row['toolSchemas'] for row in tool_wire)
                    and all(row['thinking_override'] is None for row in chat_wire + tool_wire)
                )
                checks['vision'] = (vision_checks(base, model_id, api_key=key, reasoning_effort=expected_effort)
                                    if 'mmproj' in staged else None)
            finally:
                stop.set()
                if sampler is not None:
                    sampler.join()
                children = process.children(recursive=True) if sampler is not None else []
                bootstrap.shutdown_local_runtime()
                _, remaining = psutil.wait_procs(children, timeout=10)
                if remaining:
                    raise RuntimeError('Hermes model children still running after shutdown')
                receipt['envelope'] = memory_summary(samples, idle, baseline_vram, baseline_ram,
                                                     host['memoryKind'], receipt['installBytes'])

            log = supervisor.log_path.read_text(encoding='utf-8', errors='replace')
            offload = re.findall(r'offloaded (\d+)/(\d+) layers to (?:GPU|device)', log, re.IGNORECASE)
            checks['gpuLayersOffloaded'] = max((int(count) for count, _ in offload), default=None)
            checks['backend'] = (checks['nvidiaComputeChild']
                                 and receipt['envelope']['idleVramBytes'] >= receipt['weights'][0]['bytes'])


def server_revision(binary):
    version = subprocess.run([str(binary), '--version'], capture_output=True, text=True, timeout=10,
                             check=True, cwd=binary.parent)
    match = re.search(r'build (\d+), commit ([0-9a-f]+)', version.stdout + version.stderr)
    return f'b{match[1]}-{match[2]}' if match else None


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('variant', help='Variant ID from the pinned candidate catalog')
    parser.add_argument('--catalog', type=Path, default=CATALOG)
    runtime = parser.add_mutually_exclusive_group(required=True)
    runtime.add_argument('--server', type=Path, help='llama-server executable for an external fixture')
    runtime.add_argument('--runtime-dir', type=Path, help='Disposable Hermes PM store for a managed run')
    parser.add_argument('--weight', type=Path, action='append', required=True, help='Primary, then draft or projector')
    parser.add_argument('--hermes-python', type=Path, required=True)
    parser.add_argument('--hermes-source', type=Path, required=True)
    parser.add_argument('--hermes-revision', required=True)
    parser.add_argument('--hermes-deps', type=Path, action='append', default=[])
    parser.add_argument('--backend', choices=['cuda', 'metal', 'vulkan', 'rocm', 'cpu'], required=True)
    parser.add_argument('--placement', choices=['physical', 'constrained-placement', 'virtualized'], required=True)
    parser.add_argument('--memory-kind', choices=['dedicated', 'unified', 'host'], required=True)
    parser.add_argument('--reasoning-effort', choices=MANAGED_REASONING_EFFORTS,
                        help='Bind a managed variant to this Hermes per-model reasoning override')
    parser.add_argument('--readiness-only', action='store_true',
                        help='Measure a bounded managed readiness prompt and record supplemental evidence')
    parser.add_argument('--accelerator', help='Actual accelerator model for Metal, Vulkan or ROCm')
    parser.add_argument('--accelerator-driver', help='Driver version for non-CUDA accelerators')
    parser.add_argument('--runtime-device', help='Device ID from llama-server --list-devices for Metal, Vulkan or ROCm')
    parser.add_argument('--cpu-model')
    parser.add_argument('--nvidia-device', default='0', help='NVIDIA index or GPU UUID')
    parser.add_argument('--vram-used-file', type=Path, help='Live VRAM counter in bytes for non-CUDA dedicated GPUs')
    parser.add_argument('--vram-total-file', type=Path, help='Total VRAM counter in bytes for non-CUDA dedicated GPUs')
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    if args.output.exists():
        parser.error('Output receipt already exists')
    if (args.backend == 'cpu') != (args.memory_kind == 'host'):
        parser.error('Use host memory for CPU runs and dedicated or unified memory for accelerator runs')
    if args.backend == 'cuda' and args.memory_kind != 'dedicated':
        parser.error('CUDA qualification currently supports dedicated GPUs')
    if args.backend in ('metal', 'vulkan', 'rocm') and not (args.accelerator and args.runtime_device):
        parser.error('Specify the tested accelerator model and its runtime device ID')
    if args.runtime_device and args.backend in ('cuda', 'cpu'):
        parser.error('Use --nvidia-device for CUDA or omit the runtime device for CPU')
    if bool(args.vram_used_file) != bool(args.vram_total_file):
        parser.error('Provide both VRAM counter paths')
    try:
        import psutil
    except ImportError:
        parser.error('Install psutil in the driver Python environment')
    args.hermes_python, args.hermes_source = args.hermes_python.resolve(), args.hermes_source.resolve()
    if args.server:
        args.server = args.server.resolve()
    if args.runtime_dir:
        args.runtime_dir = args.runtime_dir.resolve()
    args.weight = [path.resolve() for path in args.weight]
    args.hermes_deps = [path.resolve() for path in args.hermes_deps]
    catalog = json.loads(args.catalog.read_text(encoding='utf-8'))
    if catalog['schemaVersion'] != 1:
        parser.error('Unsupported candidate catalog version')
    variants = [(candidate, variant) for candidate in catalog['candidates'] for variant in candidate['variants']]
    matches = [(candidate, variant) for candidate, variant in variants if variant['id'] == args.variant]
    if len(matches) != 1:
        parser.error('Variant ID must identify exactly one catalog entry')
    candidate, variant = matches[0]
    managed = variant.get('managed')
    if bool(args.runtime_dir) != bool(managed):
        parser.error('Use --runtime-dir for a managed variant and --server for an external variant')
    if managed and managed.get('reasoningProfile', 'implicit') == 'model-override' and (
            managed.get('reasoningEffort') not in MANAGED_REASONING_EFFORTS
            or not set(managed.get('roles') or ()) or set(managed['roles']) - set(NATIVE_ROLE_CHECKS)):
        parser.error('A reasoning-override variant needs a Hermes effort and the roles it covers')
    if args.reasoning_effort:
        if not managed or managed.get('reasoningProfile', 'implicit') != 'implicit':
            parser.error('--reasoning-effort requires a managed variant with the implicit profile')
        variant = reasoning_variant(variant, args.reasoning_effort)
        managed = variant['managed']
    if args.readiness_only:
        if not managed:
            parser.error('--readiness-only requires a managed variant')
        variant = {**variant, 'id': f"{variant['id']}-readiness", 'scope': 'readiness',
                   'managed': {**managed, 'maxTokensPerTrial': 2048, 'userPrompt': READINESS_PROMPT}}
    elif managed and (managed['maxTokensPerTrial'] != 160 or managed['userPrompt'] != QUALIFICATION_PROMPT):
        parser.error('Managed qualification requires the standard streaming workload')
    agent_digest = sha256(args.hermes_source / 'run_agent.py')
    if managed and (args.backend != 'cuda' or args.hermes_revision != HERMES_MANAGED_REVISION
                    or agent_digest != HERMES_AGENT_SHA256
                    or [weight['role'] for weight in variant['weights']] not in (['model'], ['model', 'projector'])):
        parser.error('Managed qualification requires the pinned Hermes source, CUDA, and a staged model with optional projector')
    if len(args.weight) != len(variant['weights']):
        parser.error('Provide the complete ordered weight set')
    weights = []
    for path, pin in zip(args.weight, variant['weights'], strict=True):
        measured = artifact(path)
        if any(measured[key] != pin[key] for key in ('bytes', 'sha256')):
            parser.error(f'Weight does not match catalog pin for {pin["role"]}')
        weights.append(pin)
    if args.server and server_revision(args.server) != variant['runtimeRevision']:
        parser.error('Server build and commit do not match the runtime pin')
    if args.runtime_device:
        try:
            verify_device(args)
        except (ValueError, subprocess.SubprocessError) as error:
            parser.error(f'Cannot verify runtime device ({type(error).__name__})')
    host, device_env, read_vram = hardware(args, psutil)
    placement = args.placement
    if 'microsoft' in platform.release().lower():
        placement = 'virtualized'
    elif variant.get('constrainedPlacement') and placement == 'physical':
        placement = 'constrained-placement'
    # Use a dedicated runtime directory, so shell tools or unrelated installs do not inflate the envelope.
    receipt = {
        'schemaVersion': 1, 'candidateId': candidate['id'], 'variantId': variant['id'], 'evidenceKind': placement,
        'presetSha256': canonical_sha256(variant),
        'recordedAt': datetime.now(timezone.utc).isoformat(timespec='seconds'), 'host': host,
        'hermes': {'revision': args.hermes_revision, 'runAgentSha256': agent_digest},
        'weights': weights,
        'qualification': 'failed', 'checks': {},
    }
    if args.readiness_only:
        receipt['scope'] = 'readiness'
    try:
        if managed:
            execute_managed(args, variant, host, device_env, read_vram, psutil, receipt)
        else:
            runtime = {'revision': variant['runtimeRevision'], **artifact(args.server),
                       **runtime_bundle(args.server.parent)}
            receipt['runtime'] = {**runtime, 'device': args.runtime_device, 'provisioning': 'external-loopback'}
            receipt['installBytes'] = runtime['bundleBytes'] + sum(weight['bytes'] for weight in weights)
            execute(args, candidate, variant, host, device_env, read_vram, psutil, receipt)
        gates = receipt['gates'] = qualification_gates(receipt, variant)
        if managed:
            gates['managedPreset'] = receipt['checks']['managedPreset']
            gates['nativeReasoningProfile'] = receipt['checks']['nativeReasoningProfile']
        if all(gates.values()):
            receipt['qualification'] = 'qualified' if placement == 'physical' and not args.readiness_only else 'observed'
    except (OSError, ValueError, RuntimeError, KeyError, subprocess.SubprocessError) as error:
        # Write type only. Upstream errors can contain paths, prompts, and tool output.
        if 'installBytes' not in receipt:
            parser.exit(1, f'Qualification preparation failed ({type(error).__name__})\n')
        receipt['errorType'] = type(error).__name__
    args.output.parent.mkdir(parents=True, exist_ok=True)
    with args.output.open('x', encoding='utf-8', newline='\n') as output:
        json.dump(receipt, output, indent=2, allow_nan=False)
        output.write('\n')
    print(f'{args.variant}: {receipt["qualification"]}; receipt at {args.output}')
    return 1 if receipt['qualification'] == 'failed' else 0


if __name__ == '__main__':
    if sys.argv[1:2] == ['_native_worker']:
        _, _, source, home, base, model, *deps = sys.argv
        native_worker(Path(source), Path(home), base, model, deps)
    else:
        raise SystemExit(main())
