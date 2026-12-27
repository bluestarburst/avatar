import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { loadTs } from './load-ts.mjs';
import { normalizeMotion } from '../src/motionScript.mjs';
import { CARRIED, DRIVE_LIBRARY, FLOATING, MOTION_LIBRARY, OWN_TIME_LIBRARY, SINKING, TRAVEL_LIBRARY, ACT_LIBRARY } from '../src/motionLibrary.mjs';

const { bodyVolumes, intrusion } = await loadTs('armSpace');
const { builtinMotion, createMotionLayer, lasting } = await loadTs('motionLayer');
const { createWristGuard } = await loadTs('wristGuard');
const { createPointingRig } = await loadTs('pointingPose');

/** A whole body one unit tall with its arms hanging, stepped at 60 frames a second. */
function person() {
  const scene = new THREE.Scene(), pivot = new THREE.Group(), body = new THREE.Group(), nodes = {}, base = new Map(), saved = [];
  pivot.rotation.order = 'YXZ'; scene.add(pivot); pivot.add(body);
  const bone = (name, parent, ...at) => { const node = new THREE.Bone(); node.position.set(...at); (nodes[parent] ?? body).add(node); nodes[name] = node; };
  bone('hips', '', 0, .53, 0); bone('spine', 'hips', 0, .05, 0); bone('chest', 'spine', 0, .08, 0); bone('upperChest', 'chest', 0, .08, 0); bone('neck', 'upperChest', 0, .1, 0); bone('head', 'neck', 0, .06, 0);
  for (const [side, x] of [['left', 1], ['right', -1]]) {
    bone(side + 'UpperArm', 'upperChest', x * .1, .07, 0); bone(side + 'LowerArm', side + 'UpperArm', x * .16, 0, 0); bone(side + 'Hand', side + 'LowerArm', x * .15, 0, 0); bone(side + 'MiddleProximal', side + 'Hand', x * .05, 0, 0);
    bone(side + 'UpperLeg', 'hips', x * .05, -.03, 0); bone(side + 'LowerLeg', side + 'UpperLeg', 0, -.23, 0); bone(side + 'Foot', side + 'LowerLeg', 0, -.23, 0);
    nodes[side + 'UpperArm'].rotation.z = -x * 1.35; nodes[side + 'LowerArm'].rotation.y = -x * .25;
  }
  for (const node of Object.values(nodes)) base.set(node, node.quaternion.clone());
  const reset = () => { for (const [node, q] of base) node.quaternion.copy(q); pivot.rotation.set(0, 0, 0); body.position.set(0, 0, 0); };
  const at = name => nodes[name].getWorldPosition(new THREE.Vector3());
  const JOINTS = Object.keys(nodes).filter(name => !name.endsWith('Proximal'));
  let trail = [];
  /** The sharpest change of speed of any joint, and how deep a forearm went into the head or trunk. */
  const worst = { jerk: 0, joint: '', deep: 0, frame: 0 };
  const look = frame => {
    scene.updateMatrixWorld(true);
    trail.push(Object.fromEntries(JOINTS.map(name => [name, at(name)]))); if (trail.length > 3) trail.shift();
    if (trail.length === 3) for (const name of JOINTS) {
      const [a, b, c] = trail.map(t => t[name]), jerk = a.clone().add(c).addScaledVector(b, -2).length() * 3600;
      if (jerk > worst.jerk) Object.assign(worst, { jerk, joint: name, frame });
    }
    const { volumes } = bodyVolumes(name => nodes[name]);
    for (const side of ['left', 'right']) worst.deep = Math.max(worst.deep, intrusion(at(side + 'LowerArm'), at(side + 'Hand'), volumes, 0));
  };
  return { scene, pivot, body, nodes, reset, look, worst, at };
}

test('no motion jerks a joint or puts an arm through the body, from the first frame to the last', () => {
  // An unfamiliar director script can mix a bone-only turn with one IK hand.
  const partial = { name: 'quick-look', duration: 2, keys: [
    { t: 0, hands: { left: null }, bones: { rightHand: [0, 0, 0] } },
    { t: .4, hands: { left: { at: 'cheek', direction: [.3, 1, 0], palm: 'in' } }, bones: { rightHand: [170, 95, 0] } },
    { t: .55, bones: { rightHand: [-170, -95, 0] } },
    { t: 1, hands: { left: null }, bones: { rightHand: [0, 0, 0] } },
  ] };
  for (const spec of [...MOTION_LIBRARY, ...OWN_TIME_LIBRARY, ...TRAVEL_LIBRARY, ...DRIVE_LIBRARY, ...ACT_LIBRARY, CARRIED, FLOATING, SINKING, partial]) {
    // What it holds needs a browser to draw; the movement is the same without.
    const motion = normalizeMotion({ ...spec, props: undefined }), p = person();
    const vrm = { scene: p.body, meta: { metaVersion: '1' }, humanoid: { getNormalizedBoneNode: name => p.nodes[name] } };
    const layer = createMotionLayer({ vrm, pivot: p.pivot, scene: p.scene, modelHeight: 1, floorLocal: 0, remember() {}, viewer: () => new THREE.Vector3(0, .8, 6), surface: (_, near) => new THREE.Vector3(.45, .7, near.z) });
    const frames = Math.round(Math.min(motion.duration, 10) * 60);
    const hands = ['left', 'right'].map(side => ({ side, guard: createWristGuard(), last: new THREE.Quaternion() }));
    for (let i = 0; i < frames + 90; i++) {
      p.reset();
      if (i === 10) layer.play(motion, i / 60, 'request', frames / 60);
      layer.apply(i / 60, 1 / 60);
      for (const { side, guard, last } of hands) {
        const wrist = p.nodes[side + 'Hand'], label = motion.name + ' ' + side + ' frame ' + i;
        guard(wrist, 1 / 60, () => {});
        const q = wrist.getWorldQuaternion(new THREE.Quaternion());
        // Fast elbow motion can consume the extra six degrees to preserve the bend limit.
        if (i) assert.ok(last.angleTo(q) < THREE.MathUtils.degToRad(16), label + ' hand flips');
        last.copy(q);
        const forearm = p.at(side + 'Hand').sub(p.at(side + 'LowerArm'));
        const fingers = p.at(side + 'MiddleProximal').sub(p.at(side + 'Hand'));
        assert.ok(forearm.angleTo(fingers) <= THREE.MathUtils.degToRad(55.01), label + ' wrist folds');
        assert.ok(Math.abs(wrist.quaternion.x) < .001, label + ' twisted wrist');
        if (motion.name === 'belly' && i >= 200 && i <= 450) {
          const head = p.nodes.head, sign = side === 'left' ? 1 : -1;
          const palm = new THREE.Vector3(0, -1, 0).applyQuaternion(q).applyQuaternion(head.getWorldQuaternion(new THREE.Quaternion()).invert());
          const cheek = head.worldToLocal(p.at(side + 'MiddleProximal'));
          assert.ok(palm.x * sign < -.65, label + ' palm faces away from cheek');
          assert.ok(cheek.x * sign > .02 && cheek.x * sign < .09 && cheek.y < .015 && cheek.y > -.06 && cheek.z > .03 && cheek.z < .1, label + ' missed jaw ' + cheek.toArray());
          assert.ok(head.worldToLocal(p.at(side + 'LowerArm')).y < -.09, label + ' raised elbow');
        }
      }
      p.look(i);
    }
    layer.dispose();
    const { jerk, joint, deep, frame } = p.worst;
    // Clicking and dragging are quick; everything else takes its time.
    assert.ok(jerk < (motion.name.startsWith('drive') ? 200 : 125), `${motion.name}: ${joint} jumps at ${(frame / 60).toFixed(2)} s (${jerk.toFixed(0)})`);
    assert.ok(deep < .04, `${motion.name}: an arm goes ${(deep * 100).toFixed(1)}% of its height into the body`);
  }
});

test('partial hand turns preserve contact, survive a reversal and restore the underlying clip', () => {
  for (const sign of [-1, 1]) for (const hz of [24, 60, 120]) {
    const arm = new THREE.Bone(), hand = new THREE.Bone(), guard = createWristGuard();
    arm.add(hand);
    hand.position.set(sign * .15, .008, .002);
    const last = new THREE.Quaternion(), actual = new THREE.Quaternion();
    for (let i = 0; i < hz; i++) {
      arm.rotation.set(0, sign * .3, -.4);
      hand.rotation.set(sign * (i < hz / 2 ? 1.1 : -1.1), .2, .1);
      const anchor = hand.getWorldPosition(new THREE.Vector3());
      const requested = hand.getWorldQuaternion(new THREE.Quaternion());
      const saved = [];
      guard(hand, 1 / hz, node => saved.push([node, node.quaternion.clone()]));
      hand.getWorldQuaternion(actual);
      assert.ok(hand.getWorldPosition(new THREE.Vector3()).distanceTo(anchor) < 1e-7);
      if (i) assert.ok(last.angleTo(actual) <= THREE.MathUtils.degToRad(600 / hz) + 1e-6);
      if (!i || i === hz - 1) assert.ok(actual.angleTo(requested) < 1e-6);
      last.copy(actual);
      for (const [node, rotation] of saved.reverse()) node.quaternion.copy(rotation);
      assert.ok(hand.getWorldQuaternion(actual).angleTo(requested) < 1e-6);
    }
  }
});

test('kept up for half a minute, lying in the air never shows where it goes round', () => {
  for (const name of ['cloud', 'belly', 'drift']) {
    const p = person(), motion = builtinMotion(name), seconds = lasting(motion, 26);
    assert.ok(seconds > motion.duration + 5);
    const vrm = { scene: p.body, meta: { metaVersion: '1' }, humanoid: { getNormalizedBoneNode: name => p.nodes[name] } };
    const layer = createMotionLayer({ vrm, pivot: p.pivot, scene: p.scene, modelHeight: 1, floorLocal: 0, remember() {} });
    for (let i = 0; i < seconds * 60 + 90; i++) {
      p.reset();
      if (i === 10) layer.play(motion, i / 60, 'request', seconds);
      layer.apply(i / 60, 1 / 60); p.look(i);
      if (i === Math.round(seconds * 60) - 60) assert.equal(layer.name, name, 'still at it a second before the end');
    }
    assert.equal(layer.name, null);
    assert.ok(p.worst.jerk < 125, `${name}: ${p.worst.joint} jumps at ${(p.worst.frame / 60).toFixed(2)} s`);
    layer.dispose();
  }
});

test('her feet take hold of the ground gradually after a move, so her head never snaps', () => {
  const p = person(), held = [];
  const vrm = { scene: p.body, meta: { metaVersion: '1' }, humanoid: { getNormalizedBoneNode: name => p.nodes[name] } };
  const layer = createMotionLayer({ vrm, pivot: p.pivot, scene: p.scene, modelHeight: 1, floorLocal: 0, remember() {} });
  const motion = builtinMotion('cheer');
  for (let i = 0; i < 600; i++) {
    p.reset(); let amount = 0;
    if (i === 90) layer.play(motion, i / 60, 'request', motion.duration);
    layer.apply(i / 60, 1 / 60, value => { amount = value; }); held.push(amount);
  }
  assert.ok(held[80] > .9 && Math.min(...held.slice(150, 300)) < .01 && held.at(-1) > .9);
  for (let i = 2; i < held.length; i++) assert.ok(Math.abs(held[i] - 2 * held[i - 1] + held[i - 2]) < .02, `at frame ${i}: ${held.slice(i - 2, i + 1)}`);
  layer.dispose();
});

test('a script reaching for the pointer uses the hand on that side, without a jump when it changes', () => {
  const p = person(), vrm = { scene: p.body, meta: { metaVersion: '1' }, humanoid: { getNormalizedBoneNode: name => p.nodes[name] } };
  const target = new THREE.Vector3(), hand = { right: { at: 'cursor', shape: 'point', direction: [.5, .3, .8], palm: 'down' } };
  const motion = normalizeMotion({ name: 'follow', duration: 12, stance: 'any', keys: [{ t: 0, hands: { right: null } }, { t: .05, hands: hand }, { t: .95, hands: hand }, { t: 1, hands: { right: null } }] });
  const layer = createMotionLayer({ vrm, pivot: p.pivot, scene: p.scene, modelHeight: 1, floorLocal: 0, remember() {}, viewer: () => new THREE.Vector3(0, .8, 6), surface: () => target });
  let across = 0;
  // Model left is +x.
  [[.7, .7], [.6, 1.3], [-.6, 1.3], [-.7, .7], [.7, 1]].forEach(([x, y], leg) => {
    const start = target.clone(), end = new THREE.Vector3(x, y, .3);
    // A quick flick of the mouse: a quarter of a second.
    for (let i = 0; i < 120; i++) { target.lerpVectors(start, end, leg ? THREE.MathUtils.smoothstep(i, 0, 15) : 1); const t = leg * 2 + i / 60; p.reset(); if (!leg && !i) layer.play(motion, t, 'request', 12); layer.apply(t, 1 / 60); p.look(leg * 120 + i);
      if (i > 5) for (const [side, sign] of [['left', 1], ['right', -1]]) across = Math.max(across, -sign * p.at(side + 'Hand').x); }
    const near = side => p.at(side + 'Hand').distanceTo(target), used = near('left') < near('right') ? 'left' : 'right';
    assert.equal(used, x > 0 ? 'left' : 'right', `target at ${x}`);
  });
  layer.dispose();
  assert.ok(across < .1, `a hand reaches ${across.toFixed(2)} heights across the body`);
  assert.ok(p.worst.jerk < 130, `${p.worst.joint} jumps at frame ${p.worst.frame} (${p.worst.jerk.toFixed(0)})`);
  assert.ok(p.worst.deep < .03, `${(p.worst.deep * 100).toFixed(1)}% into the body`);
});

test('pointing anywhere, and from anywhere to anywhere else, goes round the head and body', () => {
  const p = person(), rig = createPointingRig(name => p.nodes[name] ?? null);
  const around = turn => new THREE.Vector3(1.1 * Math.cos(turn * Math.PI / 4), .68 + 1.1 * Math.sin(turn * Math.PI / 4), .1);
  let frame = 0;
  for (const turn of [0, 1, 2, 3, 4, 5, 6, 7, null, 6, 2, 7, 3, 0, 4, null, 2, null]) {
    for (let i = 0; i < 60; i++, frame++) { p.reset(); p.scene.updateMatrixWorld(true); rig.update(turn === null ? null : around(turn), 1 / 60); p.look(frame); }
    if (turn === null) continue;
    const side = rig.update(around(turn), 0).side, [s, e, w] = ['UpperArm', 'LowerArm', 'Hand'].map(part => p.at(side + part));
    const bend = THREE.MathUtils.radToDeg(e.clone().sub(s).angleTo(w.clone().sub(e)));
    assert.ok(bend > 15 && bend < 126, `direction ${turn}: elbow bent ${bend.toFixed(0)} degrees`);
  }
  assert.ok(p.worst.jerk < 130, `${p.worst.joint} jumps at frame ${p.worst.frame} (${p.worst.jerk.toFixed(0)})`);
  assert.ok(p.worst.deep < .02, `${(p.worst.deep * 100).toFixed(1)}% into the body`);
});

test('nothing in the library flies her in or out: how near she is belongs to where she is', () => {
  for (const spec of [...MOTION_LIBRARY, ...TRAVEL_LIBRARY, ...ACT_LIBRARY, CARRIED, FLOATING, SINKING])
    for (const key of spec.keys) assert.ok(Math.abs(key.root?.z ?? 0) <= .3, `${spec.name} moves ${key.root?.z} body heights`);
});
