import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ACTIVITY_PHASES, sampleMotion, validateModelSize, createLoadFence } from '../src/motion.mjs';

test('reduced motion suppresses autonomous movement for every canonical phase', () => {
  for (const phase of ACTIVITY_PHASES) {
    const pose = sampleMotion(phase, 13.1, true);
    assert.equal(pose.bob, 0);
    assert.equal(pose.wave, 0);
    assert.equal(pose.blink, 0);
    assert.equal(pose.breathe, 0);
  }
});
test('unknown status cannot invent completion or voice motion', () => {
  assert.throws(() => sampleMotion('success', 2), /Unsupported/);
  assert.throws(() => sampleMotion('speaking', 2), /Unsupported/);
});
test('newer local model selection and disposal fence stale async completion', () => {
  const fence = createLoadFence();
  const old = fence.begin();
  const latest = fence.begin();
  assert.equal(fence.accepts(old), false);
  assert.equal(fence.accepts(latest), true);
  fence.dispose();
  assert.equal(fence.accepts(latest), false);
  assert.throws(() => fence.begin(), /disposed/);
});
test('model validation bounds allocations and rejects empty/invalid sizes', () => {
  for (const invalid of [0, -1, NaN, Infinity, 32 * 1024 * 1024 + 1]) assert.throws(() => validateModelSize(invalid));
  assert.doesNotThrow(() => validateModelSize(32 * 1024 * 1024));
});
