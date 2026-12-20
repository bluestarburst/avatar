#!/usr/bin/env python3
"""Run one actual model-backed job on Hermes' foreground gateway ticker.

Uses the built production dashboard adapter, an isolated default profile,
Qwen3.5 0.8B by default on loopback Ollama, and local-only delivery. No services are
installed and no production profile, credential or model selection is loaded.
The receipt job uses Hermes' supported empty cron toolset. It is not an OS sandbox.
"""
import argparse
import json
import os
from pathlib import Path
import secrets
import shutil
import signal
import socket
import subprocess
import tempfile
import time
import urllib.request


CHECK = r"""
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
const { HermesDashboardManagementAdapter } = await import(pathToFileURL(process.env.PROBE_ADAPTER));
const raw = async path => {
  const response = await fetch(process.env.PROBE_URL + path, {
    headers: { authorization: `Bearer ${process.env.PROBE_TOKEN}` },
    signal: AbortSignal.timeout(10000),
  });
  assert(response.ok, `Hermes read ${path} failed (${response.status})`);
  return response.json();
};
const adapter = new HermesDashboardManagementAdapter({
  baseUrl: process.env.PROBE_URL, token: process.env.PROBE_TOKEN,
  version: '0.21.5', hostDeviceId: 'isolated-scheduled-proof',
  fetch: (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(10000) }),
});
// Verify scope and the real foreground gateway before any effectful request.
let ready = false;
for (let attempt = 0; attempt < 30; attempt++) {
  const profiles = await raw('/api/profiles');
  const profile = profiles.profiles.find(p => p.name === 'default');
  assert.equal(profile?.path, process.env.PROBE_HOME);
  if (profile.gateway_running) { ready = true; break; }
  await new Promise(resolve => setTimeout(resolve, 1000));
}
assert(ready, 'Isolated foreground gateway did not become ready');
const due = new Date(Date.now() + 3000).toISOString();
const marker = process.env.PROBE_MARKER;
const job = await adapter.createJob('default', {
  name: 'Finite scheduled model proof',
  prompt: `This is an explicitly requested scheduler receipt, not a monitoring check. Always report the result; do not emit [SILENT]. Reply with exactly ${marker}. Do not use any tools.`,
  schedule: due, enabled: true,
});
assert(job.enabled);
const path = `/api/cron/jobs/${encodeURIComponent(job.jobId)}?profile=default`;
let canonical;
for (let attempt = 0; attempt < 100; attempt++) {
  canonical = await raw(path);
  assert.equal(canonical.hermes_home, process.env.PROBE_HOME);
  if (canonical.last_run_at && canonical.last_status) break;
  await new Promise(resolve => setTimeout(resolve, 2000));
}
assert.equal(canonical.last_status, 'ok', `Job outcome: ${canonical.last_status ?? 'not executed'}`);
assert.equal(canonical.enabled, false, 'Completed one-shot must be disarmed');
const history = await raw(`/api/cron/jobs/${encodeURIComponent(job.jobId)}/runs?profile=default&limit=10`);
assert.equal(history.runs.length, 1, 'Expected one actual cron session');
const session = history.runs[0];
assert.equal(session.source, 'cron');
assert(session.ended_at, 'Cron session did not finish');
const messages = await raw(`/api/sessions/${encodeURIComponent(session.id)}/messages?profile=default&limit=100`);
const replies = messages.messages.filter(m => m.role === 'assistant' && typeof m.content === 'string');
const outputMatched = replies.some(m => m.content.trim() === marker);
const projected = await adapter.getJob('default', job.jobId);
assert.equal(projected.enabled, false);
assert(projected.lastRunAt, 'Adapter omitted completed execution time');
console.log(JSON.stringify({ passed: outputMatched, gatewayStarted: true, tickerFiredJob: true,
  model: process.env.PROBE_MODEL, jobId: job.jobId, dueAt: due,
  lastRunAt: canonical.last_run_at, lastStatus: canonical.last_status,
  schedulerHeartbeatAgeSeconds: canonical.scheduler_heartbeat_age_s,
  sessionId: session.id, sessionSource: session.source, sessionEnded: true,
  assistantOutputMatched: outputMatched, cronSessions: history.runs.length,
  silentReply: replies.some(m => m.content.trim() === '[SILENT]'),
  oneShotDisarmed: true, projectedLastRunAt: projected.lastRunAt,
  delivery: 'local', productionProfileTouched: false }));
assert(outputMatched, 'Actual cron session omitted expected assistant output');
"""


def free_port():
    with socket.socket() as listener:
        listener.bind(('127.0.0.1', 0))
        return listener.getsockname()[1]


def require_installed_model(model):
    with urllib.request.urlopen('http://127.0.0.1:11434/api/tags', timeout=10) as response:
        inventory = json.loads(response.read(1024 * 1024))
    if not any(item.get('name') == model or item.get('model') == model
               for item in inventory.get('models', [])):
        raise RuntimeError(f'Ollama model {model!r} is not already installed; probe will not pull it')


def stop_owned(process):
    if process.poll() is None:
        process.terminate()
        try:
            process.wait(timeout=10)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()
    if os.name == 'posix':
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--hermes', type=Path, required=True)
    parser.add_argument('--model', default='qwen3.5:0.8b',
                        help='Already-installed Ollama model for this isolated probe; never pulls a model')
    args = parser.parse_args()
    hermes = args.hermes.resolve(strict=True)
    node = shutil.which('node')
    repo = Path(__file__).resolve().parent.parent
    adapter = repo / 'packages/adapters/dist/hermes/dashboardManagement.js'
    if not node or not adapter.is_file():
        parser.error('Node and built @assistant/core/@assistant/adapters are required.')
    # macOS's default /var/folders temp path can exceed AF_UNIX's path limit
    # for Hermes' profile-local liveness socket. Keep this fixture path short.
    root = Path(tempfile.mkdtemp(prefix='as-cron-', dir='/tmp' if os.sys.platform == 'darwin' else None)).resolve()
    print(f'Evidence: {root}', flush=True)
    home = root / 'home'
    home.mkdir(mode=0o700)
    config = {
        'model': {'default': args.model, 'provider': 'ollama',
                  'base_url': 'http://127.0.0.1:11434/v1', 'context_length': 65536},
        'cron': {'model': args.model, 'model_provider': 'ollama'},
        'platform_toolsets': {'cron': []},
        'terminal': {'cwd': str(root)},
        'gateway': {'multiplex_profiles': False},
        'auxiliary': {'title_generation': {'enabled': False}},
    }
    (home / 'config.yaml').write_text(json.dumps(config))
    env = {k: os.environ[k] for k in ('PATH', 'HOME', 'LANG', 'TMPDIR', 'SYSTEMROOT') if k in os.environ}
    token = secrets.token_urlsafe(32)
    port = free_port()
    env.update(HERMES_HOME=str(home), TERMINAL_CWD=str(root), HERMES_DASHBOARD_SESSION_TOKEN=token,
               HERMES_INFERENCE_PROVIDER='ollama', HERMES_INFERENCE_MODEL=args.model)
    processes, logs = [], []
    result = {'passed': False}
    try:
        require_installed_model(args.model)
        # Check the installed release actually honors the empty cron toolset
        # before launching an unattended model. A prompt alone cannot gate tools.
        gate = subprocess.run([str(hermes.parent / 'python'), '-c',
            'import json, os; from cron.scheduler import _resolve_cron_enabled_toolsets; '
            'cfg=json.load(open(os.path.join(os.environ["HERMES_HOME"], "config.yaml"))); '
            'assert _resolve_cron_enabled_toolsets({}, cfg) == [], "Cron tools are not disabled"'],
            cwd=root, env=env, capture_output=True, text=True, timeout=30)
        (root / 'toolset-preflight.log').write_text(gate.stderr)
        if gate.returncode:
            raise RuntimeError('Installed Hermes did not confirm the empty cron toolset')
        for filename, command, child_env in [
            ('gateway.log', ['gateway', 'run'], {**env, 'API_SERVER_KEY': secrets.token_urlsafe(32),
              'API_SERVER_HOST': '127.0.0.1', 'API_SERVER_PORT': str(free_port())}),
            ('server.log', ['serve', '--host', '127.0.0.1', '--port', str(port), '--skip-build'], env),
        ]:
            log = (root / filename).open('w'); logs.append(log)
            processes.append(subprocess.Popen([str(hermes), *command], cwd=root, env=child_env,
                stdin=subprocess.DEVNULL, stdout=log, stderr=log, start_new_session=os.name == 'posix'))
        url = f'http://127.0.0.1:{port}'
        deadline = time.monotonic() + 60
        while time.monotonic() < deadline:
            if any(p.poll() is not None for p in processes):
                raise RuntimeError('Isolated Hermes process exited; inspect gateway/server logs')
            try:
                request = urllib.request.Request(url + '/api/profiles', headers={'Authorization': f'Bearer {token}'})
                with urllib.request.urlopen(request, timeout=2) as response:
                    if response.status == 200:
                        break
            except OSError:
                time.sleep(0.2)
        else:
            raise TimeoutError('Hermes dashboard readiness timed out')
        checked = subprocess.run([node, '--input-type=module', '-e', CHECK], cwd=repo,
            env={**env, 'PROBE_ADAPTER': str(adapter), 'PROBE_HOME': str(home),
                 'PROBE_URL': url, 'PROBE_TOKEN': token, 'PROBE_MODEL': args.model,
                 'PROBE_MARKER': 'SCHEDULED_' + secrets.token_hex(8)},
            capture_output=True, text=True, timeout=250)
        (root / 'adapter.log').write_text(checked.stderr)
        if checked.stdout.strip():
            result = json.loads(checked.stdout)
        if checked.returncode:
            raise RuntimeError('Scheduled execution check failed; inspect adapter/gateway logs')
    except Exception as error:
        result['error'] = str(error)
    finally:
        for process in reversed(processes):
            stop_owned(process)
        for log in logs:
            log.close()
        result['ownedProcessesReaped'] = all(p.poll() is not None for p in processes)
        (root / 'result.json').write_text(json.dumps(result, indent=2) + '\n')
    print(json.dumps(result, indent=2))
    return 0 if result['passed'] else 1


if __name__ == '__main__':
    raise SystemExit(main())
