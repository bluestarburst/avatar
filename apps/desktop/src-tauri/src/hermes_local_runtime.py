"""Assistant's llama.cpp engine controls over Hermes' public local-models API.

Hermes owns the llama.cpp runtime: engine install, the catalog and its fit
math, downloads, the router-mode llama-server and its per-model presets.
Assistant reaches it only through the dashboard's own ``/api/local-models/*``
routes, over loopback, with the dashboard session token Hermes was started
with. The serving endpoint is Hermes' built-in ``llamacpp`` provider.
Nothing here reads Hermes internals. Profile ``config.yaml`` (a Hermes-
documented file) may be rewritten only to keep a stale loopback ``base_url``
on the live router port after a restart.
"""

import asyncio
import json
import os
import re
import subprocess
import sys
import threading
import time
from pathlib import Path
from urllib.parse import quote, urlencode, urlsplit
import urllib.error
import urllib.request

from hermes_models import AdapterValidationError, bind_model_settings

PROVIDER = 'llamacpp'
API = '/api/local-models'
BACKENDS = ('cpu', 'cuda', 'vulkan', 'metal', 'hip')
MIN_CONTEXT = 65536
# Assistant roles and the Hermes profiles that serve them.
WORKLOAD_PROFILES = {'conversation': ('assistant-companion',), 'workers': ('default',), 'vision': ('default',),
                     'both': ('assistant-companion', 'default')}
WORKLOADS = tuple(WORKLOAD_PROFILES)
# Hermes sizes each model's window, KV cache, offload and draft through
# the presets it generates, and publishes no route to override them. Requested
# load options are validated; context that Hermes already grants is reported as
# applied, and every other key is blocked with an explicit reason (never a
# silent unapplied list).
LOAD_OPTION_KEYS = (
    'contextTokens', 'gpuLayers', 'keepAliveSeconds', 'kvCacheType', 'cpuMoeLayers',
    'draftMode', 'draftTokens', 'flashAttention', 'cpuTensors',
)
LOAD_OPTIONS_BLOCKED_REASON = (
    'Hermes plans these llama.cpp settings itself from the model and free memory '
    '(MTP draft, KV cache, flash attention, weight placement) and publishes no route to override them'
)
ACTIVATE_TIMEOUT_S = 240.0
# The oldest llama.cpp build Assistant's curated models are qualified on: Qwen4's ``qwen4``
# pre-tokenizer arrived in b12969. Hermes 0.23.5 ships a b12144 pin, and a Hermes (re)install
# restores whatever pin that release shipped.
QUALIFIED_ENGINE = 12969
PIN_TIMEOUT_S = 120
_TAG_RE = re.compile(r'^b?([0-9]{4,6})$')
_engine_lock = threading.Lock()
_qualified_pin_checked = False
_PROFILE_ID_RE = re.compile(r'^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$')
_MODEL_ID_RE = re.compile(r'^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,159}$')
_JOB_ID_RE = re.compile(r'^[A-Za-z0-9_-]{1,64}$')
_REPO_RE = re.compile(r'^[A-Za-z0-9][A-Za-z0-9._-]{0,95}/[A-Za-z0-9][A-Za-z0-9._-]{0,95}$')
_GGUF_PATH_RE = re.compile(r'^[A-Za-z0-9][A-Za-z0-9._/-]{0,255}\.gguf$')

_dashboard_base = None
# Loopback calls never go through a configured HTTP proxy.
_LOOPBACK = urllib.request.build_opener(urllib.request.ProxyHandler({}))


class LocalModelsError(Exception):
    """A non-2xx answer from Hermes' local-models API."""

    def __init__(self, status, detail):
        super().__init__(detail)
        self.status = status
        self.detail = detail


def qualified():
    from hermes_companion import qualified_release

    return qualified_release()


def loopback_base_url(base_url):
    try:
        url = urlsplit(base_url)
        return (url.scheme == 'http' and url.hostname == '127.0.0.1' and bool(url.port)
                and url.path == '/v1' and not (url.username or url.password or url.query or url.fragment)
                and url.netloc == f'127.0.0.1:{url.port}')
    except (TypeError, ValueError):
        return False


def bind_dashboard(base_url):
    """Records the loopback origin of the dashboard serving this plugin."""
    global _dashboard_base
    url = urlsplit(base_url)
    if url.scheme != 'http' or url.hostname not in {'127.0.0.1', 'localhost'} or not url.port:
        raise AdapterValidationError('Local model controls answer only on the loopback dashboard')
    _dashboard_base = f'http://127.0.0.1:{url.port}'


def _call(method, path, body=None, query=None, timeout=30):
    if _dashboard_base is None:
        raise AdapterValidationError('Hermes local models are unavailable outside the native dashboard')
    token = os.environ.get('HERMES_DASHBOARD_SESSION_TOKEN', '')
    url = _dashboard_base + API + path + ('?' + urlencode(query) if query else '')
    data = None if body is None else json.dumps(body).encode()
    request = urllib.request.Request(url, data=data, method=method, headers={
        'Authorization': f'Bearer {token}', 'Accept': 'application/json',
        **({'Content-Type': 'application/json'} if data is not None else {})})
    try:
        with _LOOPBACK.open(request, timeout=timeout) as response:
            raw = response.read()
    except urllib.error.HTTPError as error:
        try:
            detail = json.loads(error.read() or b'{}').get('detail')
        except (ValueError, AttributeError):
            detail = None
        raise LocalModelsError(error.code, detail if isinstance(detail, str) else f'Hermes answered {error.code}') from None
    return json.loads(raw) if raw else {}


def managed_endpoint():
    """Hermes' built-in llamacpp provider endpoint, or None while it is not serving."""
    from hermes_cli.runtime_provider import resolve_runtime_provider

    try:
        runtime = resolve_runtime_provider(requested=PROVIDER)
    except Exception:
        return None
    base_url = runtime.get('base_url')
    if runtime.get('source') != 'local-runtime' or not base_url:
        return None
    if not loopback_base_url(base_url) or not runtime.get('api_key'):
        raise AdapterValidationError('Hermes did not establish an authenticated loopback model endpoint')
    return {'base_url': base_url, 'api_key': runtime['api_key']}


def _catalog_context(base_root, api_key, model_id, timeout_s=5.0):
    """Configured context advertised by the router's ``/v1/models`` list."""
    if not model_id:
        return None
    request = urllib.request.Request(
        base_root.rstrip('/') + '/v1/models',
        headers={'Authorization': f'Bearer {api_key}'},
    )
    try:
        with _LOOPBACK.open(request, timeout=timeout_s) as response:
            payload = json.loads(response.read())
    except (OSError, ValueError, urllib.error.HTTPError):
        return None
    for row in payload.get('data') or []:
        if row.get('id') != model_id:
            continue
        context = row.get('context_length')
        if type(context) is int and context >= MIN_CONTEXT:
            return context
    return None


def _probe_loopback_props(base_root, api_key, timeout_s=5.0, model_id=None):
    """Served context of a router model, read from llama-server's /props.

    Hermes' shared router answers bare ``/props`` with ``n_ctx: 0`` while no
    instance is attached. Asking ``/props?model=…`` can also block for a long
    swap when ``--models-max 1``. Prefer the live props value when present;
    otherwise fall back to the router's advertised ``context_length``.
    """
    path = '/props' + ('?model=' + quote(model_id, safe='') if model_id else '')
    if not loopback_base_url(base_root.rstrip('/') + '/v1'):
        raise AdapterValidationError('The local model server must bind to loopback 127.0.0.1')
    request = urllib.request.Request(base_root.rstrip('/') + path, headers={'Authorization': f'Bearer {api_key}'})
    try:
        with _LOOPBACK.open(request, timeout=timeout_s) as response:
            payload = json.loads(response.read())
    except (OSError, ValueError) as error:
        catalog = _catalog_context(base_root, api_key, model_id, timeout_s=timeout_s)
        if catalog is not None:
            return catalog
        raise AdapterValidationError('The local model server did not report its context') from error
    context = (payload.get('default_generation_settings') or {}).get('n_ctx')
    if type(context) is not int or context < MIN_CONTEXT:
        catalog = _catalog_context(base_root, api_key, model_id, timeout_s=timeout_s)
        if catalog is not None:
            return catalog
        raise AdapterValidationError('The selected model served less than the required 64K context')
    return context


def verify_managed_context(endpoint, model_id):
    # Model swaps on a one-slot router can exceed a few seconds; keep the props
    # probe short and rely on /v1/models when the instance is still loading.
    return _probe_loopback_props(
        endpoint['base_url'].removesuffix('/v1'),
        endpoint['api_key'],
        timeout_s=8.0,
        model_id=model_id,
    )


def _status():
    return _call('GET', '/status')


def _catalog():
    return _call('GET', '/catalog').get('models', [])


def profile_model_backend():
    current = _status()
    if not current.get('runtime_installed') or current.get('runtime_backend') not in BACKENDS:
        raise AdapterValidationError('Install the Hermes local engine from Models first')
    return current['runtime_backend']


def job_status(row):
    kind = row.get('kind')
    state = row.get('status') if row.get('status') in {'running', 'paused', 'done', 'error'} else 'error'
    result = {'status': 'ok', 'jobId': row['job_id'], 'kind': kind, 'state': state, 'phase': row.get('phase') or '',
              'doneBytes': int(row.get('done_bytes') or 0), 'totalBytes': row.get('total_bytes'),
              'canResume': bool(row.get('can_resume')), 'canPause': bool(row.get('can_pause'))}
    if kind == 'runtime-install':
        if row.get('target') in BACKENDS:
            result['backend'] = row['target']
    elif row.get('model_id') or row.get('target'):
        result['modelId'] = row.get('model_id') or row['target']
    if state == 'error':
        # Hermes' own error text. The person presses Retry; Assistant never retries on its own.
        result['reason'] = str(row.get('error') or row.get('detail') or 'Hermes could not finish this step. Retry to continue.')[:512]
    return result


def _host_summary(hardware):
    import platform

    total_vram = hardware.get('vram_total_bytes')
    used_vram = hardware.get('vram_used_bytes')
    return {
        'os': {'Windows': 'windows', 'Darwin': 'macos', 'Linux': 'linux'}.get(platform.system(), platform.system().lower()),
        'arch': platform.machine().lower(),
        'memoryKind': 'unified' if hardware.get('uma') else ('dedicated' if total_vram else 'host'),
        'totalRamBytes': int(hardware.get('ram_total_bytes') or 0),
        'availableRamBytes': int(hardware.get('ram_available_bytes') or 0),
        'reservedRamBytes': 0,
        'totalVramBytes': total_vram,
        'availableVramBytes': (total_vram - used_vram) if isinstance(total_vram, int) and isinstance(used_vram, int)
                              else hardware.get('vram_usable_bytes'),
        'accelerator': hardware.get('gpu_name') or hardware.get('vram_label'),
        'driver': None,
    }


def _offered_backends(hardware):
    """Engine builds to offer before one is installed; Hermes validates the choice on install."""
    import platform

    if platform.system() == 'Darwin':
        return ['metal', 'cpu']
    gpu = str(hardware.get('gpu_name') or '').lower()
    if 'nvidia' in gpu or 'geforce' in gpu or 'rtx' in gpu:
        return ['cuda', 'vulkan', 'cpu']
    return ['vulkan', 'cpu'] if gpu else ['cpu']


def _blockers(row):
    blockers = []
    if row.get('needs_engine'):
        blockers.append('needs_engine_update')
    if not row.get('fits'):
        blockers.append('does_not_fit')
    elif (row.get('start_window') or 0) < MIN_CONTEXT:
        blockers.append('context_below_64k')
    return blockers


def _reason(row):
    blockers = _blockers(row)
    if 'needs_engine_update' in blockers:
        return f"Needs Hermes engine {row.get('min_engine') or 'update'}"
    if 'does_not_fit' in blockers:
        return str(row.get('fit_detail') or row.get('fit_summary') or 'Does not fit this computer')[:512]
    if 'context_below_64k' in blockers:
        return 'Fits only below the 64K context Assistant needs'
    return str(row.get('recommended_reason') or row.get('fit_summary') or 'Fits this computer')[:512]


def _catalog_model(row):
    """One Hermes catalog row: its fit, recommended quant, start window and native context."""
    blockers = _blockers(row)
    optional = {'modelId': row.get('model_id'), 'downloadedModelId': row.get('downloaded_model_id'),
                'sizeBytes': row.get('size_bytes'), 'description': row.get('description'),
                'quantization': row.get('downloaded_quant') or row.get('quant'),
                'startWindow': row.get('start_window'), 'nativeContext': row.get('native_context')}
    return {'id': row['id'], 'label': row['display_name'],
            **{key: value for key, value in optional.items() if value not in (None, '')},
            'fits': not blockers, 'recommended': bool(row.get('recommended')),
            **({'blocker': blockers[0], 'unavailableReason': _reason(row)} if blockers else {})}


def _candidate(row, current):
    model_id = row.get('downloaded_model_id') or row.get('model_id')
    blockers = _blockers(row)
    return {
        'candidateId': row['id'], 'variantId': model_id or row['id'], 'modelAlias': row['display_name'],
        'parameterCount': 0, 'policy': 'auto' if row.get('recommended') else 'manual',
        'backend': current.get('runtime_backend'), 'modelId': model_id,
        **({'servedContextTokens': row['start_window']} if isinstance(row.get('start_window'), int) else {}),
        'engineInstalled': bool(current.get('runtime_installed')), 'staged': bool(row.get('downloaded')),
        'requiredDownloadBytes': 0 if row.get('downloaded') else int(row.get('size_bytes') or 0),
        'eligible': not blockers, 'blockers': blockers, 'reason': _reason(row),
    }


def _recommended(catalog):
    """Hermes' recommended row when it fits at 64K, else the first row that does."""
    eligible = [row for row in catalog if not _blockers(row)]
    return next((row for row in eligible if row.get('recommended')), eligible[0] if eligible else None)


def _binding(current, catalog):
    active = current.get('active_model_id')
    row = next((item for item in catalog if active and active in {item.get('downloaded_model_id'), item.get('model_id')}), None)
    return {'mode': 'auto' if row is not None and row is _recommended(catalog) else 'manual', 'explicit': False,
            'provider': PROVIDER if active else None, 'modelId': active,
            'backend': current.get('runtime_backend'), 'candidateId': row['id'] if row else None, 'variantId': active}


def _auto_summary(current, catalog, jobs):
    recommended = _recommended(catalog)
    running = next((item for item in jobs if item['state'] in {'running', 'paused'}), None)
    if running is not None:
        state = 'installing'
    elif recommended is None:
        state = 'no_candidate'
    elif current.get('active_model_id'):
        state = 'ready'
    else:
        state = 'eligible'
    binding = _binding(current, catalog)
    return {'mode': binding['mode'], 'status': state,
            'activeCandidateId': binding['candidateId'], 'activeVariantId': current.get('active_model_id'),
            'jobId': running['jobId'] if running else None, 'cacheValid': True, 'recheckRecommended': False,
            'reason': _reason(recommended) if recommended else 'No Hermes catalog model fits this computer at 64K context'}


def _placement(current, model_id):
    """Hermes' measured placement for a resident model: the window llama.cpp granted and whether
    the preset kept some weights in system RAM (e.g. Qwen4's Engram table)."""
    facts = (current.get('placement') or {}).get(model_id) or {}
    granted = facts.get('granted_window') or facts.get('window')
    return {**({'grantedContextTokens': int(granted)} if isinstance(granted, int) and granted > 0 else {}),
            **({'spilled': facts['spilled']} if isinstance(facts.get('spilled'), bool) else {})}


def _tag_number(tag):
    match = _TAG_RE.fullmatch(str(tag or ''))
    return int(match.group(1)) if match else None


def _below_qualified(tag):
    number = _tag_number(tag)
    return number is not None and number < QUALIFIED_ENGINE


def _engine_backend(current, requested=None):
    """The installed backend, else the one the llama.cpp card would install."""
    if requested is not None:
        return requested
    if current.get('runtime_backend') in BACKENDS:
        return current['runtime_backend']
    offered = _offered_backends(_call('GET', '/hardware'))
    return next((backend for backend in offered if backend != 'cpu'), offered[0])


def _pin_engine(backend, version):
    """Re-pins Hermes' llama.cpp engine with Hermes' own CLI, ``hermes pm lock --bump``.

    The command runs on this dashboard's interpreter, so it writes the PM lockfile this
    Hermes reads its pin from. It fetches the build's published digests; nothing installs yet.
    """
    command = [sys.executable, '-m', 'hermes_cli.main', 'pm', 'lock', '--bump', f'llamacpp-{backend}', str(version)]
    try:
        result = subprocess.run(command, capture_output=True, text=True, encoding='utf-8', errors='replace',
                                timeout=PIN_TIMEOUT_S, stdin=subprocess.DEVNULL,
                                creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
    except (OSError, subprocess.TimeoutExpired) as error:
        raise AdapterValidationError(f'Hermes could not pin llama.cpp b{version}: {type(error).__name__}') from None
    if result.returncode != 0:
        lines = (result.stderr or result.stdout or '').strip().splitlines()
        raise AdapterValidationError(f"Hermes could not pin llama.cpp b{version}: {(lines[-1] if lines else f'exit {result.returncode}')[:300]}")


def update_engine(backend=None, version=None):
    """Pins llama.cpp ``version`` (default: at least the qualified build) and installs it.

    Hermes' ``/runtime/install`` installs the pinned build and switches a running server to it.
    """
    if version is not None and version < QUALIFIED_ENGINE:
        raise AdapterValidationError(f'Assistant needs llama.cpp b{QUALIFIED_ENGINE} or newer')
    with _engine_lock:
        current = _status()
        backend = _engine_backend(current, backend)
        same_backend = current.get('runtime_backend') in (None, backend)
        pinned = _tag_number(current.get('configured_tag')) if same_backend else None
        target = version or max(QUALIFIED_ENGINE, pinned or 0)
        if pinned != target:
            _pin_engine(backend, target)
        started = _call('POST', '/runtime/install', {'backend': backend})
    return {'status': 'ok', 'engine': PROVIDER, 'backend': backend, 'pinnedTag': f'b{target}',
            'previousTag': current.get('tag') if current.get('runtime_installed') else None, 'jobId': started.get('job_id')}


def ensure_qualified_engine():
    """Restores the qualified pin a Hermes (re)install replaced with the pin it shipped.

    An installed engine is switched over only while no model is loaded, so a reply in
    progress is never cut off; otherwise the llama.cpp card offers Update.
    """
    with _engine_lock:
        current = _status()
        if not _below_qualified(current.get('configured_tag')):
            return None
        backend = _engine_backend(current)
        _pin_engine(backend, QUALIFIED_ENGINE)
        if current.get('runtime_installed') and not current.get('loaded_models'):
            return _call('POST', '/runtime/install', {'backend': backend}).get('job_id')
    return None


def _ensure_qualified_engine_once():
    global _qualified_pin_checked
    if _qualified_pin_checked:
        return
    _qualified_pin_checked = True

    def run():
        try:
            ensure_qualified_engine()
        except Exception as error:  # Reported once; the llama.cpp card's Update retries on request.
            print(f'Assistant could not restore the qualified llama.cpp pin: {error}', file=sys.stderr)
    threading.Thread(target=run, name='assistant-llamacpp-pin', daemon=True).start()


def engine_status():
    current = _status()
    jobs = [job_status(row) for row in _call('GET', '/jobs').get('jobs', [])]
    return {'status': 'ok', 'engine': PROVIDER, 'installed': bool(current.get('runtime_installed')),
            'backend': current.get('runtime_backend'), 'engineTag': current.get('tag'),
            'pinnedTag': current.get('configured_tag'), 'qualifiedTag': f'b{QUALIFIED_ENGINE}',
            'updateAvailable': _update_available(current), 'running': bool(current.get('server_running')),
            'jobs': [job for job in jobs if job['kind'] == 'runtime-install']}


def _update_available(current):
    return bool(current.get('runtime_installed')) and (
        bool(current.get('update_available')) or _below_qualified(current.get('tag')))


def snapshot(include_catalog=False):
    current = _status()
    if current.get('server_running'):
        try:
            sync_llamacpp_loopback_ports()
        except (OSError, ValueError, AdapterValidationError, KeyError, TypeError):
            # Status must still paint when a profile config is briefly unreadable.
            pass
    hardware = _call('GET', '/hardware')
    jobs = [job_status(row) for row in _call('GET', '/jobs').get('jobs', [])]
    catalog = _catalog()
    loaded = current.get('loaded_models') or {}
    backend = current.get('runtime_backend') if current.get('runtime_backend') in BACKENDS else None
    result = {
        'status': 'ok', 'version': 2, 'enabled': bool(current.get('enabled')),
        'backend': backend, 'engineTag': current.get('tag'), 'pinnedTag': current.get('configured_tag'),
        'qualifiedEngineTag': f'b{QUALIFIED_ENGINE}',
        'running': bool(current.get('server_running')), 'updateAvailable': _update_available(current),
        'activeModelId': current.get('active_model_id'),
        'models': [{'modelId': row['id'], 'sizeBytes': int(row.get('size_bytes') or 0),
                    'loaded': loaded.get(row['id']) in {'loaded', 'ready'},
                    **({'placement': placement} if (placement := _placement(current, row['id'])) else {})}
                   for row in current.get('models', [])],
        'availableBackends': [backend] if backend else _offered_backends(hardware),
        'jobs': jobs,
        'host': _host_summary(hardware),
        'auto': _auto_summary(current, catalog, jobs),
    }
    if include_catalog:
        result['installedBackends'] = [backend] if backend and current.get('runtime_installed') else []
        result['catalogModels'] = [_catalog_model(row) for row in catalog]
    return result


def job(operation, job_id):
    if operation == 'local_runtime_pause':
        paused = _call('POST', '/download/pause', {'job_id': job_id}).get('paused', False)
        return {**job_status(_call('GET', f'/jobs/{job_id}')), 'paused': bool(paused)}
    if operation == 'local_runtime_resume':
        resumed = _call('POST', '/download/resume', {'job_id': job_id}).get('resumed', False)
        return {**job_status(_call('GET', f'/jobs/{job_id}')), 'resumed': bool(resumed)}
    return job_status(_call('GET', f'/jobs/{job_id}'))


def install(backend=None):
    current = _status()
    if current.get('runtime_installed') and not _update_available(current):
        return None
    return update_engine(backend)['jobId']


def download(model_id):
    """Starts Hermes' download of a catalog family or exact variant; None when already downloaded."""
    return _call('POST', '/download', {'model_id': model_id}).get('job_id')


def download_browsed(repo, paths):
    """Starts Hermes' download of browsed Hugging Face GGUF files, e.g. an Unsloth or bartowski quant."""
    return _call('POST', '/download-browsed', {'repo': repo, 'paths': list(paths)}).get('job_id')


def remove(model_id):
    _call('DELETE', '/models/' + quote(model_id, safe=''))


def eject(model_id):
    """Unloads a model from Hermes' router; its files stay downloaded."""
    _call('POST', '/eject', {'model_id': model_id})


def _wait_job(job_id, timeout_s=ACTIVATE_TIMEOUT_S):
    """Waits for the Hermes job this request started to finish."""
    deadline = time.monotonic() + timeout_s
    while True:
        row = _call('GET', f'/jobs/{job_id}')
        if row.get('status') == 'done':
            return row
        if row.get('status') == 'error':
            raise AdapterValidationError(str(row.get('error') or 'Hermes could not load the model. Retry to try again.')[:512])
        if time.monotonic() > deadline:
            raise AdapterValidationError('Hermes is still loading the model. Check Local Models, then retry.')
        time.sleep(0.5)


def activate(profile, model_id):
    """Serves ``model_id`` in Hermes' router and makes it the profile's llamacpp model."""
    if not isinstance(profile, str) or not _PROFILE_ID_RE.fullmatch(profile):
        raise AdapterValidationError('Choose a valid Hermes profile')
    started = _call('POST', '/activate', {'model_id': model_id}, query={'profile': profile})
    if started.get('job_id'):
        _wait_job(started['job_id'])
    # Hermes keeps a displaced Ollama binding's ``ollama_num_ctx`` and would size this model by it.
    bind_model_settings(profile, PROVIDER)
    endpoint = managed_endpoint()
    if endpoint is None:
        raise AdapterValidationError('Hermes did not start its local model server')
    sync_llamacpp_loopback_ports(endpoint['base_url'])
    return verify_managed_context(endpoint, model_id)


def sync_llamacpp_loopback_ports(base_url=None):
    """Point every profile still on a stale loopback llamacpp port at the live router.

    Hermes' shared router can rebind to a free port after restart. Profile
    ``model.base_url`` values that still name the previous loopback port fail
    every turn until they match the live router.
    """
    endpoint = (base_url or (managed_endpoint() or {}).get('base_url') or '').strip().rstrip('/')
    if not endpoint or not loopback_base_url(endpoint):
        return 0
    live = urlsplit(endpoint)
    live_port = live.port or (443 if live.scheme == 'https' else 80)
    root = Path(os.environ['ASSISTANT_HERMES_ROOT']) if os.environ.get('ASSISTANT_HERMES_ROOT') else None
    if root is None:
        return 0
    changed = 0
    paths = [root / 'config.yaml']
    paths.extend(root / 'profiles' / name / 'config.yaml'
                 for name in sorted({item for names in WORKLOAD_PROFILES.values() for item in names}))
    for path in paths:
        if not path.is_file():
            continue
        text = path.read_text(encoding='utf-8')
        provider = re.search(r'(?m)^model:\n(?:  .*\n)*?  provider:\s*(\S+)', text)
        if provider is None or provider.group(1).strip('\'"').lower() not in {PROVIDER, 'llama-cpp', 'llama.cpp'}:
            continue
        match = re.search(r'(?m)^(  base_url:\s*)(\S+)\s*$', text)
        if match is None:
            continue
        current = match.group(2).strip('\'"')
        if not loopback_base_url(current):
            continue
        parsed = urlsplit(current)
        port = parsed.port or (443 if parsed.scheme == 'https' else 80)
        if port == live_port and current.rstrip('/') == endpoint:
            continue
        path.write_text(text[:match.start(2)] + endpoint + text[match.end(2):], encoding='utf-8')
        changed += 1
    return changed


def assign_profile_model(profile, model_id, *_args, **_kwargs):
    activate(profile, model_id)


def _classify_load_options(load_options, effective_context):
    """Split requested options into ones Hermes already satisfied vs blocked."""
    applied, blocked = [], {}
    for key, value in (load_options or {}).items():
        if value is None:
            continue
        if (key == 'contextTokens' and isinstance(value, int) and isinstance(effective_context, int)
                and effective_context >= value):
            applied.append(key)
            continue
        blocked[key] = LOAD_OPTIONS_BLOCKED_REASON
    return sorted(applied), blocked


def select_profile_local(profile_id, backend, model_id, variant_id=None, *, load_options=None, **_kwargs):
    if backend is not None and backend not in BACKENDS:
        raise AdapterValidationError('Choose a Hermes local engine backend')
    model_id = variant_id or model_id
    context = activate(profile_id, model_id)
    current = _status()
    applied, blocked = _classify_load_options(load_options, context)
    return {'status': 'ok', 'profileId': profile_id, 'backend': current.get('runtime_backend'),
            'engineTag': current.get('tag'), 'engineMode': 'shared-router', 'modelId': model_id,
            'toolCalling': True, 'streaming': True, 'effectiveContext': context,
            **({'placement': placement} if (placement := _placement(current, model_id)) else {}),
            **({'appliedLoadOptions': applied} if applied else {}),
            **({'blockedLoadOptions': blocked} if blocked else {}),
            **({'loadOptionsReason': LOAD_OPTIONS_BLOCKED_REASON} if blocked else {})}


def select(backend, model_id, profiles=WORKLOAD_PROFILES['both']):
    context = None
    for profile in profiles:
        context = activate(profile, model_id)
    current = _status()
    return {'status': 'ok', 'backend': current.get('runtime_backend') or backend, 'engineTag': current.get('tag'),
            'modelId': model_id, 'toolCalling': True, 'streaming': True, 'effectiveContext': context}


def auto_plan(workload='both', include_manual=True):
    current = _status()
    catalog = _catalog()
    candidates = [_candidate(row, current) for row in catalog]
    recommended = _recommended(catalog)
    ranked = sorted((item for item in candidates if item['eligible']), key=lambda item: item['policy'] != 'auto')
    return {'status': 'ok', 'version': 2, 'workload': workload,
            'host': _host_summary(_call('GET', '/hardware')),
            'currentBinding': _binding(current, catalog),
            'recommended': _candidate(recommended, current) if recommended else None,
            'rankedCandidates': ranked,
            'disqualifiedCandidates': [item for item in candidates if not item['eligible']],
            **({'manualOptions': candidates} if include_manual else {}), 'cacheValid': True}


def auto_apply(workload='both', allow_download=False, allow_replace_explicit=False):
    current = _status()
    catalog = _catalog()
    row = _recommended(catalog)
    if row is None:
        return {'status': 'unavailable', 'code': 'no_candidate',
                'reason': 'No Hermes catalog model fits this computer at 64K context'}
    candidate = _candidate(row, current)
    if not current.get('runtime_installed'):
        return {'status': 'ok', 'state': 'installing', 'jobId': install(), 'candidateId': row['id'], 'recommended': candidate}
    if not row.get('downloaded'):
        if not allow_download:
            return {'status': 'unavailable', 'code': 'download_required', 'recommended': candidate,
                    'reason': f"Download {row['display_name']} to use it"}
        return {'status': 'ok', 'state': 'downloading', 'jobId': download(row['id']),
                'candidateId': row['id'], 'recommended': candidate}
    model_id = row['downloaded_model_id']
    context = None
    for profile in WORKLOAD_PROFILES[workload]:
        context = activate(profile, model_id)
    return {'status': 'ok', 'state': 'applied', 'backend': current.get('runtime_backend'), 'engineTag': current.get('tag'),
            'modelId': model_id, 'candidateId': row['id'], 'variantId': model_id, 'toolCalling': True, 'streaming': True,
            'effectiveContext': context, 'cacheValid': True, 'recommended': candidate}


def auto_recheck(workload='both'):
    current = _status()
    catalog = _catalog()
    binding = _binding(current, catalog)
    active = next((row for row in catalog if row['id'] == binding['candidateId']), None)
    fit = active is None or not _blockers(active)
    recommended = _recommended(catalog)
    return {'status': 'ok', 'version': 2, 'fitOk': fit, 'currentSelection': binding if active else None,
            'recommendedDowngrade': None if fit or recommended is None else _candidate(recommended, current),
            'memoryHeadroomBytes': None, 'cacheValid': True}


def _model_id(value):
    if not isinstance(value, str) or not _MODEL_ID_RE.fullmatch(value) or '..' in value:
        raise AdapterValidationError('Choose a model from the Hermes catalog')
    return value


def _load_options(value):
    if value is None:
        return None
    if not isinstance(value, dict) or set(value) - set(LOAD_OPTION_KEYS):
        raise AdapterValidationError('Invalid local model load options')
    if 'draftTokens' in value and value['draftTokens'] is not None:
        tokens = value['draftTokens']
        if not isinstance(tokens, int) or not 1 <= tokens <= 8:
            raise AdapterValidationError('Invalid local model load options')
    if 'flashAttention' in value and value['flashAttention'] is not None and type(value['flashAttention']) is not bool:
        raise AdapterValidationError('Invalid local model load options')
    if 'cpuTensors' in value and value['cpuTensors'] is not None:
        tensors = value['cpuTensors']
        if (not isinstance(tensors, list) or len(tensors) > 16
                or any(not isinstance(item, str) or not item.strip() or len(item) > 80 for item in tensors)):
            raise AdapterValidationError('Invalid local model load options')
    return value


async def request(params):
    if not await asyncio.to_thread(qualified):
        return {'status': 'unsupported', 'reason': 'This Hermes release does not support Assistant local runtime setup'}
    operation = params.get('operation')
    fields = set(params) - {'operation'}
    run = asyncio.to_thread
    try:
        _ensure_qualified_engine_once()
        if operation == 'local_runtime_status' and fields <= {'includeCatalog'}:
            include_catalog = params.get('includeCatalog', False)
            if isinstance(include_catalog, bool):
                return await run(snapshot, include_catalog)
        if operation in {'local_runtime_job', 'local_runtime_pause', 'local_runtime_resume'} and fields == {'jobId'}:
            if isinstance(params['jobId'], str) and _JOB_ID_RE.fullmatch(params['jobId']):
                return await run(job, operation, params['jobId'])
        if operation == 'local_runtime_install' and fields <= {'backend'}:
            backend = params.get('backend')
            if backend is None or backend in BACKENDS:
                return {'status': 'ok', 'jobId': await run(install, backend)}
        if operation == 'local_runtime_engine_status' and not fields:
            return await run(engine_status)
        if operation == 'local_runtime_update_engine' and fields <= {'backend', 'version'}:
            backend, version = params.get('backend'), params.get('version')
            number = _tag_number(version) if isinstance(version, str) else None
            if (backend is None or backend in BACKENDS) and (version is None or number is not None):
                return await run(update_engine, backend, number)
        if operation == 'local_runtime_download' and {'modelId'} <= fields <= {'backend', 'modelId'}:
            return {'status': 'ok', 'jobId': await run(download, _model_id(params['modelId']))}
        if operation == 'local_runtime_download_browsed' and fields == {'repo', 'paths'}:
            repo, paths = params['repo'], params['paths']
            if (isinstance(repo, str) and _REPO_RE.fullmatch(repo) and isinstance(paths, list) and 0 < len(paths) <= 16
                    and all(isinstance(path, str) and _GGUF_PATH_RE.fullmatch(path) and '..' not in path for path in paths)):
                return {'status': 'ok', 'jobId': await run(download_browsed, repo, paths)}
        if operation in {'local_runtime_remove', 'local_runtime_eject'} and fields == {'modelId'}:
            await run(remove if operation == 'local_runtime_remove' else eject, _model_id(params['modelId']))
            return {'status': 'ok', 'modelId': params['modelId']}
        if operation == 'local_runtime_select' and fields == {'backend', 'modelId'}:
            return await run(select, params['backend'], _model_id(params['modelId']))
        if (operation == 'local_runtime_select_profile'
                and {'profileId', 'modelId'} <= fields <= {'profileId', 'backend', 'modelId', 'variantId', 'loadOptions'}):
            variant_id = params.get('variantId')
            return await run(lambda: select_profile_local(
                params['profileId'], params.get('backend'), _model_id(params['modelId']),
                None if variant_id is None else _model_id(variant_id), load_options=_load_options(params.get('loadOptions'))))
        if operation == 'local_runtime_auto_plan' and fields <= {'workload', 'includeManual'}:
            workload = params.get('workload', 'both')
            include_manual = params.get('includeManual', True)
            if workload in WORKLOADS and type(include_manual) is bool:
                return await run(auto_plan, workload, include_manual)
        if operation == 'local_runtime_auto_apply' and fields <= {'workload', 'allowDownload', 'allowReplaceExplicit'}:
            workload = params.get('workload', 'both')
            allow_download = params.get('allowDownload', False)
            allow_replace = params.get('allowReplaceExplicit', False)
            if workload in WORKLOADS and type(allow_download) is bool and type(allow_replace) is bool:
                return await run(auto_apply, workload, allow_download, allow_replace)
        if operation == 'local_runtime_auto_recheck' and fields <= {'workload'}:
            workload = params.get('workload', 'both')
            if workload in WORKLOADS:
                return await run(auto_recheck, workload)
        return {'status': 'unavailable', 'reason': 'Choose a valid Hermes local runtime operation'}
    except AdapterValidationError as error:
        return {'status': 'unavailable', 'reason': str(error)}
    except LocalModelsError as error:
        code = {404: 'not_found', 409: 'conflict'}.get(error.status)
        if code:
            return {'status': 'unavailable', 'code': code, 'reason': error.detail}
        return {'status': 'unavailable', 'reason': 'Hermes could not complete the local model step. Retry, or open Local Models.'}
    except (OSError, ValueError):
        return {'status': 'unavailable', 'reason': 'Hermes could not complete the local model step. Retry, or open Local Models.'}
