import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as THREE from 'three';
import { loadTs } from './load-ts.mjs';
import { lingers, lingerTime, normalizeMotion, sampleMotionScript, toolMotion, activityMotion, airborne, createFlourishes, ease, mirrorMotion, OWN_MOMENTS, OWN_WORK, AIR_FLOURISHES, STANDING_FLOURISHES, SEATED_FLOURISHES } from '../src/motionScript.mjs';
import { CARRIED, DRIVE_LIBRARY, FLOATING, LINGER, MOTION_LIBRARY, OWN_TIME_LIBRARY, SINKING, TRAVEL_LIBRARY, BUILTIN_MOTION_NAMES } from '../src/motionLibrary.mjs';
import { drifting, follow, followHz, spring } from '../src/motionSprings.mjs';

const { PLACES } = await loadTs('space');
const close = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} ≈ ${b}`);

test('every built-in motion is a valid script, and the desktop lists the same names', () => {
  for (const motion of MOTION_LIBRARY) normalizeMotion(motion);
  const rust = fs.readFileSync(new URL('../../../apps/desktop/src-tauri/src/avatar_motion.rs', import.meta.url), 'utf8');
  const listed = name => [...rust.match(new RegExp(name + ': &\\[&str\\] = &\\[([^\\]]*)\\]'))[1].matchAll(/"([a-z0-9-]+)"/g)].map(m => m[1]);
  assert.deepEqual(listed('BUILTIN_MOTIONS'), BUILTIN_MOTION_NAMES);
  for (const name of listed('PLACES')) assert.ok(PLACES[name] && !BUILTIN_MOTION_NAMES.includes(name), name);
  for (const [name] of [...STANDING_FLOURISHES, ...SEATED_FLOURISHES]) {
    assert.ok(BUILTIN_MOTION_NAMES.includes(name), name);
    assert.ok(!['read', 'write', 'type', 'investigate'].includes(name), `${name} looks like work she is not doing`);
  }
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

test('free time looks different by kind, and the desktop knows the same words and no others', () => {
  const names = new Set([...MOTION_LIBRARY, ...OWN_TIME_LIBRARY].map(motion => motion.name));
  for (const name of [...Object.values(OWN_WORK), ...Object.values(OWN_MOMENTS)]) assert.ok(names.has(name), name);
  const seen = ['choosing', 'searching', 'reading', 'writing', 'tinkering', 'stuck'].map(background => activityMotion({ phase: 'idle', background }));
  assert.equal(new Set(seen).size, seen.length);
  assert.equal(activityMotion({ phase: 'idle', background: 'constructor' }), null);
  assert.equal(activityMotion({ phase: 'thinking', background: 'tinkering' }), 'think', 'the person comes first');
  const rust = fs.readFileSync(new URL('../../../apps/desktop/src-tauri/src/avatar_motion.rs', import.meta.url), 'utf8');
  const listed = [...rust.match(/OWN_TIME: &\[&str\] = &\[([^\]]*)\]/)[1].matchAll(/"([a-z]+)"/g)].map(m => m[1]);
  assert.deepEqual(listed.sort(), [...Object.keys(OWN_WORK), ...Object.keys(OWN_MOMENTS)].filter(word => word !== 'explore' && word !== 'research').sort());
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

test('a quiet character still lies about in the air, and a bored one fidgets', () => {
  let seed = 11;
  const random = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const share = (state, names) => {
    const idle = createFlourishes(random); let all = 0, hits = 0;
    for (let t = 0; t < 40000; t++) { const pick = idle.pick(t, { seated: true, energy: 1, sleepy: false, ...state }); if (pick) { all++; hits += names.includes(pick); } }
    return hits / all;
  };
  assert.ok(share({ floats: true }, ['cloud', 'belly', 'drift']) > .4);
  assert.equal(share({ floats: true }, ['wiggle', 'cheer']), 0);
  assert.equal(share({}, AIR_FLOURISHES), 0);
  assert.ok(share({ boredom: 1 }, ['phone']) > share({}, ['phone']));
});

test('a motion that is kept up rocks through its middle and leaves it where it came in', () => {
  const cloud = normalizeMotion(MOTION_LIBRARY.find(m => m.name === 'cloud')), span = LINGER.cloud;
  const seconds = lingers(cloud, span, 40);
  assert.ok(seconds > 28 && seconds < 52);
  assert.equal(lingers(cloud, span, 5), cloud.duration);
  assert.equal(lingers(cloud, undefined, 40), cloud.duration);
  let last = 0;
  for (let t = 0; t <= seconds; t += 1 / 60) {
    const at = lingerTime(cloud, span, seconds, t);
    assert.ok(Math.abs(at - last) < 1 / 59 && at <= cloud.duration, `${t}: ${last} to ${at}`);
    if (t > 5 && t < seconds - 5) assert.ok(at > span[0] * cloud.duration - .01 && at < span[1] * cloud.duration + .01);
    last = at;
  }
  close(lingerTime(cloud, span, seconds, seconds), cloud.duration, 1e-6);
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
  const sideways = normalizeMotion({ name: 'reach', duration: 1, keys: [{ hands: { left: { at: 'out', direction: [1, 0, 0] } } }] });
  assert.equal(sideways.keys[0].hands.left.palm, 'down');
  for (const [direction, palm] of [[[0, 1, 0], 'down'], [[0, .01, 1], 'front'], [[-1, 0, 0], 'in']]) {
    badKey({ hands: { right: { at: 'cheek', direction, palm } } }, /hands.right.palm.*perpendicular/);
  }
  badKey({ hands: { left: { at: 'chest', direction: [1, 0, 0], palm: 'toString' } } }, /palm/);
  assert.throws(() => normalizeMotion({ ...base, props: [{ kind: 'constructor' }] }), /props\[0\].kind/);
});

test('scripts name whole anime faces, and only one-sided ones go below zero', () => {
  const { keys } = normalizeMotion({ name: 'faces', duration: 1, keys: [{ t: 0, face: { wink: -3, love: -1, star: 2 } }] });
  assert.deepEqual(keys[0].face, { wink: -1, love: 0, star: 1 });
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

/** A small real Three.js arm under a layer, stepped at 60 frames a second. */
async function armRig() {
  const { createMotionLayer } = await loadTs('motionLayer');
  const pivot = new THREE.Group(), scene = new THREE.Scene(), body = new THREE.Group();
  pivot.rotation.order = 'YXZ'; scene.add(pivot); pivot.add(body);
  const upper = new THREE.Bone(), lower = new THREE.Bone(), wrist = new THREE.Bone();
  body.add(upper); upper.add(lower); lower.add(wrist);
  lower.position.x = wrist.position.x = -.15;
  const nodes = { rightUpperArm: upper, rightLowerArm: lower, rightHand: wrist };
  const vrm = { scene: body, meta: { metaVersion: '1' }, humanoid: { getNormalizedBoneNode: name => nodes[name] } };
  const saved = [];
  const layer = createMotionLayer({ vrm, pivot, scene, modelHeight: 1, floorLocal: 0, remember: node => saved.push([node, node.quaternion.clone()]) });
  let now = 0;
  const step = (frames, before = () => {}) => {
    for (let i = 0; i < frames; i++) {
      while (saved.length) { const [node, rest] = saved.pop(); node.quaternion.copy(rest); }
      pivot.rotation.set(0, 0, 0); body.position.set(0, 0, 0); now += 1 / 60; before(now);
      layer.apply(now, 1 / 60); pivot.updateMatrixWorld(true);
    }
  };
  return { layer, pivot, body, wrist, step, now: () => now };
}

test('one motion runs straight into the next, but what it holds is put away first', async () => {
  const { layer, step, wrist, now } = await armRig();
  const reach = normalizeMotion({ name: 'reach', duration: 3, keys: [{ hands: { right: { at: 'shoulder', direction: [0, 1, 0] } } }] });
  layer.play(normalizeMotion({ name: 'idle', duration: 3, keys: [{}] }), 0, 'activity');
  step(20);
  layer.play(reach, now(), 'request', 2);
  assert.equal(layer.name, 'reach', 'no return to rest in between');
  step(100);
  const tip = wrist.getWorldPosition(new THREE.Vector3());
  close(tip.length(), .3 * Math.sin(Math.PI / 12), 2e-3); // a bent elbow, however near the target
  assert.ok([...wrist.quaternion].every(Number.isFinite));
  step(60);
  assert.equal(layer.request, undefined);
  layer.play(normalizeMotion({ name: 'tea', duration: 3, keys: [{}], props: [{ kind: 'mug' }] }), now(), 'activity');
  step(40);
  layer.play(reach, now(), 'request', 1);
  assert.equal(layer.name, null); assert.equal(layer.request, reach);
  step(50);
  assert.equal(layer.name, 'reach');
  layer.dispose();
});

test('nothing starts or stops at once: speed peaks midway, limbs trail the body and settle', () => {
  const move = hz => { const s = spring(), out = []; for (let i = 0; i < 180; i++) { follow(s, ease('settle', Math.min(1, i / 48)), hz, 1 / 60); out.push(s.x); } return out; };
  const spine = move(followHz('spine', .8)), foot = move(followHz('leftFoot', .8));
  const speed = spine.map((x, i) => x - (spine[i - 1] ?? 0)), quickest = speed.indexOf(Math.max(...speed));
  assert.ok(speed[0] < .1 * Math.max(...speed), 'leaves softly');
  assert.ok(quickest > 14 && quickest < 34, `quickest at frame ${quickest}, about the middle of the move`);
  const half = line => line.findIndex(x => x > .5);
  const lag = (half(foot) - half(spine)) / 60;
  assert.ok(lag > .06 && lag < .3, `a foot follows ${lag.toFixed(2)} s behind the spine`);
  const past = Math.max(...foot); assert.ok(past > 1.002 && past < 1.06, `swings just past: ${past}`);
  close(foot.at(-1), 1, 1e-2);
  assert.ok(followHz('rightHand', .12) > 5, 'quick hands keep up'); assert.ok(followHz('pitch', .12) <= 2.6, 'a body is never jerked');
  // One long frame lands where many short ones do.
  const a = spring(), b = spring(); follow(a, 1, 1.5, .5); for (let i = 0; i < 50; i++) follow(b, 1, 1.5, .01); close(a.x, b.x, 1e-9);
});

test('a body in the air is never still, and its legs stream back from where it goes', () => {
  const at = t => drifting(t, [0, 0, 0]).bones.leftLowerLeg[0];
  assert.ok(Array.from({ length: 40 }, (_, i) => Math.abs(at(i / 4 + .25) - at(i / 4))).filter(d => d > .3).length > 30);
  const still = drifting(1, [0, 0, 0]).bones, ahead = drifting(1, [0, 0, 1]).bones, aside = drifting(1, [1, 0, 0]).bones;
  assert.ok(ahead.leftUpperLeg[0] > still.leftUpperLeg[0] + 15, 'behind it when it goes forward');
  assert.ok(aside.leftUpperLeg[2] < still.leftUpperLeg[2] - 10, 'to its right when it goes left');
  const most = drifting(1, [99, -99, 99]).bones; assert.ok(Math.abs(most.leftUpperLeg[0]) < 90);
});

test('she never turns over: moves in the air lean at most to lying down, end where they began, and mirror', () => {
  const all = [...MOTION_LIBRARY, ...OWN_TIME_LIBRARY, ...TRAVEL_LIBRARY, ...DRIVE_LIBRARY, CARRIED, FLOATING, SINKING].map(normalizeMotion);
  for (const motion of all) for (const key of motion.keys) for (const axis of ['pitch', 'roll']) assert.ok(Math.abs(key.root?.[axis] ?? 0) <= 80, `${motion.name} ${axis}`);
  assert.equal(normalizeMotion({ name: 'over', duration: 1, keys: [{ t: 0, root: { pitch: -360 } }] }).keys[0].root.pitch, -180);
  for (const motion of all.filter(m => airborne(m) && !m.loop && !/^(drive|travel-dash)/.test(m.name))) {
    const end = sampleMotionScript(motion, motion.duration).root;
    for (const axis of Object.keys(end)) close(end[axis], 0);
    // Whole-body moves take their time.
    for (const axis of ['z', 'pitch', 'roll', 'yaw']) {
      if (motion.name.startsWith('travel')) continue; // timed by native movement
      const keys = motion.keys.filter(key => key.root?.[axis] !== undefined);
      keys.slice(1).forEach((key, i) => { const change = Math.abs(key.root[axis] - keys[i].root[axis]), seconds = (key.t - keys[i].t) * motion.duration; assert.ok(change < (axis === 'z' ? .3 : 20) || seconds >= .55, `${motion.name} ${axis} in ${seconds.toFixed(2)} s`); });
    }
  }
  const right = normalizeMotion(TRAVEL_LIBRARY[0]), left = mirrorMotion(right);
  const a = sampleMotionScript(right, .4), b = sampleMotionScript(left, .4);
  close(b.root.roll, -a.root.roll); close(b.root.yaw, -a.root.yaw); close(b.root.z, a.root.z);
  assert.deepEqual(b.bones.leftLowerLeg.map(Math.abs), a.bones.rightLowerLeg.map(Math.abs));
  assert.deepEqual(mirrorMotion(left), right);
});

test('offsets keep to screen axes while lying down, a scrubbed motion waits, and stopping lets go gently', async () => {
  const { layer, body, pivot, step, now } = await armRig();
  layer.play(normalizeMotion({ name: 'lie', duration: 4, keys: [{ t: 0, root: { z: 0, pitch: 0 } }, { t: .3, root: { z: .8, pitch: 75 } }, { t: 1, root: { z: .8, pitch: 75 } }] }), 0, 'request');
  step(180);
  assert.ok(Math.abs(body.getWorldPosition(new THREE.Vector3()).z - .8) < .04);
  assert.equal(layer.airborne, true);
  let last = pivot.rotation.x, jump = 0;
  layer.stop();
  for (let i = 0; i < 150; i++) { step(1); jump = Math.max(jump, Math.abs(pivot.rotation.x - last)); last = pivot.rotation.x; }
  assert.ok(jump < .12, `eases upright: ${jump}`);
  assert.equal(layer.airborne, false);
  layer.play(normalizeMotion(TRAVEL_LIBRARY[1]), now(), 'travel');
  step(120, () => layer.scrub(.5));
  const held = pivot.rotation.x; step(60, () => layer.scrub(.5));
  assert.ok(Math.abs(pivot.rotation.x - held) < .12 && Math.abs(held) > .4);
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
  assert.ok(picks.length>40&&picks.length<130,`${picks.length} in seven hours`);
});

test('flight banks with a leading shoulder, a trailing hand and a soft landing in either direction', () => {
  for (const script of TRAVEL_LIBRARY) {
    const right = normalizeMotion(script);
    const left = mirrorMotion(right);
    const sample = (m, t) => sampleMotionScript(m, t * m.duration);
    for (const t of [0, .25, .5, .75, 1]) {
      const a = sample(right, t), b = sample(left, t);
      close(a.bones.chest[1], -b.bones.chest[1]);
      close(a.bones.chest[2], -b.bones.chest[2]);
      assert.ok(Math.abs(a.root.roll) <= 6);
    }
    assert.ok(Math.abs(sample(right, .3).bones.chest[1]) > 1, script.name);
    if (script.name === 'travel-dash') continue; // finishes in a hovering work pose
    const landing = sample(right, .89);
    assert.ok(landing.bones.leftLowerLeg[0] > 15);
    assert.ok(landing.bones.rightLowerLeg[0] > 15);
    const end = sample(right, 1);
    assert.deepEqual(end.bones.chest, [0, 0, 0]);
    close(end.hands.left?.weight ?? 0, 0);
    close(end.hands.right?.weight ?? 0, 0);
  }
  const glide = sampleMotionScript(normalizeMotion(TRAVEL_LIBRARY.find(m => m.name === 'travel-glide')), .4);
  const height = ({ from, to, f }) => from.offset[1] * (1 - f) + to.offset[1] * f;
  assert.ok(height(glide.hands.left) > height(glide.hands.right) + .04);
});
