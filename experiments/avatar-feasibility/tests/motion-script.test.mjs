import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import ts from 'typescript';
import * as THREE from 'three';
import { normalizeMotion, sampleMotionScript, toolMotion, activityMotion, airborne, createFlourishes, ease, mirrorMotion, AIR_FLOURISHES, STANDING_FLOURISHES, SEATED_FLOURISHES } from '../src/motionScript.mjs';
import { MOTION_LIBRARY, TRAVEL_LIBRARY, BUILTIN_MOTION_NAMES } from '../src/motionLibrary.mjs';

const close = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} ≈ ${b}`);

test('every built-in motion is a valid script, and the desktop lists the same names', () => {
  for (const motion of MOTION_LIBRARY) normalizeMotion(motion);
  const rust = fs.readFileSync(new URL('../../../apps/desktop/src-tauri/src/avatar_motion.rs', import.meta.url), 'utf8');
  const listed = [...rust.match(/BUILTIN_MOTIONS: &\[&str\] = &\[([^\]]*)\]/)[1].matchAll(/"([a-z0-9-]+)"/g)].map(m => m[1]);
  assert.deepEqual(listed, BUILTIN_MOTION_NAMES);
  for (const [name] of [...STANDING_FLOURISHES, ...SEATED_FLOURISHES]) assert.ok(BUILTIN_MOTION_NAMES.includes(name), name);
});

test('a script with unusable structure is refused with a reason, and values are clamped', () => {
  const base = { name: 'wave-big', duration: 2, keys: [{ t: 0, bones: { head: [0, 0, 0] } }] };
  assert.throws(() => normalizeMotion({ ...base, name: 'Wave Big' }), /name/);
  assert.throws(() => normalizeMotion({ ...base, keys: [{ t: 0, bones: { tail: [0, 0, 0] } }] }), /tail/);
  assert.throws(() => normalizeMotion({ ...base, keys: [{ t: 0, hands: { left: { at: 'moon' } } }] }), /anchor/);
  assert.throws(() => normalizeMotion({ ...base, keys: [{ t: .5 }, { t: .2 }] }), /order/);
  assert.throws(() => normalizeMotion({ ...base, props: [{ kind: 'sword' }] }), /props/);
  const clamped = normalizeMotion({ ...base, duration: 99, keys: [{ t: 0, bones: { head: [500, 0, 0] }, face: { happy: 3 }, root: { y: 9 } }] });
  assert.equal(clamped.duration, 30);
  assert.equal(clamped.keys[0].bones.head[0], 60);
  assert.equal(clamped.keys[0].face.happy, 1);
  assert.equal(clamped.keys[0].root.y, 1.5);
});

test('sampling blends between keys, loops wrap back to the first key, one-shots finish', () => {
  const loop = normalizeMotion({ name: 'sway', duration: 2, loop: true, keys: [
    { t: 0, ease: 'linear', bones: { spine: [0, 0, 10] } },
    { t: .5, ease: 'linear', bones: { spine: [0, 0, -10] } },
  ] });
  close(sampleMotionScript(loop, .5).bones.spine[2], 0);
  close(sampleMotionScript(loop, 1).bones.spine[2], -10);
  close(sampleMotionScript(loop, 1.5).bones.spine[2], 0);
  close(sampleMotionScript(loop, 2).bones.spine[2], 10);
  assert.equal(sampleMotionScript(loop, 50).done, false);
  const once = normalizeMotion({ ...loop, name: 'sway-once', loop: false });
  assert.equal(sampleMotionScript(once, 1.9).done, false);
  assert.equal(sampleMotionScript(once, 2).done, true);
  close(sampleMotionScript(once, 3).bones.spine[2], -10);
});

test('a hand released with null blends back to the clip, and hand shapes blend', () => {
  const motion = normalizeMotion({ name: 'reach', duration: 1, keys: [
    { t: 0, ease: 'linear', hands: { right: null } },
    { t: 1, ease: 'linear', hands: { right: { at: 'up', shape: 'fist' } } },
  ] });
  const half = sampleMotionScript(motion, .5).hands.right;
  close(half.weight, .5);
  assert.equal(half.to.at, 'up');
  close(half.curls[0], 1);
  const props = normalizeMotion({ name: 'tea', duration: 1, keys: [{ t: 0 }], props: [{ kind: 'mug', from: .2, to: .8 }] });
  assert.equal(sampleMotionScript(props, .1).props[0].scale, 0);
  assert.equal(sampleMotionScript(props, .5).props[0].scale, 1);
  assert.equal(props.props[0].hand, 'right');
});

test('her activity picks a fitting motion: tools by kind, thinking, talking and her own work', () => {
  assert.equal(toolMotion('web_search'), 'investigate');
  assert.equal(toolMotion('web_extract'), 'read');
  assert.equal(toolMotion('write_file'), 'write');
  assert.equal(toolMotion('terminal'), 'type');
  assert.equal(toolMotion('image_generate'), 'write');
  assert.equal(toolMotion(undefined), 'type');
  assert.equal(activityMotion({ phase: 'thinking' }), 'think');
  assert.equal(activityMotion({ phase: 'working', toolId: 'browser_navigate' }), 'read');
  assert.equal(activityMotion({ phase: 'idle', speaking: true }), 'talk');
  assert.equal(activityMotion({ phase: 'idle', background: 'explore' }), 'read');
  assert.equal(activityMotion({ phase: 'idle', background: 'research' }), 'investigate');
  assert.equal(activityMotion({ phase: 'approval' }), null);
  assert.equal(activityMotion({ phase: 'thinking', lying: true }), null);
  assert.equal(activityMotion({ phase: 'idle' }), null);
});

test('idle flourishes come now and then, never without energy, and do not repeat back to back', () => {
  let seed = 7;
  const random = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const flourishes = createFlourishes(random);
  assert.equal(flourishes.pick(0, { seated: false, energy: 0, sleepy: false }), null);
  const picks = [];
  for (let t = 0; t < 3000; t += 1) { const pick = flourishes.pick(t, { seated: false, energy: 1, sleepy: false, expressive: true }); if (pick) picks.push(pick); }
  assert.ok(picks.length > 20 && picks.length < 90, `${picks.length} flourishes in 50 minutes`);
  for (let i = 1; i < picks.length; i++) assert.notEqual(picks[i], picks[i - 1]);
  const seated = createFlourishes(random);
  const seatedPicks = [];
  for (let t = 0; t < 2000; t += 1) { const pick = seated.pick(t, { seated: true, energy: 1, sleepy: false }); if (pick) seatedPicks.push(pick); }
  assert.ok(seatedPicks.every(name => SEATED_FLOURISHES.some(([n]) => n === name)));
});

test('invalid fields identify the broken channel before playback', () => {
  const base = { name: 'check', duration: 1, keys: [{}] };
  const badKey = (key, message) => assert.throws(() => normalizeMotion({ ...base, keys: [{ t: 0 }, { t: .5, ...key }] }), message);
  for (const field of ['hands', 'bones', 'face', 'root']) badKey({ [field]: null }, new RegExp('keys\\[1\\].' + field));
  for (const shape of ['constructor', 'toString', '__proto__', ['grip'], null]) {
    badKey({ hands: { right: { at: 'chin', shape } } }, /keys\[1\]\.hands\.right\.shape/);
  }
  for (const field of ['loop', 'hold']) assert.throws(() => normalizeMotion({ ...base, [field]: 'false' }), /boolean/);
  badKey({ hands: { left: { shape: 'fist' } } }, /hands.left.at/);
  badKey({ hands: { right: { at: 'chinn' } } }, /keys\[1\].hands.right.at: unknown anchor "chinn"/);
  badKey({ hand: {} }, /keys\[1\].hand/);
  badKey({ root: { scale: 1 } }, /root.scale/);
  badKey({ root: { z: 'near' } }, /root.z/);
  badKey({ face: { constructor: 1 } }, /face.constructor/);
  badKey({ hands: { left: { at: 'chest', direction: [0, 0, 0] } } }, /direction/);
  badKey({ hands: { left: { at: 'chest', direction: [1, 0, 0], palm: 'toString' } } }, /palm/);
  assert.throws(() => normalizeMotion({ ...base, props: [{ kind: 'constructor' }] }), /props\[0\].kind/);
});

test('elbow poles blend continuously and yaw takes the short arc', () => {
  const keys = [170, -170].map((yaw, t) => ({
    t, root: { yaw }, bones: { hips: [0, yaw, 0] },
    hands: { right: { at: 'chest', elbow: t ? 'out' : 'down' } },
  }));
  const halfway = sampleMotionScript(normalizeMotion({ name: 'turn', duration: 1, keys }), .5);
  close(halfway.root.yaw, 180);
  close(halfway.bones.hips[1], 180);
  close(halfway.hands.right.elbowOut, .5);
});

test('seated flourishes and gesture contacts stay compatible with the active pose', () => {
  const scripts = new Map(MOTION_LIBRARY.map(script => [script.name, normalizeMotion(script)]));
  for (const [name] of SEATED_FLOURISHES) assert.equal(scripts.get(name).stance, AIR_FLOURISHES.includes(name) ? 'stand' : 'any', name);
  for (const name of ['stretch', 'pushups', 'levitate', 'hum', 'present']) assert.equal(scripts.get(name).stance, 'stand', name);
  const clap = scripts.get('clap');
  const { left, right } = sampleMotionScript(clap, clap.duration * .42).hands;
  assert.deepEqual(left, right);
  assert.equal(left.from.palm, 'in');
  assert.ok(left.from.direction[1] > 0 && left.from.offset[0] < .02);
  for (const key of scripts.get('story').keys) {
    for (const hand of Object.values(key.hands ?? {})) assert.notEqual(hand.at, 'up');
  }
});

// Load the same TypeScript layer used by the renderer, with a small real Three.js arm.
async function loadLayer() {
  const emitted = ['motionProps', 'motionLayer'].map(name => new URL(`./.${name}-${process.pid}.mjs`, import.meta.url));
  try {
    for (const [i, name] of ['motionProps', 'motionLayer'].entries()) {
      const source = fs.readFileSync(new URL(`../src/${name}.ts`, import.meta.url), 'utf8');
      const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } });
      fs.writeFileSync(emitted[i], outputText.replaceAll("'./motion", "'../src/motion").replace('../src/motionProps.js', emitted[0].href));
    }
    return await import(emitted[1].href);
  } finally {
    for (const file of emitted) fs.rmSync(file, { force: true });
  }
}

test('queued one-shots keep their duration, and shoulder targets leave a finite, bent arm', async () => {
  const { createMotionLayer } = await loadLayer();
  const pivot = new THREE.Group(), scene = new THREE.Scene();
  const upper = new THREE.Bone(), lower = new THREE.Bone(), wrist = new THREE.Bone();
  scene.add(pivot); pivot.add(upper); upper.add(lower); lower.add(wrist);
  lower.position.x = wrist.position.x = -.15;
  const nodes = { rightUpperArm: upper, rightLowerArm: lower, rightHand: wrist };
  const vrm = { scene: pivot, meta: { metaVersion: '1' }, humanoid: { getNormalizedBoneNode: name => nodes[name] } };
  const layer = createMotionLayer({ vrm, pivot, scene, modelHeight: 1, floorLocal: 0, remember() {} });
  const reach = normalizeMotion({ name: 'reach', duration: 1, keys: [{ hands: { right: { at: 'shoulder', direction: [0, 1, 0] } } }] });
  layer.play(normalizeMotion({ name: 'idle', duration: 3, keys: [{}] }), 0, 'activity');
  layer.apply(.4, .4);
  layer.play(reach, .4, 'request', 1);
  assert.equal(layer.request, reach);
  layer.apply(1, .6);
  layer.apply(1.8, .8);
  assert.equal(layer.name, 'reach');
  const tip = wrist.getWorldPosition(new THREE.Vector3());
  close(tip.length(), .3 * Math.sin(Math.PI / 12), 1e-4);
  assert.ok(new THREE.Vector3(-1, 0, 0).applyQuaternion(wrist.getWorldQuaternion(new THREE.Quaternion())).y > .99);
  layer.apply(2.1, .3);
  assert.equal(layer.request, undefined);
  layer.play(reach, 3, 'request', 10);
  layer.apply(3.65, .65);
  layer.apply(4.7, 1.05);
  assert.equal(layer.request, undefined);
  layer.dispose();
});

test('a burst arrives early and overshoots, and a somersault does not take the short way round', () => {
  for (const kind of ['snap', 'whip']) { close(ease(kind, 0), 0); close(ease(kind, 1), 1, 1e-3); }
  const peak = Math.max(...Array.from({ length: 101 }, (_, i) => ease('snap', i / 100)));
  assert.ok(ease('snap', .3) > .9 && peak > 1.03 && peak < 1.1, `${peak}`);
  assert.ok(ease('whip', .25) < -.08, 'draws back first');
  const flip = normalizeMotion({ name: 'over', duration: 1, keys: [{ t: 0, root: { pitch: 0 } }, { t: 1, ease: 'linear', root: { pitch: -360 } }] });
  close(sampleMotionScript(flip, .5).root.pitch, -180);
  assert.equal(airborne(flip), true);
  assert.equal(airborne(normalizeMotion({ name: 'turn', duration: 1, keys: [{ t: 0, root: { y: .1, yaw: 20 } }] })), false);
});

test('air moves hold still between bursts, end upright where they began, and mirror for the other way', () => {
  for (const script of [...MOTION_LIBRARY.filter(m => airborne(normalizeMotion(m))), ...TRAVEL_LIBRARY.filter(m => m.name !== 'travel-dash')]) { // a dash ends hovering at the work
    const motion = normalizeMotion(script), end = sampleMotionScript(motion, motion.duration).root;
    for (const axis of ['x', 'y', 'z', 'yaw']) close(end[axis] ?? 0, 0);
    for (const axis of ['pitch', 'roll']) close((end[axis] ?? 0) % 360, 0);
    const near = Array.from({ length: 101 }, (_, i) => sampleMotionScript(motion, motion.duration * i / 100).root.z);
    assert.ok(Math.max(...near) >= .4, `${script.name} comes towards the viewer`);
    if (script.name === 'travel-hop') continue;
    const still = near.filter((z, i) => i && Math.abs(z - near[i - 1]) < .012).length;
    assert.ok(still >= 40, `${script.name} holds for ${still}% of its time`);
  }
  const right = normalizeMotion(TRAVEL_LIBRARY[0]), left = mirrorMotion(right);
  const a = sampleMotionScript(right, .3), b = sampleMotionScript(left, .3);
  close(b.root.roll, -a.root.roll); close(b.root.yaw, -a.root.yaw); close(b.root.z, a.root.z);
  assert.deepEqual(b.bones.leftLowerLeg.map(Math.abs), a.bones.rightLowerLeg.map(Math.abs));
  assert.deepEqual(mirrorMotion(left), right);
});

test('a finished somersault fades out upright, and offsets keep to screen axes while turned over', async () => {
  const { createMotionLayer } = await loadLayer();
  const pivot = new THREE.Group(), scene = new THREE.Scene(), body = new THREE.Group();
  pivot.rotation.order = 'YXZ'; scene.add(pivot); pivot.add(body);
  const vrm = { scene: body, meta: { metaVersion: '1' }, humanoid: { getNormalizedBoneNode: () => undefined } };
  const layer = createMotionLayer({ vrm, pivot, scene, modelHeight: 1, floorLocal: 0, remember() {} });
  const step = now => { pivot.rotation.set(0, 0, 0); body.position.set(0, 0, 0); const r = layer.apply(now, 1 / 60); pivot.updateMatrixWorld(true); return r; };
  layer.play(normalizeMotion({ name: 'over', duration: 1, keys: [{ t: 0, root: { z: 0, roll: 0 } }, { t: .5, root: { z: .8, roll: 180 } }, { t: 1, root: { z: .8, roll: 360 } }] }), 0, 'request');
  let turned = 0;
  for (let f = 0; f <= 60; f++) step(f / 60), turned = Math.max(turned, Math.abs(pivot.rotation.z));
  assert.ok(turned > Math.PI);
  assert.ok(Math.abs(body.getWorldPosition(new THREE.Vector3()).z - .8) < .02);
  for (let f = 61; f < 100; f++) { step(f / 60); assert.ok(Math.abs(Math.sin(pivot.rotation.z / 2)) < .05, `unwound to ${pivot.rotation.z}`); }
  assert.equal(layer.airborne, false);
  const flight = normalizeMotion(TRAVEL_LIBRARY[1]);
  layer.play(flight, 3, 'travel');
  for (let f = 0; f < 60; f++) { layer.scrub(.5); step(3 + f / 60); }
  const held = pivot.rotation.x; layer.scrub(.5); step(9);
  close(pivot.rotation.x, held, 1e-3);
  layer.dispose();
});

test('quiet idle play backs off over a workday and yields to Stop', () => {
  const idle=createFlourishes(()=>.5);
  const picks=[];
  for(let t=0;t<8*3600;t++){
    if(t===400)idle.dismiss(t);
    const next=idle.pick(t,{seated:false,energy:t>=3600&&t<7200?0:.5,sleepy:false});
    if(!next)continue;
    assert.ok(!['levitate','pushups','clap','hum',...AIR_FLOURISHES].includes(next));
    assert.ok(t<400||t>=1000);
    assert.ok(t<3600||t>=7200);
    assert.notEqual(next,picks.at(-1));
    picks.push(next);
  }
  assert.ok(picks.length>10&&picks.length<50);
});
