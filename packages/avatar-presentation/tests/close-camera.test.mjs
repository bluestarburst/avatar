import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { loadTs } from './load-ts.mjs';

const { createCloseCamera } = await loadTs('closeCamera');
const made = () => {
  const camera = new THREE.PerspectiveCamera(30, 1, .01, 100), size = { centre: .2, rest: 12, closest: 1.6, reach: 3 };
  return { camera, size, close: createCloseCamera(camera, () => size) };
};
/** How tall something one unit high at her own distance is in the picture. */
const drawn = (camera, centre) => 1 / ((camera.position.z - centre) * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)));

test('a placement answer in the middle of a motion leaves a close camera where it is', () => {
  const { camera, close } = made();
  close.settle();
  assert.ok(Math.abs(camera.position.z - 12.2) < 1e-9);
  close.lean(.9);
  const z = camera.position.z, fov = camera.fov;
  assert.ok(z < 3);
  close.settle();
  assert.equal(camera.position.z, z);
  assert.equal(camera.fov, fov);
});

test('coming close keeps her size, also when that changes on the way, and going back is exact', () => {
  const { camera, size, close } = made();
  close.settle();
  const before = drawn(camera, size.centre);
  for (const weight of [.2, .6, 1]) { close.lean(weight); assert.ok(Math.abs(drawn(camera, size.centre) - before) < 1e-9); }
  size.closest = 3; close.settle();
  assert.ok(Math.abs(drawn(camera, size.centre) - before) < 1e-9);
  close.lean(0);
  assert.ok(Math.abs(camera.position.z - 12.2) < 1e-9 && Math.abs(camera.fov - 30) < 1e-9);
});
test('far off, near and far planes stay close around her', () => {
  const { camera, size, close } = made();
  for (const rest of [1.7, 12, 120]) {
    size.rest = rest; close.settle();
    const at = camera.position.z - size.centre;
    assert.ok(camera.near > 0 && camera.near <= Math.max(.01, at - size.reach) && camera.far >= at + size.reach);
  }
  assert.ok(camera.near > 100, 'or two layers of cloth share one depth');
});
