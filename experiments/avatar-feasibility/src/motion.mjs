/** Procedural presentation motion only. Never infers agent or approval state. */
export const ACTIVITY_PHASES = Object.freeze(['idle', 'thinking', 'working', 'approval', 'error']);

/** @param {string} phase @param {number} elapsed @param {boolean} reducedMotion */
export function sampleMotion(phase, elapsed, reducedMotion = false) {
  if (!ACTIVITY_PHASES.includes(phase)) throw new Error('Unsupported presentation activity.');
  const time = Number.isFinite(elapsed) ? Math.max(0, elapsed) : 0;
  if (reducedMotion) return { bob: 0, headTilt: phase === 'thinking' ? 0.12 : phase === 'approval' ? -0.10 : 0, wave: 0, blink: 0, breathe: 0 };
  const motion = reducedMotion ? 0 : 1;
  return {
    bob: Math.sin(time * 2) * 0.012 * motion,
    headTilt: (phase === 'thinking' ? 0.12 : phase === 'approval' ? -0.10 : 0) + Math.sin(time) * 0.025 * motion,
    wave: phase === 'working' ? Math.sin(time * 4) * 0.12 * motion : 0,
    blink: reducedMotion ? 0 : Math.pow(Math.max(0, Math.cos(time * 1.4)), 32),
    breathe: Math.sin(time * 1.7) * 0.015 * motion
  };
}

/** @param {number} bytes */
export function validateModelSize(bytes) {
  if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes > 32 * 1024 * 1024) {
    throw new Error('Choose a VRM file smaller than 32 MiB.');
  }
}

/** Lifecycle generation fences prevent stale model loads replacing newer models. */
export function createLoadFence() {
  let generation = 0;
  let disposed = false;
  return {
    begin() { if (disposed) throw new Error('Renderer is disposed.'); return ++generation; },
    /** @param {number} token */
    accepts(token) { return !disposed && generation === token; },
    dispose() { disposed = true; ++generation; }
  };
}
