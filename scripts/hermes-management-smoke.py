#!/usr/bin/env python3
"""Exercise the built production management adapter against an isolated Hermes server.

Requires Node and built @assistant/core + @assistant/adapters packages. Jobs
are created atomically paused; no gateway, scheduled execution or model call
is requested. A disposable HERMES_HOME keeps production profiles untouched.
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
const adapterUrl = pathToFileURL(process.env.PROBE_ADAPTER);
const { HermesDashboardManagementAdapter } = await import(adapterUrl);
const { HermesHarnessCommandExecutor } = await import(new URL('./commandExecutor.js', adapterUrl));
const { InMemoryHarnessDeliveryRepository, createHarnessId, harnessCommandEnvelopeSchema } =
  await import(new URL('../../../core/dist/harness-fleet/index.js', adapterUrl));
const adapter = new HermesDashboardManagementAdapter({
  baseUrl: process.env.PROBE_URL, token: process.env.PROBE_TOKEN,
  version: '0.21.5', hostDeviceId: 'isolated-management-proof',
  fetch: (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(10000) }),
});
const profiles = await adapter.listProfiles();
assert(profiles.some(p => p.profileId === 'default'));
const profile = await adapter.createProfile('management-proof', 'Management smoke proof');
assert.equal(profile.profileId, 'management-proof');
assert.equal(profile.gatewayRunning, false);
const draft = { name: 'Disabled smoke fixture', prompt: 'Never execute this disabled fixture.',
  schedule: 'every 24h', enabled: false, idempotencyKey: 'isolated-management-create' };
const job = await adapter.createJob(profile.profileId, draft);
assert.equal(job.enabled, false);
const replay = await adapter.createJob(profile.profileId, draft);
const idempotencyPassed = replay.jobId === job.jobId;
const updated = await adapter.updateJob(profile.profileId, job.jobId, job.revision,
  { name: 'Edited disabled fixture', prompt: 'Still disabled; do not execute.' });
assert.equal(updated.enabled, false);
assert.equal(updated.name, 'Edited disabled fixture');
assert.notEqual(updated.revision, job.revision);
await assert.rejects(() => adapter.updateJob(profile.profileId, job.jobId, job.revision,
  { name: 'Stale edit must fail' }), /revision/i);
await adapter.deleteJob(profile.profileId, job.jobId, updated.revision);
if (!idempotencyPassed) await adapter.deleteJob(profile.profileId, replay.jobId, replay.revision);
assert(!(await adapter.listJobs(profile.profileId)).some(j => j.jobId === job.jobId));
// Exercise the real command executor with a lost result after Hermes commits.
// The separate Rust test proves persistence across SQLite reopen; this fixture
// shares a receipt object across executor instances to inject the loss precisely.
const receipts = new InMemoryHarnessDeliveryRepository();
const save = receipts.recordResult.bind(receipts);
let loseResult = true;
receipts.recordResult = async result => {
  if (loseResult) { loseResult = false; throw new Error('injected result persistence failure'); }
  return save(result);
};
const hostDeviceId = 'isolated-management-proof';
const harnessId = createHarnessId(hostDeviceId, profile.profileId);
const executor = () => new HermesHarnessCommandExecutor({ management: adapter, hostDeviceId,
  harnessId, profileId: profile.profileId, authorityEpoch: 'smoke-epoch', receipts });
const envelope = harnessCommandEnvelopeSchema.parse({ protocolVersion: 1, type: 'command',
  messageId: 'guarded-message', senderDeviceId: 'isolated-controller', targetDeviceId: hostDeviceId,
  harnessId, authorityEpoch: 'smoke-epoch', issuedAt: new Date().toISOString(),
  expiresAt: new Date(Date.now() + 60000).toISOString(), command: {
    commandId: 'guarded-command', action: 'jobs.create', draftId: 'guarded-draft',
    expectedAuthorityEpoch: 'smoke-epoch', name: 'Guarded disabled fixture',
    prompt: 'Never execute.', schedule: { kind: 'interval', expression: 'every 24h' }, enabled: false,
  } });
await assert.rejects(() => executor().execute(envelope), /injected result persistence failure/);
const recovery = await executor().execute(envelope);
assert.equal(recovery.result.error?.code, 'hermes_execution_uncertain');
const guardedJobs = await adapter.listJobs(profile.profileId);
assert.equal(guardedJobs.length, 1);
assert.equal(guardedJobs[0].enabled, false);
await adapter.deleteJob(profile.profileId, guardedJobs[0].jobId, guardedJobs[0].revision);
assert((await adapter.listProfiles()).every(p => !p.gatewayRunning));
console.log(JSON.stringify({ passed: idempotencyPassed, idempotencyPassed, guardedDeliveryPassed: true,
  checks: ['profile list/create', 'paused job creation',
  'job update/readback', 'stale revision rejected', 'job deletion'],
  gatewayStarted: false, modelInvoked: false }));
"""


MIGRATION_CHECK = r"""
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
const adapterUrl = pathToFileURL(process.env.PROBE_ADAPTER);
const { HermesDashboardManagementAdapter } = await import(adapterUrl);
const { HermesJobsApiAdapter } = await import(new URL('./jobsApi.js', adapterUrl));
const { HermesJobMigrationCoordinator } = await import(new URL('./jobMigrationCoordinator.js', adapterUrl));
const { InMemoryJobMigrationRepository, createHarnessId } =
  await import(new URL('../../../core/dist/harness-fleet/index.js', adapterUrl));
const adapter = new HermesDashboardManagementAdapter({
  baseUrl: process.env.PROBE_URL, token: process.env.PROBE_TOKEN,
  version: '0.21.5', hostDeviceId: 'isolated-management-proof',
  fetch: (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(10000) }),
});
// Two profiles on one isolated server test adapter/coordinator recovery, not
// cross-device transport. No gateway is started, so enabled jobs cannot execute.
await adapter.createProfile('migration-target', 'Migration target');
const jobs = new HermesJobsApiAdapter({ baseUrl: process.env.PROBE_URL,
  token: process.env.PROBE_TOKEN, surface: 'dashboard',
  harnessIdForProfile: profile => createHarnessId('isolated-management-proof', profile),
  fetch: (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(10000) }),
});
const management = Object.fromEntries(Object.entries({ listJobs: 'list', getJob: 'get',
  createJob: 'create', updateJob: 'update', deleteJob: 'delete', pauseJob: 'pause', resumeJob: 'resume' })
  .map(([name, method]) => [name, jobs[method].bind(jobs)]));
const source = await management.createJob('default', { name: 'Migration fixture',
  prompt: 'Do not execute this fixture.', schedule: 'every 24h', enabled: true });
const hostDeviceId = 'isolated-management-proof';
const targetHarnessId = createHarnessId(hostDeviceId, 'migration-target');
const repository = new InMemoryJobMigrationRepository();
const originalCreate = management.createJob.bind(management);
let loseCreate = true;
management.createJob = async (...args) => {
  const job = await originalCreate(...args);
  if (loseCreate) { loseCreate = false; throw new Error('injected response loss after creation'); }
  return job;
};
const makeCoordinator = () => new HermesJobMigrationCoordinator({ source: management, repository,
  resolveTarget: async () => ({ hostDeviceId, harnessId: targetHarnessId,
    profileId: 'migration-target', authorityEpoch: 'migration-epoch', management }) });
const input = { migrationId: 'real-migration-proof', sourceHarnessId: source.harnessId,
  sourceProfileId: 'default', sourceJobId: source.jobId, expectedSourceRevision: source.revision,
  targetHostDeviceId: hostDeviceId, targetHarnessId, targetProfileId: 'migration-target',
  targetAuthorityEpoch: 'migration-epoch' };
await assert.rejects(() => makeCoordinator().migrate(input), /injected response loss/);
assert.equal((await management.getJob('default', source.jobId)).enabled, false);
const staged = await management.listJobs('migration-target');
assert.equal(staged.length, 1);
assert.equal(staged[0].enabled, false);
const [recovered] = await makeCoordinator().recover();
assert.equal(recovered.state, 'committed');
const targets = await management.listJobs('migration-target');
assert.equal(targets.length, 1);
assert.equal(targets[0].jobId, staged[0].jobId);
assert.equal(targets[0].enabled, true);
assert.equal((await management.getJob('default', source.jobId)).enabled, false);
for (const profile of ['default', 'migration-target']) {
  for (const job of await management.listJobs(profile)) await management.deleteJob(profile, job.jobId, job.revision);
}
assert((await adapter.listProfiles()).every(p => !p.gatewayRunning));
console.log(JSON.stringify({ passed: true, migrationRecoveryPassed: true,
  gatewayStarted: false, modelInvoked: false, crossDeviceTransportTested: false, schedulerStartupTested: false }));
"""


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--hermes', type=Path, required=True)
    parser.add_argument('--migration', action='store_true', help='Test migration between isolated profiles without starting a gateway')
    args = parser.parse_args()
    hermes = args.hermes.resolve(strict=True)
    node = shutil.which('node')
    if not node:
        parser.error('Node is required.')
    repo = Path(__file__).resolve().parent.parent
    adapter = repo / 'packages/adapters/dist/hermes/dashboardManagement.js'
    if not adapter.is_file():
        parser.error('Build @assistant/core and @assistant/adapters first.')
    root = Path(tempfile.mkdtemp(prefix='assistant-management-smoke-')).resolve()
    print(f'Evidence: {root}', flush=True)
    home = root / 'home'
    home.mkdir()
    (home / 'config.yaml').write_text(json.dumps({'auxiliary': {'title_generation': {'enabled': False}}}))
    with socket.socket() as listener:
        listener.bind(('127.0.0.1', 0))
        port = listener.getsockname()[1]
    base_url = f'http://127.0.0.1:{port}'
    token = secrets.token_urlsafe(32)
    env = {k: os.environ[k] for k in ('PATH', 'HOME', 'LANG', 'TMPDIR', 'SYSTEMROOT') if k in os.environ}
    env.update(HERMES_HOME=str(home), HERMES_DASHBOARD_SESSION_TOKEN=token)
    log = (root / 'server.log').open('w')
    process = subprocess.Popen([str(hermes), 'serve', '--host', '127.0.0.1', '--port', str(port), '--skip-build'],
        cwd=root, env=env, stdin=subprocess.DEVNULL, stdout=log, stderr=log, start_new_session=os.name == 'posix')
    result = {'passed': False}
    try:
        deadline = time.monotonic() + 60
        while time.monotonic() < deadline:
            if process.poll() is not None:
                raise RuntimeError('Hermes server exited; inspect server.log')
            try:
                request = urllib.request.Request(base_url + '/api/profiles', headers={'Authorization': f'Bearer {token}'})
                with urllib.request.urlopen(request, timeout=2) as response:
                    if response.status == 200:
                        break
            except OSError:
                time.sleep(0.2)
        else:
            raise TimeoutError('Hermes management readiness timed out')
        checked = subprocess.run([node, '--input-type=module', '-e', MIGRATION_CHECK if args.migration else CHECK], cwd=repo,
            env={**env, 'PROBE_ADAPTER': str(adapter), 'PROBE_URL': base_url, 'PROBE_TOKEN': token},
            capture_output=True, text=True, timeout=90)
        (root / 'adapter.log').write_text(checked.stderr)
        if checked.returncode:
            raise RuntimeError('Production management adapter check failed; inspect adapter.log')
        result = json.loads(checked.stdout)
    except Exception as error:
        result['error'] = str(error)
    finally:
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
        log.close()
        (root / 'result.json').write_text(json.dumps(result, indent=2) + '\n')
    print(json.dumps(result, indent=2))
    return 0 if result['passed'] else 1


if __name__ == '__main__':
    raise SystemExit(main())
