import * as THREE from 'three';
import type { VRM, VRMHumanBoneName } from '@pixiv/three-vrm';
import { BUILTIN_MOTION_NAMES } from './motionLibrary.mjs';
import { retargetBakedMotion } from './bakedMotion.js';
import { isVRMA, retargetVRMA, type AnimationKind } from './retarget.js';

export const MAX_NOVEL_PAYLOAD_BYTES = 2 * 1024 * 1024;
export const MAX_NOVEL_DURATION_SEC = 30;
export const MAX_NOVEL_FRAMES = 900;

/** Recorded P7.1 review metadata; weights are never bundled in Avatar. */
export const KIMODO_REVIEW = Object.freeze({
  decision: 'conditional-go' as const,
  approvedModel: {
    id: 'nvidia/Kimodo-SOMA-RP-v1',
    license: 'NVIDIA Open Model License',
    weightBytes: 1_130_000_000,
    bundled: false,
  },
  approvedEncoder: {
    id: 'Qwen/Qwen3-0.6B',
    adapterId: 'ubaada/kimodo-qwen3-0.6b-adapter',
    license: 'Apache-2.0',
    adapterBytes: 67_000_000,
    estimatedVramGbBf16: [1.86, 2.43] as const,
    estimatedVramGb4Bit: 0.85,
  },
  rejectedModels: [
    { id: 'nvidia/Kimodo-SMPLX-RP-v1', reason: 'Non-commercial research license (NVIDIA Internal Scientific R&D)' },
    { id: 'meta-llama/Meta-Llama-3-8B-Instruct', reason: 'Gated license and ~17.2 GB VRAM footprint' },
  ],
  maxJobsPerHost: 1,
});

/** SOMA / Kimodo humanoid joint names mapped onto canonical VRM normalized bones. */
export const SOMA_TO_VRM_BONES: Readonly<Record<string, VRMHumanBoneName>> = Object.freeze({
  Pelvis: 'hips', Hips: 'hips', hips: 'hips',
  Spine: 'spine', Spine1: 'spine', spine: 'spine',
  Spine2: 'chest', Chest: 'chest', chest: 'chest',
  Spine3: 'upperChest', UpperChest: 'upperChest', upperChest: 'upperChest',
  Neck: 'neck', Neck1: 'neck', neck: 'neck',
  Head: 'head', head: 'head',
  LeftShoulder: 'leftShoulder', leftShoulder: 'leftShoulder',
  RightShoulder: 'rightShoulder', rightShoulder: 'rightShoulder',
  LeftArm: 'leftUpperArm', LeftUpperArm: 'leftUpperArm', leftUpperArm: 'leftUpperArm',
  RightArm: 'rightUpperArm', RightUpperArm: 'rightUpperArm', rightUpperArm: 'rightUpperArm',
  LeftForeArm: 'leftLowerArm', LeftLowerArm: 'leftLowerArm', leftLowerArm: 'leftLowerArm',
  RightForeArm: 'rightLowerArm', RightLowerArm: 'rightLowerArm', rightLowerArm: 'rightLowerArm',
  LeftHand: 'leftHand', leftHand: 'leftHand',
  RightHand: 'rightHand', rightHand: 'rightHand',
  LeftUpLeg: 'leftUpperLeg', LeftUpperLeg: 'leftUpperLeg', leftUpperLeg: 'leftUpperLeg',
  RightUpLeg: 'rightUpperLeg', RightUpperLeg: 'rightUpperLeg', rightUpperLeg: 'rightUpperLeg',
  LeftLeg: 'leftLowerLeg', LeftLowerLeg: 'leftLowerLeg', leftLowerLeg: 'leftLowerLeg',
  RightLeg: 'rightLowerLeg', RightLowerLeg: 'rightLowerLeg', rightLowerLeg: 'rightLowerLeg',
  LeftFoot: 'leftFoot', leftFoot: 'leftFoot',
  RightFoot: 'rightFoot', rightFoot: 'rightFoot',
  LeftToeBase: 'leftToes', LeftToes: 'leftToes', leftToes: 'leftToes',
  RightToeBase: 'rightToes', RightToes: 'rightToes', rightToes: 'rightToes',
});

export interface KimodoSomaBone {
  name: string;
  /** Local bone quaternions [x, y, z, w] per frame in Y-up right-handed space. */
  rotations: number[];
  /** Optional rest-world quaternion [x, y, z, w] when rotations are world/rest-offset. */
  restWorld?: number[];
  parentRestWorld?: number[];
  /** Optional pelvis translations [x, y, z] per frame (only vertical Y is retained). */
  positions?: number[];
}

export interface KimodoSomaClip {
  format: 'kimodo-soma-v1';
  name: string;
  fps: number;
  duration: number;
  sourceHipsHeight: number;
  times: number[];
  bones: KimodoSomaBone[];
}

export type NovelMotionPayload =
  | { format: 'kimodo-soma-v1'; data: KimodoSomaClip; byteLength?: number }
  | { format: 'vrma'; bytes: ArrayBuffer }
  | { format: 'baked-v1'; bytes: ArrayBuffer };

export interface NovelMotionRequest {
  prompt: string;
  /** Canonical built-in procedural fallback when offline, unconfigured, or failed. */
  fallbackMotion?: string;
  durationSec?: number;
  timeoutMs?: number;
}

export interface NovelMotionProvider {
  id: string;
  generate(
    request: { prompt: string; durationSec: number },
    signal: AbortSignal,
  ): Promise<NovelMotionPayload>;
}

export interface NovelMotionMetrics {
  coldStartMs: number;
  generateMs: number;
  retargetMs: number;
  totalMs: number;
  cached: boolean;
  heapDeltaBytes: number;
}

export type NovelMotionResult =
  | {
      status: 'novel';
      source: 'novel';
      cacheKey: string;
      payload: NovelMotionPayload;
      fallbackMotion: string;
      metrics: NovelMotionMetrics;
    }
  | {
      status: 'fallback';
      source: 'procedural-fallback';
      cacheKey: string;
      motionName: string;
      reason: string;
      metrics: NovelMotionMetrics;
    }
  | {
      status: 'cancelled';
      source: 'cancelled';
      cacheKey: string;
      reason: string;
      metrics: NovelMotionMetrics;
    };

const finiteArray = (a: unknown, expectedLen: number): a is number[] =>
  Array.isArray(a) && a.length === expectedLen && a.every(v => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) < 10_000);

function payloadSize(payload: NovelMotionPayload): number {
  if (payload.format === 'vrma' || payload.format === 'baked-v1') return payload.bytes.byteLength;
  return payload.byteLength ?? JSON.stringify(payload.data).length;
}

/** Validate and retarget a 30 Hz Kimodo-SOMA humanoid clip onto VRM normalized bones. */
export function retargetKimodoSoma(clip: KimodoSomaClip, vrm: VRM, label = 'novel'): THREE.AnimationClip {
  if (
    !clip || clip.format !== 'kimodo-soma-v1' ||
    typeof clip.name !== 'string' || !clip.name.trim() || clip.name.length > 80 ||
    !Number.isFinite(clip.fps) || clip.fps < 10 || clip.fps > 120 ||
    !Number.isFinite(clip.duration) || clip.duration < 0.2 || clip.duration > MAX_NOVEL_DURATION_SEC ||
    !Number.isFinite(clip.sourceHipsHeight) || clip.sourceHipsHeight <= 0.05 || clip.sourceHipsHeight > 3 ||
    !Array.isArray(clip.times) || clip.times.length < 2 || clip.times.length > MAX_NOVEL_FRAMES ||
    !finiteArray(clip.times, clip.times.length) ||
    clip.times[0] !== 0 || Math.abs(clip.times.at(-1)! - clip.duration) > 0.05 ||
    clip.times.some((v, i) => i > 0 && v <= clip.times[i - 1]) ||
    !Array.isArray(clip.bones) || clip.bones.length < 15 || clip.bones.length > 64
  ) {
    throw new Error('Invalid Kimodo SOMA humanoid clip.');
  }
  const tracks: THREE.KeyframeTrack[] = [];
  const seen = new Set<VRMHumanBoneName>();
  const flipVrm0 = vrm.meta.metaVersion === '0';
  for (const bone of clip.bones) {
    if (typeof bone?.name !== 'string') throw new Error('Invalid SOMA bone entry.');
    const mapped = SOMA_TO_VRM_BONES[bone.name];
    if (!mapped) continue;
    if (seen.has(mapped)) throw new Error(`Duplicate SOMA humanoid bone binding: ${mapped}`);
    if (!finiteArray(bone.rotations, clip.times.length * 4)) {
      throw new Error(`Invalid quaternion track for ${bone.name}.`);
    }
    seen.add(mapped);
    const node = vrm.humanoid.getNormalizedBoneNode(mapped);
    if (!node) continue;
    const hasRest = bone.restWorld !== undefined && bone.parentRestWorld !== undefined;
    if (hasRest && (!finiteArray(bone.restWorld, 4) || !finiteArray(bone.parentRestWorld, 4))) {
      throw new Error(`Invalid rest-world basis for ${bone.name}.`);
    }
    const parentRest = hasRest ? new THREE.Quaternion(...(bone.parentRestWorld as [number, number, number, number])).normalize() : null;
    const invRest = hasRest ? new THREE.Quaternion(...(bone.restWorld as [number, number, number, number])).normalize().invert() : null;
    const values = new Float32Array(clip.times.length * 4);
    let prev: THREE.Quaternion | undefined;
    for (let i = 0; i < clip.times.length; i++) {
      const o = i * 4;
      const len = Math.hypot(bone.rotations[o], bone.rotations[o + 1], bone.rotations[o + 2], bone.rotations[o + 3]);
      if (len < 0.5 || len > 2.0) throw new Error(`Malformed quaternion at frame ${i} for ${bone.name}.`);
      const q = new THREE.Quaternion(bone.rotations[o], bone.rotations[o + 1], bone.rotations[o + 2], bone.rotations[o + 3]).normalize();
      if (parentRest && invRest) q.premultiply(parentRest).multiply(invRest).normalize();
      if (flipVrm0) { q.x = -q.x; q.z = -q.z; }
      if (prev && prev.dot(q) < 0) { q.x = -q.x; q.y = -q.y; q.z = -q.z; q.w = -q.w; }
      q.toArray(values, o);
      prev = q.clone();
    }
    tracks.push(new THREE.QuaternionKeyframeTrack(`${node.uuid}.quaternion`, clip.times.slice(), values));
    if (mapped === 'hips' && bone.positions) {
      if (!finiteArray(bone.positions, clip.times.length * 3)) {
        throw new Error('Invalid SOMA pelvis positions.');
      }
      const targetHeight = vrm.humanoid.normalizedRestPose.hips?.position?.[1] ?? node.position.y;
      const scale = targetHeight > 0 ? targetHeight / clip.sourceHipsHeight : 1;
      // Retain scaled vertical pelvis motion; desktop placement owns horizontal translation.
      const positions = new Float32Array(clip.times.length * 3);
      for (let i = 0; i < clip.times.length; i++) {
        positions[i * 3] = 0;
        positions[i * 3 + 1] = bone.positions[i * 3 + 1] * scale;
        positions[i * 3 + 2] = 0;
      }
      tracks.push(new THREE.VectorKeyframeTrack(`${node.uuid}.position`, clip.times.slice(), positions));
    }
  }
  if (!seen.has('hips') || tracks.length < 15) {
    throw new Error('Kimodo SOMA clip does not cover a usable humanoid rig.');
  }
  return new THREE.AnimationClip(`kimodo-${label}`, clip.duration, tracks);
}

/** Retarget any supported optional novel motion payload onto a VRM model. */
export async function retargetNovelMotion(
  payload: NovelMotionPayload,
  vrm: VRM,
  kind: AnimationKind = 'wave',
): Promise<THREE.AnimationClip> {
  if (payloadSize(payload) > MAX_NOVEL_PAYLOAD_BYTES) {
    throw new Error('Novel motion payload exceeds 2 MiB limit.');
  }
  if (payload.format === 'kimodo-soma-v1') return retargetKimodoSoma(payload.data, vrm, payload.data.name);
  if (payload.format === 'vrma') {
    if (!isVRMA(payload.bytes)) throw new Error('Expected binary VRMA payload.');
    return retargetVRMA(payload.bytes, vrm, kind);
  }
  return retargetBakedMotion(payload.bytes, vrm, kind);
}

export function normalizeNovelCacheKey(prompt: string, fallbackMotion: string, durationSec: number, providerId: string): string {
  const cleanPrompt = prompt.trim().toLowerCase().replace(/\s+/g, ' ').slice(0, 240);
  const roundedDur = Math.round(Math.min(MAX_NOVEL_DURATION_SEC, Math.max(0.5, durationSec)) * 10) / 10;
  return `${providerId}|${fallbackMotion}|${roundedDur}|${cleanPrompt}`;
}

/** Bounded in-memory LRU cache for optional generated clips. */
export function createNovelMotionCache(options: { maxEntries?: number; maxTotalBytes?: number } = {}) {
  const maxEntries = options.maxEntries ?? 32;
  const maxTotalBytes = options.maxTotalBytes ?? 16 * 1024 * 1024;
  const store = new Map<string, { payload: NovelMotionPayload; bytes: number }>();
  let totalBytes = 0, hits = 0, misses = 0, evictions = 0;

  return {
    get(key: string): NovelMotionPayload | undefined {
      const entry = store.get(key);
      if (!entry) { misses++; return undefined; }
      hits++;
      // Refresh LRU recency.
      store.delete(key);
      store.set(key, entry);
      return entry.payload;
    },
    set(key: string, payload: NovelMotionPayload): boolean {
      const bytes = payloadSize(payload);
      if (bytes <= 0 || bytes > MAX_NOVEL_PAYLOAD_BYTES) return false;
      const existing = store.get(key);
      if (existing) { totalBytes -= existing.bytes; store.delete(key); }
      while (store.size > 0 && (store.size >= maxEntries || totalBytes + bytes > maxTotalBytes)) {
        const oldest = store.keys().next().value;
        if (oldest === undefined) break;
        const removed = store.get(oldest)!;
        totalBytes -= removed.bytes;
        store.delete(oldest);
        evictions++;
      }
      if (totalBytes + bytes > maxTotalBytes) return false;
      store.set(key, { payload, bytes });
      totalBytes += bytes;
      return true;
    },
    clear() { store.clear(); totalBytes = 0; },
    stats() { return { entries: store.size, totalBytes, hits, misses, evictions }; },
  };
}

/** Strictly loopback-only HTTP provider for a user-installed local Kimodo + Qwen3-0.6B worker. */
export function createKimodoLoopbackProvider(config: { endpoint: string; id?: string; fetchImpl?: typeof fetch }): NovelMotionProvider {
  const parsed = new URL(config.endpoint);
  if (parsed.protocol !== 'http:') throw new Error('Kimodo provider requires local http:// loopback.');
  if (parsed.username || parsed.password) throw new Error('Credentials are not allowed in provider URL.');
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)) {
    throw new Error('Kimodo provider is restricted to loopback hosts (127.0.0.1 / localhost).');
  }
  const fetchFn = config.fetchImpl ?? globalThis.fetch;
  return {
    id: config.id ?? 'kimodo-soma-qwen3-0.6b',
    async generate(request, signal) {
      const response = await fetchFn(parsed.toString(), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: request.prompt, durationSec: request.durationSec, skeleton: 'soma' }),
        signal,
      });
      if (!response.ok) throw new Error(`Kimodo worker returned HTTP ${response.status}.`);
      const contentType = response.headers.get('content-type') ?? '';
      if (contentType.includes('application/octet-stream') || contentType.includes('model/gltf-binary')) {
        const bytes = await response.arrayBuffer();
        if (bytes.byteLength > MAX_NOVEL_PAYLOAD_BYTES) throw new Error('Kimodo VRMA payload exceeds 2 MiB.');
        return { format: 'vrma', bytes };
      }
      const text = await response.text();
      if (text.length > MAX_NOVEL_PAYLOAD_BYTES) throw new Error('Kimodo JSON payload exceeds 2 MiB.');
      const data = JSON.parse(text) as KimodoSomaClip;
      return { format: 'kimodo-soma-v1', data, byteLength: text.length };
    },
  };
}

function readHeapBytes(): number {
  const mem = (globalThis as { performance?: { memory?: { usedJSHeapSize?: number } }; process?: { memoryUsage?: () => { heapUsed: number } } });
  if (typeof mem.performance?.memory?.usedJSHeapSize === 'number') return mem.performance.memory.usedJSHeapSize;
  if (typeof mem.process?.memoryUsage === 'function') return mem.process.memoryUsage().heapUsed;
  return 0;
}

/**
 * Single-job-per-host optional novel motion coordinator.
 * Guarantees: at most 1 active generation job per host, immediate cancellation,
 * bounded cache reuse, and automatic offline/error fallback to procedural motion.
 */
export function createNovelMotionHost(options: {
  provider?: NovelMotionProvider | null;
  isOnline?: () => boolean;
  cache?: ReturnType<typeof createNovelMotionCache>;
} = {}) {
  const cache = options.cache ?? createNovelMotionCache();
  let provider: NovelMotionProvider | null = options.provider ?? null;
  const isOnline = options.isOnline ?? (() => true);
  let activeJob: { id: number; controller: AbortController; cancelled: boolean } | null = null;
  let nextJobId = 0;
  let warmed = false;
  let totalGenerations = 0, totalFallbacks = 0, totalCancelled = 0, totalRejectedBusy = 0;

  function resolveFallback(name?: string): string {
    return name && (BUILTIN_MOTION_NAMES as readonly string[]).includes(name) ? name : 'wave';
  }

  return {
    cache,
    setProvider(next: NovelMotionProvider | null) {
      this.cancel();
      provider = next;
      warmed = false;
    },
    busy() { return activeJob !== null; },
    cancel(jobId?: number): boolean {
      if (!activeJob) return false;
      if (jobId !== undefined && activeJob.id !== jobId) return false;
      const target = activeJob;
      target.cancelled = true;
      activeJob = null;
      totalCancelled++;
      target.controller.abort();
      return true;
    },
    stats() {
      return {
        busy: activeJob !== null,
        maxJobsPerHost: 1,
        warmed,
        providerId: provider?.id ?? null,
        totalGenerations,
        totalFallbacks,
        totalCancelled,
        totalRejectedBusy,
        cache: cache.stats(),
      };
    },
    async request(spec: NovelMotionRequest): Promise<NovelMotionResult> {
      const t0 = performance.now();
      const heap0 = readHeapBytes();
      const fallbackMotion = resolveFallback(spec.fallbackMotion);
      const durationSec = Number.isFinite(spec.durationSec)
        ? Math.min(MAX_NOVEL_DURATION_SEC, Math.max(0.5, spec.durationSec!))
        : 2.4;
      const prompt = typeof spec.prompt === 'string' ? spec.prompt.trim().slice(0, 240) : '';
      const providerId = provider?.id ?? 'none';
      const cacheKey = normalizeNovelCacheKey(prompt, fallbackMotion, durationSec, providerId);

      const makeMetrics = (coldStartMs: number, generateMs: number, cached: boolean): NovelMotionMetrics => ({
        coldStartMs: Math.round(coldStartMs * 100) / 100,
        generateMs: Math.round(generateMs * 100) / 100,
        retargetMs: 0,
        totalMs: Math.round((performance.now() - t0) * 100) / 100,
        cached,
        heapDeltaBytes: Math.max(0, readHeapBytes() - heap0),
      });

      if (!prompt) {
        totalFallbacks++;
        return { status: 'fallback', source: 'procedural-fallback', cacheKey, motionName: fallbackMotion, reason: 'empty_prompt', metrics: makeMetrics(0, 0, false) };
      }

      // Cache hit works even while offline and consumes zero generation slots.
      const cached = cache.get(cacheKey);
      if (cached) {
        return { status: 'novel', source: 'novel', cacheKey, payload: cached, fallbackMotion, metrics: makeMetrics(0, 0, true) };
      }

      if (!provider) {
        totalFallbacks++;
        return { status: 'fallback', source: 'procedural-fallback', cacheKey, motionName: fallbackMotion, reason: 'provider_unconfigured', metrics: makeMetrics(0, 0, false) };
      }
      if (!isOnline()) {
        totalFallbacks++;
        return { status: 'fallback', source: 'procedural-fallback', cacheKey, motionName: fallbackMotion, reason: 'offline', metrics: makeMetrics(0, 0, false) };
      }

      // Enforce strictly one optional generation job per host.
      if (activeJob) {
        totalRejectedBusy++;
        totalFallbacks++;
        return { status: 'fallback', source: 'procedural-fallback', cacheKey, motionName: fallbackMotion, reason: 'host_busy', metrics: makeMetrics(0, 0, false) };
      }

      const job = { id: ++nextJobId, controller: new AbortController(), cancelled: false };
      activeJob = job;
      const timeoutMs = Number.isFinite(spec.timeoutMs) ? Math.min(30_000, Math.max(50, spec.timeoutMs!)) : 8000;
      let timedOut = false;
      const timer = setTimeout(() => { timedOut = true; job.controller.abort(); }, timeoutMs);
      const genStart = performance.now();
      const isCold = !warmed;
      try {
        const payload = await provider.generate({ prompt, durationSec }, job.controller.signal);
        clearTimeout(timer);
        if (job.cancelled || job.controller.signal.aborted) {
          if (timedOut) {
            totalFallbacks++;
            return { status: 'fallback', source: 'procedural-fallback', cacheKey, motionName: fallbackMotion, reason: 'timeout', metrics: makeMetrics(0, performance.now() - genStart, false) };
          }
          return { status: 'cancelled', source: 'cancelled', cacheKey, reason: 'cancelled', metrics: makeMetrics(0, performance.now() - genStart, false) };
        }
        if (payloadSize(payload) > MAX_NOVEL_PAYLOAD_BYTES) {
          throw new Error('payload_too_large');
        }
        const genMs = performance.now() - genStart;
        warmed = true;
        totalGenerations++;
        cache.set(cacheKey, payload);
        return {
          status: 'novel',
          source: 'novel',
          cacheKey,
          payload,
          fallbackMotion,
          metrics: makeMetrics(isCold ? genMs : 0, genMs, false),
        };
      } catch (error) {
        clearTimeout(timer);
        if (job.cancelled) {
          return { status: 'cancelled', source: 'cancelled', cacheKey, reason: 'cancelled', metrics: makeMetrics(0, performance.now() - genStart, false) };
        }
        totalFallbacks++;
        const reason = timedOut ? 'timeout' : error instanceof Error ? error.message : 'provider_error';
        return { status: 'fallback', source: 'procedural-fallback', cacheKey, motionName: fallbackMotion, reason, metrics: makeMetrics(0, performance.now() - genStart, false) };
      } finally {
        if (activeJob?.id === job.id) activeJob = null;
      }
    },
  };
}
