"""Assistant's llama.cpp controls speak only Hermes' public /api/local-models API."""

import asyncio
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import sys
import subprocess
from threading import Thread, enumerate as threads
from types import ModuleType
import unittest
from unittest import mock
from urllib.parse import parse_qs, urlsplit

SRC = Path(__file__).parents[1] / 'src-tauri/src'
sys.path.insert(0, str(SRC))
TOKEN = 'assistant-test-session'
GIB = 1024 ** 3


class AdapterValidationError(ValueError):
    pass


def install_stubs(endpoint):
    """Assistant's own sibling modules and Hermes' llamacpp provider resolution."""
    models = ModuleType('hermes_models')
    models.AdapterValidationError = AdapterValidationError
    models.bind_model_settings = lambda profile, provider: None
    companion = ModuleType('hermes_companion')
    companion.qualified_release = lambda: True
    provider = ModuleType('hermes_cli.runtime_provider')

    def resolve_runtime_provider(requested=None, **_):
        assert requested == 'llamacpp'
        if endpoint['base_url'] is None:
            raise RuntimeError('managed server is not running')
        return {'source': 'local-runtime', 'base_url': endpoint['base_url'], 'api_key': 'router-key'}

    provider.resolve_runtime_provider = resolve_runtime_provider
    sys.modules.update({'hermes_models': models, 'hermes_companion': companion,
                        'hermes_cli': sys.modules.get('hermes_cli') or ModuleType('hermes_cli'),
                        'hermes_cli.runtime_provider': provider})


CATALOG = [
    {'id': 'qwen3.6-27b', 'display_name': 'Qwen3.6 27B', 'description': 'Strong all-rounder', 'native_context': 262144,
     'recommended': True, 'recommended_reason': 'Best fit for this GPU', 'downloaded': False, 'downloaded_model_id': None,
     'needs_engine': False, 'fits': True, 'size_bytes': 17 * GIB, 'model_id': 'Qwen3.6-27B-Q4_K_M', 'quant': 'Q4_K_M',
     'start_window': 131072, 'fit_summary': 'Fits fully on GPU'},
    {'id': 'gemma4-12b', 'display_name': 'Gemma 4 12B', 'native_context': 131072, 'recommended': False,
     'downloaded': True, 'downloaded_model_id': 'gemma-4-12b-Q8_0', 'downloaded_quant': 'Q8_0', 'needs_engine': False,
     'fits': True, 'size_bytes': 12 * GIB, 'model_id': 'gemma-4-12b-Q4_K_M', 'quant': 'Q4_K_M', 'start_window': 65536},
    {'id': 'huge-235b', 'display_name': 'Huge 235B', 'native_context': 262144, 'recommended': False, 'downloaded': False,
     'needs_engine': False, 'fits': False, 'size_bytes': 140 * GIB, 'fit_summary': 'Needs 140 GB', 'start_window': None},
    {'id': 'next-9b', 'display_name': 'Next 9B', 'native_context': 65536, 'recommended': False, 'downloaded': False,
     'needs_engine': True, 'min_engine': 'b9100', 'fits': True, 'size_bytes': 6 * GIB, 'start_window': 65536},
]


class FakeHermes:
    """The subset of Hermes 0.23.5 /api/local-models that Assistant uses."""

    def __init__(self):
        self.requests = []
        self.installed = True
        self.jobs = {}
        self.activated = []
        self.removed = []
        self.ejected = []
        self.context = 131072
        self.tag = self.pinned = 'b12969'

    def job(self, job_id, kind, model_id, status='running', **extra):
        self.jobs[job_id] = {'job_id': job_id, 'kind': kind, 'target': model_id, 'model_id': model_id, 'status': status,
                             'phase': 'downloading', 'detail': '', 'total_bytes': 17 * GIB, 'done_bytes': 5 * GIB,
                             'error': None, 'can_pause': status == 'running', 'can_resume': status == 'paused', **extra}
        return self.jobs[job_id]

    def handle(self, method, path, query, body):
        if path == '/status':
            return 200, {'enabled': True, 'tag': self.tag, 'configured_tag': self.pinned,
                         'update_available': self.installed and self.tag != self.pinned, 'runtime_installed': self.installed,
                         'runtime_backend': 'cuda' if self.installed else None, 'server_running': bool(self.activated),
                         'server_base_url': 'http://127.0.0.1:9', 'active_model_id': 'gemma-4-12b-Q8_0' if self.activated else None,
                         'loaded_models': {'gemma-4-12b-Q8_0': 'loaded'} if self.activated else {},
                         'placement': {'gemma-4-12b-Q8_0': {'window': 131072, 'spilled': True, 'granted_window': 131072}}
                         if self.activated else {},
                         'models': [{'id': 'gemma-4-12b-Q8_0', 'size_bytes': 12 * GIB},
                                    {'id': 'bartowski-Mistral-Q5_K_M', 'size_bytes': 9 * GIB}]}
        if path == '/hardware':
            return 200, {'uma': False, 'vram_total_bytes': 24 * GIB, 'vram_used_bytes': 2 * GIB, 'vram_usable_bytes': 22 * GIB,
                         'ram_total_bytes': 64 * GIB, 'ram_available_bytes': 40 * GIB, 'gpu_name': 'NVIDIA GeForce RTX 4090'}
        if path == '/catalog':
            return 200, {'models': CATALOG}
        if path == '/jobs':
            return 200, {'jobs': list(self.jobs.values())}
        if path.startswith('/jobs/'):
            row = self.jobs.get(path.removeprefix('/jobs/'))
            return (200, row) if row else (404, {'detail': 'Unknown job'})
        if path == '/runtime/install' and method == 'POST':
            self.job('inst1', 'runtime-install', body.get('backend') or 'cuda')
            self.installed, self.tag = True, self.pinned
            return 200, {'job_id': 'inst1', 'backend': 'cuda', 'tag': self.pinned}
        if path == '/download' and method == 'POST':
            if body['model_id'] == 'next-9b':
                return 409, {'detail': 'Next 9B needs llama.cpp b9100; update the engine first'}
            self.job('dl1', 'model-download', body['model_id'])
            return 200, {'job_id': 'dl1', 'model_id': body['model_id']}
        if path == '/download-browsed' and method == 'POST':
            self.job('dl2', 'model-download', body['repo'])
            return 200, {'job_id': 'dl2', 'model_id': body['paths'][0]}
        if path in {'/download/pause', '/download/resume'}:
            row = self.jobs.get(body['job_id'])
            if row is None:
                return 404, {'detail': 'Unknown job'}
            row['status'] = 'paused' if path.endswith('pause') else 'running'
            row['can_pause'], row['can_resume'] = row['status'] == 'running', row['status'] == 'paused'
            return 200, {'ok': True, ('paused' if path.endswith('pause') else 'resumed'): True}
        if path.startswith('/models/') and method == 'DELETE':
            self.removed.append(path.removeprefix('/models/'))
            return 200, {'ok': True}
        if path == '/eject':
            self.ejected.append(body['model_id'])
            return 200, {'ok': True}
        if path == '/activate':
            self.activated.append((query.get('profile', [''])[0], body['model_id']))
            self.job('act1', 'model-activate', body['model_id'], status='done')
            return 200, {'job_id': 'act1'}
        return 404, {'detail': 'Not Found'}


@contextmanager
def serve(handler):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def answer(self):
            length = int(self.headers.get('Content-Length') or 0)
            body = json.loads(self.rfile.read(length)) if length else {}
            status, payload = handler(self.command, self.path, self.headers, body)
            data = json.dumps(payload).encode()
            self.send_response(status)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        do_GET = do_POST = do_DELETE = answer

    server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
    Thread(target=server.serve_forever, kwargs={'poll_interval': 0.02}, daemon=True).start()
    try:
        yield server.server_address[1]
    finally:
        server.shutdown()
        server.server_close()


class LocalRuntimeOverPublicApi(unittest.TestCase):
    def setUp(self):
        self.hermes = FakeHermes()
        self.endpoint = {'base_url': None}
        install_stubs(self.endpoint)
        sys.modules.pop('hermes_local_runtime', None)
        import hermes_local_runtime
        self.runtime = hermes_local_runtime
        os.environ['HERMES_DASHBOARD_SESSION_TOKEN'] = TOKEN

        def dashboard(method, raw_path, headers, body):
            url = urlsplit(raw_path)
            self.hermes.requests.append((method, url.path, headers.get('Authorization')))
            if headers.get('Authorization') != f'Bearer {TOKEN}':
                return 401, {'detail': 'Unauthorized'}
            assert url.path.startswith('/api/local-models/'), url.path
            return self.hermes.handle(method, url.path.removeprefix('/api/local-models'), parse_qs(url.query), body)

        def router(method, raw_path, headers, body):
            if headers.get('Authorization') != 'Bearer router-key':
                return 401, {}
            url = urlsplit(raw_path)
            if url.path == '/v1/models':
                return 200, {'data': [{'id': 'gemma-4-12b-Q8_0', 'context_length': self.hermes.context}]}
            if not raw_path.startswith('/props?model='):
                return 401, {}
            # Router role / unloaded instance reports n_ctx 0; catalog still has the planned window.
            n_ctx = getattr(self.hermes, 'props_n_ctx', self.hermes.context)
            return 200, {'default_generation_settings': {'n_ctx': n_ctx}}

        self.contexts = [serve(dashboard), serve(router)]
        dashboard_port = self.contexts[0].__enter__()
        router_port = self.contexts[1].__enter__()
        self.endpoint['base_url'] = f'http://127.0.0.1:{router_port}/v1'
        self.runtime.bind_dashboard(f'http://127.0.0.1:{dashboard_port}')

        # Hermes' CLI: `hermes pm lock --bump llamacpp-<backend> <version>` rewrites the pin /status reports.
        self.pins = []
        self.pin_error = None

        def hermes_cli(command, **_):
            self.pins.append(command)
            if self.pin_error:
                return subprocess.CompletedProcess(command, 1, '', f'resolving\n{self.pin_error}\n')
            self.hermes.pinned = 'b' + command[-1]
            return subprocess.CompletedProcess(command, 0, f'pinned {command[-2]} {command[-1]}\n', '')

        patch = mock.patch.object(self.runtime.subprocess, 'run', side_effect=hermes_cli)
        patch.start()
        self.addCleanup(patch.stop)

    def tearDown(self):
        for context in reversed(self.contexts):
            context.__exit__(None, None, None)

    def call(self, **params):
        result = asyncio.run(self.runtime.request(params))
        for thread in threads():
            if thread.name == 'assistant-llamacpp-pin':
                thread.join(5)
        return result

    def bump(self, backend, version):
        return [sys.executable, '-m', 'hermes_cli.main', 'pm', 'lock', '--bump', f'llamacpp-{backend}', version]

    def reinstalled_hermes(self, installed=True):
        """A Hermes (re)install restores the pin its release shipped."""
        self.hermes.installed = installed
        self.hermes.tag = self.hermes.pinned = 'b12144'

    def test_status_projects_hermes_catalog_fit_quant_and_windows(self):
        status = self.call(operation='local_runtime_status', includeCatalog=True)
        self.assertEqual(status['status'], 'ok')
        self.assertEqual((status['backend'], status['engineTag'], status['installedBackends']), ('cuda', 'b12969', ['cuda']))
        self.assertFalse(status['updateAvailable'])
        rows = {row['id']: row for row in status['catalogModels']}
        self.assertEqual(rows['qwen3.6-27b'], {
            'id': 'qwen3.6-27b', 'label': 'Qwen3.6 27B', 'modelId': 'Qwen3.6-27B-Q4_K_M', 'sizeBytes': 17 * GIB,
            'description': 'Strong all-rounder', 'quantization': 'Q4_K_M', 'startWindow': 131072, 'nativeContext': 262144,
            'fits': True, 'recommended': True})
        self.assertEqual((rows['gemma4-12b']['downloadedModelId'], rows['gemma4-12b']['quantization']), ('gemma-4-12b-Q8_0', 'Q8_0'))
        self.assertEqual((rows['huge-235b']['fits'], rows['huge-235b']['blocker'], rows['huge-235b']['unavailableReason']),
                         (False, 'does_not_fit', 'Needs 140 GB'))
        self.assertEqual(rows['next-9b']['blocker'], 'needs_engine_update')
        self.assertEqual(status['auto']['status'], 'eligible')
        self.assertEqual(status['host']['totalVramBytes'], 24 * GIB)
        self.assertTrue(all(auth == f'Bearer {TOKEN}' for _, _, auth in self.hermes.requests))

    def test_before_install_offers_engine_builds_and_installs_through_hermes(self):
        self.hermes.installed = False
        status = self.call(operation='local_runtime_status')
        self.assertEqual(status['availableBackends'], ['cuda', 'vulkan', 'cpu'])
        self.assertEqual(status['auto']['status'], 'eligible')
        self.assertEqual(self.call(operation='local_runtime_install', backend='cuda'), {'status': 'ok', 'jobId': 'inst1'})
        self.assertEqual(self.call(operation='local_runtime_job', jobId='inst1')['backend'], 'cuda')

    def test_a_fresh_engine_install_gets_the_qualified_build_not_the_shipped_pin(self):
        self.reinstalled_hermes(installed=False)
        self.runtime._qualified_pin_checked = True
        self.assertEqual(self.call(operation='local_runtime_install', backend='cuda'), {'status': 'ok', 'jobId': 'inst1'})
        self.assertEqual((self.pins, self.hermes.tag), ([self.bump('cuda', '12969')], 'b12969'))

    def test_update_pins_the_qualified_engine_with_hermes_cli_then_installs_it(self):
        self.reinstalled_hermes()
        self.runtime._qualified_pin_checked = True  # The person presses Update before the launch check runs.
        self.assertEqual(self.runtime.engine_status()['updateAvailable'], True)
        result = self.call(operation='local_runtime_update_engine')
        self.assertEqual(self.pins, [self.bump('cuda', '12969')])
        self.assertEqual(result, {'status': 'ok', 'engine': 'llamacpp', 'backend': 'cuda', 'pinnedTag': 'b12969',
                                  'previousTag': 'b12144', 'jobId': 'inst1'})
        status = self.call(operation='local_runtime_engine_status')
        self.assertEqual((status['engineTag'], status['pinnedTag'], status['updateAvailable']), ('b12969', 'b12969', False))
        self.assertEqual([job['jobId'] for job in status['jobs']], ['inst1'])

    def test_update_to_an_exact_newer_build_and_refuse_older_or_invalid_ones(self):
        self.assertEqual(self.call(operation='local_runtime_update_engine', version='b13112')['pinnedTag'], 'b13112')
        self.assertEqual(self.pins, [self.bump('cuda', '13112')])
        self.assertEqual(self.call(operation='local_runtime_update_engine', version='b12144'),
                         {'status': 'unavailable', 'reason': 'Assistant needs llama.cpp b12969 or newer'})
        for version in ('latest', 'b12969; rm', 13112):
            self.assertEqual(self.call(operation='local_runtime_update_engine', version=version)['status'], 'unavailable')
        self.assertEqual(len(self.pins), 1)

    def test_a_failed_pin_reports_hermes_error_and_installs_nothing(self):
        self.reinstalled_hermes()
        self.runtime._qualified_pin_checked = True
        self.pin_error = 'urllib.error.URLError: <urlopen error [Errno 11001] getaddrinfo failed>'
        result = self.call(operation='local_runtime_update_engine')
        self.assertEqual(result['status'], 'unavailable')
        self.assertIn('getaddrinfo failed', result['reason'])
        self.assertNotIn(('POST', '/api/local-models/runtime/install', f'Bearer {TOKEN}'), self.hermes.requests)

    def test_first_request_after_a_hermes_reinstall_restores_the_qualified_engine(self):
        self.reinstalled_hermes()
        self.call(operation='local_runtime_status')
        self.assertEqual(self.pins, [self.bump('cuda', '12969')])
        self.assertEqual(self.hermes.tag, 'b12969')
        self.call(operation='local_runtime_status')
        self.assertEqual(len(self.pins), 1)

    def test_restoring_the_pin_never_restarts_a_server_with_a_model_loaded(self):
        self.reinstalled_hermes()
        self.hermes.activated.append(('default', 'gemma-4-12b-Q8_0'))
        status = self.call(operation='local_runtime_status')
        self.assertEqual(self.pins, [self.bump('cuda', '12969')])
        self.assertEqual(self.hermes.tag, 'b12144')
        self.assertNotIn('inst1', self.hermes.jobs)
        self.assertTrue(status['updateAvailable'])

    def test_download_reports_byte_progress_and_pause_resume(self):
        started = self.call(operation='local_runtime_download', modelId='qwen3.6-27b')
        self.assertEqual(started, {'status': 'ok', 'jobId': 'dl1'})
        job = self.call(operation='local_runtime_job', jobId='dl1')
        self.assertEqual((job['state'], job['doneBytes'], job['totalBytes'], job['modelId']),
                         ('running', 5 * GIB, 17 * GIB, 'qwen3.6-27b'))
        paused = self.call(operation='local_runtime_pause', jobId='dl1')
        self.assertEqual((paused['paused'], paused['state'], paused['canResume']), (True, 'paused', True))
        resumed = self.call(operation='local_runtime_resume', jobId='dl1')
        self.assertEqual((resumed['resumed'], resumed['state']), (True, 'running'))

    def test_failed_job_reports_hermes_error_for_a_person_to_retry(self):
        self.hermes.job('dl9', 'model-download', 'qwen3.6-27b', status='error', error='Connection reset while downloading')
        job = self.call(operation='local_runtime_job', jobId='dl9')
        self.assertEqual((job['state'], job['reason'], job['canPause']), ('error', 'Connection reset while downloading', False))
        refused = self.call(operation='local_runtime_download', modelId='next-9b')
        self.assertEqual(refused, {'status': 'unavailable', 'code': 'conflict',
                                   'reason': 'Next 9B needs llama.cpp b9100; update the engine first'})

    def test_browsed_quant_download_accepts_only_gguf_paths_in_a_repo(self):
        ok = self.call(operation='local_runtime_download_browsed', repo='unsloth/Qwen3.6-27B-GGUF',
                       paths=['Qwen3.6-27B-UD-Q4_K_XL.gguf'])
        self.assertEqual(ok, {'status': 'ok', 'jobId': 'dl2'})
        for paths in (['../secrets.gguf'], ['model.bin'], []):
            refused = self.call(operation='local_runtime_download_browsed', repo='bartowski/Mistral-GGUF', paths=paths)
            self.assertEqual(refused['status'], 'unavailable')
        self.assertEqual([path for _, path, _ in self.hermes.requests].count('/api/local-models/download-browsed'), 1)

    def test_remove_and_eject(self):
        self.assertEqual(self.call(operation='local_runtime_remove', modelId='gemma-4-12b-Q8_0')['status'], 'ok')
        self.assertEqual(self.call(operation='local_runtime_eject', modelId='gemma-4-12b-Q8_0')['status'], 'ok')
        self.assertEqual((self.hermes.removed, self.hermes.ejected), (['gemma-4-12b-Q8_0'], ['gemma-4-12b-Q8_0']))

    def test_select_profile_activates_through_hermes_and_reports_blocked_load_options(self):
        result = self.call(operation='local_runtime_select_profile', profileId='assistant-companion', modelId='gemma-4-12b-Q8_0',
                           loadOptions={'contextTokens': 98304, 'kvCacheType': 'q8_0', 'draftMode': 'off',
                                        'draftTokens': 2, 'flashAttention': True,
                                        'cpuTensors': ['per_layer_token_embd']})
        self.assertEqual(self.hermes.activated, [('assistant-companion', 'gemma-4-12b-Q8_0')])
        self.assertEqual((result['status'], result['effectiveContext'], result['engineMode']), ('ok', 131072, 'shared-router'))
        # Hermes granted 131072 ≥ requested 98304, so context is applied; other knobs stay blocked.
        self.assertEqual(result['appliedLoadOptions'], ['contextTokens'])
        self.assertEqual(set(result['blockedLoadOptions']),
                         {'cpuTensors', 'draftMode', 'draftTokens', 'flashAttention', 'kvCacheType'})
        self.assertIn('publishes no route to override them', result['loadOptionsReason'])
        self.assertNotIn('unappliedLoadOptions', result)
        # Hermes' measured placement rides along: the granted window and whether weights spilled to RAM.
        self.assertEqual(result['placement'], {'grantedContextTokens': 131072, 'spilled': True})
        bad = self.call(operation='local_runtime_select_profile', profileId='default', modelId='gemma-4-12b-Q8_0',
                        loadOptions={'mmap': False})
        self.assertEqual(bad['status'], 'unavailable')

    def test_select_refuses_a_window_below_64k(self):
        self.hermes.context = 32768
        result = self.call(operation='local_runtime_select_profile', profileId='default', modelId='gemma-4-12b-Q8_0')
        self.assertEqual(result, {'status': 'unavailable', 'reason': 'The selected model served less than the required 64K context'})

    def test_select_uses_router_model_list_when_props_has_no_context(self):
        self.hermes.props_n_ctx = 0
        self.hermes.context = 131072
        result = self.call(operation='local_runtime_select_profile', profileId='default', modelId='gemma-4-12b-Q8_0')
        self.assertEqual((result['status'], result['effectiveContext']), ('ok', 131072))

    def test_probe_falls_back_to_catalog_when_props_request_fails(self):
        original = self.runtime._LOOPBACK.open

        def fail_props(request, timeout=None):
            if '/props' in getattr(request, 'full_url', '') or '/props' in str(request.get_full_url()):
                raise TimeoutError('swap blocked')
            return original(request, timeout=timeout)

        with mock.patch.object(self.runtime._LOOPBACK, 'open', side_effect=fail_props):
            context = self.runtime.verify_managed_context(
                {'base_url': self.endpoint['base_url'], 'api_key': 'router-key'},
                'gemma-4-12b-Q8_0',
            )
        self.assertEqual(context, 131072)

    def test_auto_apply_downloads_then_activates_hermes_recommendation(self):
        self.assertEqual(self.call(operation='local_runtime_auto_apply')['code'], 'download_required')
        downloading = self.call(operation='local_runtime_auto_apply', allowDownload=True)
        self.assertEqual((downloading['state'], downloading['jobId']), ('downloading', 'dl1'))
        CATALOG[0].update(downloaded=True, downloaded_model_id='Qwen3.6-27B-Q4_K_M')
        try:
            applied = self.call(operation='local_runtime_auto_apply', workload='both')
        finally:
            CATALOG[0].update(downloaded=False, downloaded_model_id=None)
        self.assertEqual((applied['state'], applied['modelId']), ('applied', 'Qwen3.6-27B-Q4_K_M'))
        self.assertEqual(self.hermes.activated, [('assistant-companion', 'Qwen3.6-27B-Q4_K_M'), ('default', 'Qwen3.6-27B-Q4_K_M')])

    def test_auto_plan_ranks_eligible_rows_and_lists_blockers(self):
        plan = self.call(operation='local_runtime_auto_plan')
        self.assertEqual(plan['recommended']['candidateId'], 'qwen3.6-27b')
        self.assertEqual([row['candidateId'] for row in plan['rankedCandidates']], ['qwen3.6-27b', 'gemma4-12b'])
        self.assertEqual({row['candidateId']: row['blockers'] for row in plan['disqualifiedCandidates']},
                         {'huge-235b': ['does_not_fit'], 'next-9b': ['needs_engine_update']})

    def test_managed_endpoint_is_hermes_builtin_llamacpp_provider(self):
        self.assertEqual(self.runtime.managed_endpoint(), {'base_url': self.endpoint['base_url'], 'api_key': 'router-key'})
        self.endpoint['base_url'] = None
        self.assertIsNone(self.runtime.managed_endpoint())

    def test_dashboard_binding_is_loopback_only(self):
        with self.assertRaises(AdapterValidationError):
            self.runtime.bind_dashboard('http://192.168.1.4:9119')

    def test_sync_rewrites_stale_llamacpp_loopback_ports(self):
        import tempfile
        root = Path(tempfile.mkdtemp())
        profile = root / 'profiles' / 'assistant-companion'
        profile.mkdir(parents=True)
        stale = profile / 'config.yaml'
        stale.write_text(
            "model:\n  default: Qwen4\n  provider: llamacpp\n  base_url: http://127.0.0.1:18434/v1\n  api_mode: chat_completions\n",
            encoding='utf-8',
        )
        with mock.patch.dict(os.environ, {'ASSISTANT_HERMES_ROOT': str(root)}):
            changed = self.runtime.sync_llamacpp_loopback_ports(self.endpoint['base_url'])
        self.assertEqual(changed, 1)
        self.assertIn(self.endpoint['base_url'].rstrip('/'), stale.read_text(encoding='utf-8'))


class SourceUsesOnlyPublicEdges(unittest.TestCase):
    def test_no_hermes_internals_or_pin_table(self):
        source = (SRC / 'hermes_local_runtime.py').read_text(encoding='utf-8')
        for private in ('hermes_cli.local_runtime', 'web_routers', 'model_switch', 'hermes_cli.config', 'sha256', 'PINS'):
            self.assertNotIn(private, source)
        for removed in ('hermes_local_auto.py', 'hermes_local_artifacts.py'):
            self.assertFalse((SRC / removed).exists())


if __name__ == '__main__':
    unittest.main()
