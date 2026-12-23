import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { FACES } from '../src/motionScript.mjs';
import { loadTs } from './load-ts.mjs';

const { createFaceRig } = await loadTs('faceRig');
const { lookPart } = await loadTs('animeLook');
const rest = { phase: 'idle', sleeping: false, dragging: false, speaking: false, scene: null, yaw: 0, pitch: 0 };
const ALL = ['happy', 'angry', 'sad', 'relaxed', 'surprised', 'blink', 'blinkLeft', 'blinkRight', 'aa', 'ih', 'ou', 'ee', 'oh'];

/** A head with separate eyes, brows and mouth, each with every VRoid shape it needs. */
function head() {
  const scene = new THREE.Group(), names = ['BRW_Joy', 'EYE_Joy', 'EYE_Joy_L', 'EYE_Joy_R', 'EYE_Close', 'MTH_Joy', 'MTH_A', 'MTH_I', 'MTH_O', 'MTH_Fun', 'MTH_Surprised'];
  const part = (name, points) => {
    const geometry = new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute(points.flat(), 3));
    geometry.morphAttributes.position = names.map(() => new THREE.Float32BufferAttribute(points.flatMap(() => [0, -.01, 0]), 3));
    const mesh = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({ name }));
    mesh.morphTargetDictionary = Object.fromEntries(names.map((shape, i) => [`Face.M_F00_000_00_Fcl_${shape}`, i]));
    mesh.morphTargetInfluences = names.map(() => 0);
    scene.add(mesh);
    return mesh;
  };
  const square = (x, y, z, w) => [[x - w, y - w, z], [x + w, y - w, z], [x + w, y + w, z]];
  part('EyeIris', [...square(.03, 1.4, .05, .01), ...square(-.03, 1.4, .05, .01)]);
  part('FaceBrow', [...square(.03, 1.43, .05, .012), ...square(-.03, 1.43, .05, .012)]);
  part('FaceMouth', square(0, 1.35, .06, .012));
  return { scene, skin: part('Face_SKIN', [...square(0, 1.35, .06, .02), ...square(0, 1.31, .05, .004)]) };
}
function model(scene, shapes = {}) {
  const values = Object.fromEntries(ALL.map(name => [name, 0]));
  return { values, vrm: { scene, meta: { metaVersion: '1' }, expressionManager: {
    getValue: name => values[name] ?? null, setValue(name, value) { if (name in values) values[name] = value; }, getExpression: name => shapes[name] ?? null,
  } } };
}
/** Runs as the renderer does: the mixer writes the standard expressions, then the rig takes over. */
function run(rig, values, from, seconds, state = {}, base = {}) {
  let face;
  for (let t = from; t < from + seconds; t += 1 / 60) {
    for (const name of ALL) if (!/blink(Left|Right)/.test(name)) values[name] = base[name] ?? 0;
    face = rig.update(t, 1 / 60, { ...rest, ...state }); rig.settle();
  }
  return face;
}

test('material names from different makers sort into the same parts', () => {
  const cases = { 'N00_000_00_EyeIris_00_EYE (Instance)': 'eye', N00_000_00_FaceEyelash_00_FACE: 'line', N00_000_00_FaceMouth_00_FACE: 'mouth', N00_000_00_Face_00_SKIN: 'face', まゆ毛: 'line', 髪: 'hair' };
  for (const [name, part] of Object.entries(cases)) assert.equal(lookPart(name, true), part, name);
  assert.equal(lookPart('N00_000_00_Body_00_SKIN', false), 'skin');
  assert.equal(lookPart('Tops_01_CLOTH', false), 'cloth');
});

test('a face with separate shapes shows every named face, one-sided ones on either side', () => {
  const { scene, skin } = head(), { values, vrm } = model(scene), rig = createFaceRig(vrm);
  assert.equal(rig.kind, 'shapes');
  const weight = name => skin.morphTargetInfluences[skin.morphTargetDictionary[name] ?? skin.morphTargetDictionary[`Face.M_F00_000_00_Fcl_${name}`]];
  FACES.forEach((name, i) => assert.equal(run(rig, values, i * 2, 1, { asked: { [name]: 1 } }), name));
  run(rig, values, 40, 1.5, { asked: { wink: 1 } });
  assert.ok(weight('EYE_Joy_L') > .95 && Math.abs(weight('EYE_Joy_R')) < .01);
  run(rig, values, 42, 1.5, { asked: { wink: -1 } });
  assert.ok(weight('EYE_Joy_R') > .95 && Math.abs(weight('EYE_Joy_L')) < .01);
  assert.ok(weight('Avatar_SmirkR') > .3);
  run(rig, values, 44, 2);
  assert.ok(skin.morphTargetInfluences.every(value => Math.abs(value) < .01), 'rest puts every shape back');
});

test('speech keeps the mouth and shut eyes do not blink', () => {
  const { scene, skin } = head(), { values, vrm } = model(scene), rig = createFaceRig(vrm);
  const joy = () => skin.morphTargetInfluences[skin.morphTargetDictionary.Face_MTH_Joy ?? skin.morphTargetDictionary['Face.M_F00_000_00_Fcl_MTH_Joy']];
  run(rig, values, 0, 1, { asked: { laugh: 1 } }, { happy: .8, blink: 1 });
  const silent = joy();
  assert.ok(silent > .9 && values.blink < .05 && values.happy < .05);
  run(rig, values, 1, 1, { asked: { laugh: 1 } }, { aa: .8 });
  assert.ok(joy() < silent * .4);
  assert.equal(values.aa, .8);
  run(rig, values, 2, 1.5, {}, { blink: 1, happy: .4 });
  assert.ok(values.blink > .95 && values.happy > .38, 'the standard expressions come back');
});

test('any other face mixes the standard expressions, opens a shut laugh, and lets a wink go', () => {
  const scene = new THREE.Group(), geometry = new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0], 3));
  geometry.morphAttributes.position = [new THREE.Float32BufferAttribute([0, -.02, 0], 3)];
  const open = { binds: [{ primitives: [{ geometry }], index: 0, weight: 1 }] };
  const shut = model(scene, { aa: open }), opens = model(scene, { aa: open, happy: open });
  const rig = createFaceRig(shut.vrm), other = createFaceRig(opens.vrm);
  assert.equal(rig.kind, 'presets');
  run(rig, shut.values, 0, 1, { asked: { laugh: 1 } }); run(other, opens.values, 0, 1, { asked: { laugh: 1 } });
  assert.ok(shut.values.happy > .95 && shut.values.aa > .6);
  assert.ok(opens.values.happy > .95 && opens.values.aa < .01, 'a laugh that is already open is left alone');
  run(rig, shut.values, 1, 1, { asked: { wink: 1 } });
  assert.ok(shut.values.blinkLeft > .95);
  run(rig, shut.values, 2, 1.5);
  assert.ok(shut.values.blinkLeft < .01);
});

test('a model without expressions gets no face rig', () => assert.equal(createFaceRig({ scene: new THREE.Group(), meta: {} }), undefined));
