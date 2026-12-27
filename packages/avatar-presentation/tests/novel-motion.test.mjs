import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import ts from 'typescript';
import * as THREE from 'three';

async function loadTs(rel) {
  const file = new URL(`./.novel-${process.pid}-${Math.random().toString(36).slice(2)}.mjs`, import.meta.url);
  let source = fs.readFileSync(new URL(rel, import.meta.url), 'utf8');
  if (rel.endsWith('novelMotion.ts')) {
    const baked = await transpilePath('../src/bakedMotion.ts');
    const retarget = await transpilePath('../src/retarget.ts');
    source = source
      .replace('./motionLibrary.mjs', '../src/motionLibrary.mjs')
      .replace('./bakedMotion.js', baked.href)
      .replace('./retarget.js', retarget.href);
    fs.writeFileSync(file, ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText);
    try { return await import(file.href); } finally {
      fs.unlinkSync(file); fs.unlinkSync(baked); fs.unlinkSync(retarget);
    }
  }
  fs.writeFileSync(file, ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText);
  try { return await import(file.href); } finally { fs.unlinkSync(file); }
}

async function transpilePath(rel) {
  const file = new URL(`./.novel-dep-${process.pid}-${Math.random().toString(36).slice(2)}.mjs`, import.meta.url);
  fs.writeFileSync(file, ts.transpileModule(fs.readFileSync(new URL(rel, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText);
  return file;
}

const {
  KIMODO_REVIEW,
  retargetKimodoSoma,
  retargetNovelMotion,
  createNovelMotionCache,
  createKimodoLoopbackProvider,
  createNovelMotionHost,
} = await loadTs('../src/novelMotion.ts');

const SOMA_BONES = [
  'Pelvis', 'Spine1', 'Spine2', 'Neck', 'Head',
  'LeftShoulder', 'LeftArm', 'LeftForeArm', 'LeftHand',
  'RightShoulder', 'RightArm', 'RightForeArm', 'RightHand',
  'LeftUpLeg', 'LeftLeg', 'LeftFoot', 'RightUpLeg', 'RightLeg', 'RightFoot',
];

function makeSomaWaveClip(fps = 30, duration = 2.0) {
  const count = Math.round(fps * duration) + 1;
  const times = Array.from({ length: count }, (_, i) => Number((i / fps).toFixed(4)));
  const q = new THREE.Quaternion();
  const euler = new THREE.Euler();
  const bones = SOMA_BONES.map(name => {
    const rotations = [];
    const positions = name === 'Pelvis' ? [] : undefined;
    for (let i = 0; i < count; i++) {
      const t = times[i] / duration;
      const env = Math.sin(Math.PI * t);
      if (name === 'RightArm') euler.set(0, 0, -1.9 * env);
      else if (name === 'RightForeArm') euler.set(0, 0, -0.6 * env + 0.35 * env * Math.sin(t * Math.PI * 6));
      else if (name === 'Pelvis') euler.set(0, 0.06 * Math.sin(t * Math.PI * 2), 0.04 * env);
      else euler.set(0, 0, 0);
      q.setFromEuler(euler);
      rotations.push(q.x, q.y, q.z, q.w);
      if (positions) positions.push(0.08 * Math.sin(t * Math.PI * 2), 0.92 + 0.02 * Math.sin(t * Math.PI * 4), 0.05);
    }
    return { name, rotations, ...(positions ? { positions } : {}) };
  });
  return { format: 'kimodo-soma-v1', name: 'wave-soma', fps, duration, sourceHipsHeight: 0.92, times, bones };
}

function makeMockVrm(metaVersion = '1') {
  const root = new THREE.Group();
  const map = new Map();
  const names = [
    'hips', 'spine', 'chest', 'upperChest', 'neck', 'head',
    'leftShoulder', 'leftUpperArm', 'leftLowerArm', 'leftHand',
    'rightShoulder', 'rightUpperArm', 'rightLowerArm', 'rightHand',
    'leftUpperLeg', 'leftLowerLeg', 'leftFoot', 'rightUpperLeg', 'rightLowerLeg', 'rightFoot',
  ];
  for (const n of names) {
    const b = new THREE.Bone(); b.name = n;
    if (n === 'hips') b.position.set(0, 0.85, 0);
    root.add(b); map.set(n, b);
  }
  return {
    meta: { metaVersion },
    humanoid: {
      normalizedRestPose: { hips: { position: [0, 0.85, 0] } },
      getNormalizedBoneNode: name => map.get(name) ?? null,
    },
    nodes: map,
  };
}

test('Kimodo review records conditional-go for SOMA + Qwen3-0.6B and rejects non-commercial SMPL-X', () => {
  assert.equal(KIMODO_REVIEW.decision, 'conditional-go');
  assert.equal(KIMODO_REVIEW.approvedModel.bundled, false);
  assert.equal(KIMODO_REVIEW.maxJobsPerHost, 1);
  assert.ok(KIMODO_REVIEW.rejectedModels.some(m => m.id.includes('SMPLX')));
});

test('retargetKimodoSoma maps SOMA joints to VRM, keeps vertical-only hips motion and rejects malformed clips', async () => {
  const vrm1 = makeMockVrm('1');
  const clip = makeSomaWaveClip(30, 2.0);
  const retargeted = retargetKimodoSoma(clip, vrm1, 'wave');
  assert.equal(retargeted.name, 'kimodo-wave');
  assert.equal(retargeted.duration, 2.0);
  assert.ok(retargeted.tracks.length >= 19);
  const hipPos = retargeted.tracks.find(tr => tr.name === `${vrm1.nodes.get('hips').uuid}.position`);
  assert.ok(hipPos, 'scaled vertical hip track retained');
  for (let i = 0; i < hipPos.values.length; i += 3) {
    assert.equal(hipPos.values[i], 0, 'horizontal X translation owned by desktop placement');
    assert.equal(hipPos.values[i + 2], 0, 'horizontal Z translation owned by desktop placement');
    assert.ok(hipPos.values[i + 1] > 0.8 && hipPos.values[i + 1] < 0.9);
  }
  // VRM0 parity flips X and Z quaternion components.
  const vrm0 = makeMockVrm('0');
  const retargeted0 = await retargetNovelMotion({ format: 'kimodo-soma-v1', data: clip }, vrm0);
  const arm1 = retargeted.tracks.find(tr => tr.name === `${vrm1.nodes.get('rightUpperArm').uuid}.quaternion`);
  const arm0 = retargeted0.tracks.find(tr => tr.name === `${vrm0.nodes.get('rightUpperArm').uuid}.quaternion`);
  assert.ok(Math.abs(arm1.values[30 * 4 + 2] + arm0.values[30 * 4 + 2]) < 1e-6);

  // Malformed clips fail before playback.
  assert.throws(() => retargetKimodoSoma({ ...clip, duration: 90 }, vrm1), /Invalid/);
  assert.throws(() => retargetKimodoSoma({ ...clip, bones: clip.bones.slice(0, 5) }, vrm1), /Invalid/);
  const dup = structuredClone(clip);
  dup.bones.push({ ...dup.bones[0], name: 'Hips' });
  assert.throws(() => retargetKimodoSoma(dup, vrm1), /Duplicate/);
  const zeroQ = structuredClone(clip);
  zeroQ.bones[0].rotations.fill(0, 0, 4);
  assert.throws(() => retargetKimodoSoma(zeroQ, vrm1), /Malformed quaternion/);
});

test('loopback provider rejects remote hosts, non-http schemes and embedded credentials', () => {
  assert.throws(() => createKimodoLoopbackProvider({ endpoint: 'https://example.com/generate' }), /http/);
  assert.throws(() => createKimodoLoopbackProvider({ endpoint: 'http://192.168.1.50:8787/generate' }), /loopback/);
  assert.throws(() => createKimodoLoopbackProvider({ endpoint: 'http://user:pass@127.0.0.1:8787/generate' }), /Credentials/);
  const local = createKimodoLoopbackProvider({ endpoint: 'http://127.0.0.1:8787/generate' });
  assert.equal(local.id, 'kimodo-soma-qwen3-0.6b');
});

test('novel motion host enforces 1 job per host, cancellation, bounded cache reuse and offline fallback', async () => {
  let providerCalls = 0, abortedCount = 0;
  let online = false;
  const clip = makeSomaWaveClip(30, 1.5);
  let releaseFirst;
  const provider = {
    id: 'kimodo-test',
    generate(_req, signal) {
      providerCalls++;
      return new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => { abortedCount++; reject(new Error('aborted')); }, { once: true });
        releaseFirst = () => resolve({ format: 'kimodo-soma-v1', data: clip });
      });
    },
  };
  const cache = createNovelMotionCache({ maxEntries: 2 });
  const host = createNovelMotionHost({ provider: null, isOnline: () => online, cache });

  // 1. Unconfigured provider -> immediate procedural fallback.
  const unconfigured = await host.request({ prompt: 'friendly wave', fallbackMotion: 'wave' });
  assert.equal(unconfigured.status, 'fallback');
  assert.equal(unconfigured.motionName, 'wave');
  assert.equal(unconfigured.reason, 'provider_unconfigured');

  // 2. Offline -> automatic procedural fallback with zero provider calls.
  host.setProvider(provider);
  const offlineRes = await host.request({ prompt: 'friendly wave', fallbackMotion: 'wave' });
  assert.equal(offlineRes.status, 'fallback');
  assert.equal(offlineRes.reason, 'offline');
  assert.equal(providerCalls, 0);

  // 3. Online: single-job limit rejects 2nd concurrent request without launching a 2nd job.
  online = true;
  const firstPromise = host.request({ prompt: 'friendly wave', fallbackMotion: 'wave' });
  assert.equal(host.busy(), true);
  const concurrent = await host.request({ prompt: 'happy clap', fallbackMotion: 'clap' });
  assert.equal(concurrent.status, 'fallback');
  assert.equal(concurrent.reason, 'host_busy');
  assert.equal(concurrent.motionName, 'clap');
  assert.equal(providerCalls, 1, 'strictly one generation job per host');

  // 4. Complete first job -> cached, then repeat request reuses cache with 0 new provider calls (even offline!).
  releaseFirst();
  const first = await firstPromise;
  assert.equal(first.status, 'novel');
  assert.equal(first.metrics.cached, false);
  assert.equal(host.busy(), false);

  online = false;
  const second = await host.request({ prompt: '  Friendly   Wave  ', fallbackMotion: 'wave' });
  assert.equal(second.status, 'novel');
  assert.equal(second.metrics.cached, true);
  assert.equal(providerCalls, 1, 'cache hit works offline with zero provider calls');

  // 5. Cancellation aborts AbortSignal immediately, frees host slot, and never caches late data.
  online = true;
  const cancelPromise = host.request({ prompt: 'stretch arms', fallbackMotion: 'stretch' });
  assert.equal(host.busy(), true);
  assert.equal(host.cancel(), true);
  assert.equal(host.busy(), false);
  const cancelled = await cancelPromise;
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(abortedCount, 1);
  assert.equal(cache.stats().entries, 1, 'cancelled job must never pollute cache');

  // 6. Timeout falls back cleanly to procedural motion.
  const slowHost = createNovelMotionHost({
    provider: { id: 'slow', generate: (_req, signal) => new Promise((_res, rej) => signal.addEventListener('abort', () => rej(new Error('timeout')), { once: true })) },
    isOnline: () => true,
  });
  const timedOut = await slowHost.request({ prompt: 'slow bow', fallbackMotion: 'nod', timeoutMs: 60 });
  assert.equal(timedOut.status, 'fallback');
  assert.equal(timedOut.reason, 'timeout');
  assert.equal(timedOut.motionName, 'nod');
  assert.equal(slowHost.busy(), false);
});
