import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { loadTs } from './load-ts.mjs';

const { bodyVolumes, intrusion } = await loadTs('armSpace');
const { createPointingRig } = await loadTs('pointingPose');

function skeleton(scale = 1, recline = 0, missing = []) {
  const root = new THREE.Group(); root.scale.setScalar(scale); root.rotation.z = recline;
  const nodes = new Map();
  const bone = (name, parent, position) => {
    if (missing.includes(name)) return null;
    const node = new THREE.Bone(); node.name = name; node.position.set(...position);
    parent.add(node); nodes.set(name, node); return node;
  };
  const hips = bone('hips', root, [0, 1, 0]), chest = bone('chest', hips, [0, .4, 0]);
  bone('head', chest, [0, .3, 0]); bone('leftFoot', hips, [.1, -1, 0]); bone('rightFoot', hips, [-.1, -1, 0]);
  for (const [side, sign] of [['left', 1], ['right', -1]]) {
    const upper = bone(side + 'UpperArm', chest, [sign * .2, .05, 0]);
    const lower = upper && bone(side + 'LowerArm', upper, [sign * .3, 0, 0]);
    const hand = lower && bone(side + 'Hand', lower, [sign * .27, 0, 0]);
    if (hand) for (const finger of ['Index', 'Middle', 'Ring', 'Little']) {
      const proximal = bone(side + finger + 'Proximal', hand, [sign * .06, 0, finger === 'Index' ? .025 : 0]);
      const intermediate = proximal && bone(side + finger + 'Intermediate', proximal, [sign * .025, 0, 0]);
      if (intermediate) bone(side + finger + 'Distal', intermediate, [sign * .02, 0, 0]);
    }
  }
  root.updateMatrixWorld(true);
  return { root, nodes, rig: createPointingRig(name => nodes.get(name) ?? null) };
}
const position = node => node.getWorldPosition(new THREE.Vector3());
const settled = (rig, target, pose) => {
  let result;
  for (let i = 0; i < 180; i++) { rig.restore(); result = rig.update(target, 1 / 60, { pose }); }
  return result;
};

test('two-bone pointing preserves support and lengths, with bounded elbows at both scales and reclined poses', () => {
  for (const scale of [.1, 1, 3]) for (const recline of [0, -.7, -1.45]) for (const side of ['left', 'right']) {
    const { root, nodes, rig } = skeleton(scale, recline);
    const protectedNames = ['hips', 'leftFoot', 'rightFoot'];
    const protectedBefore = protectedNames.map(name => nodes.get(name).matrixWorld.clone());
    const upper = nodes.get(side + 'UpperArm'), lower = nodes.get(side + 'LowerArm'), hand = nodes.get(side + 'Hand');
    const lengths = [position(upper).distanceTo(position(lower)), position(lower).distanceTo(position(hand))];
    const target = position(upper).add(new THREE.Vector3(side === 'left' ? 5 : -5, 1, 3).applyQuaternion(root.quaternion).multiplyScalar(scale));
    const result = settled(rig, target); assert.equal(result.supported, true); assert.equal(result.side, side);
    root.updateMatrixWorld(true);
    for (let i = 0; i < protectedNames.length; i++) assert.deepEqual(nodes.get(protectedNames[i]).matrixWorld.elements, protectedBefore[i].elements);
    const s = position(upper), e = position(lower), w = position(hand);
    assert(Math.abs(s.distanceTo(e) - lengths[0]) < 1e-8);
    assert(Math.abs(e.distanceTo(w) - lengths[1]) < 1e-8);
    const flex = e.clone().sub(s).angleTo(w.clone().sub(e)) * 180 / Math.PI;
    assert(flex >= 21.9 && flex <= 125.1, 'anatomical elbow flex: ' + flex);
    const index = position(nodes.get(side + 'IndexProximal')).sub(w).normalize();
    assert(index.dot(target.clone().sub(w).normalize()) > .99, 'index must indicate the observed distant target');
    rig.reset();
  }
});

test('wherever it points, the arm bends round the head and trunk and the chest turns towards it', () => {
  for (const [x, y] of [[-4, 1], [-1.5, 4], [-.4, 5], [.5, 4], [3, 1.5], [3, -2], [-3, -2], [0, -3], [.2, 1.2], [-.1, 1.75]]) {
    const { nodes, rig } = skeleton(), get = name => nodes.get(name);
    const across = position(get('leftUpperArm')).sub(position(get('rightUpperArm')));
    const target = new THREE.Vector3(x, y, .1), { side } = settled(rig, target);
    const { volumes, height } = bodyVolumes(get);
    const e = position(get(side + 'LowerArm')), w = position(get(side + 'Hand')), tip = position(get(side + 'IndexDistal'));
    for (const [a, b, part] of [[e, w, 'forearm'], [w, tip, 'hand']]) assert.ok(intrusion(a, b, volumes, 0) < .006 * height, `${part} is clear of the body pointing at ${x},${y}: ${intrusion(a, b, volumes, 0) / height}`);
    const turned = position(get('leftUpperArm')).sub(position(get('rightUpperArm')));
    if (Math.abs(x) >= 3) assert.ok(turned.z * Math.sign(x) < -.05 && turned.length() - across.length() < 1e-6, `chest turns to ${x}: ${turned.z}`);
  }
});

test('pointing blends away to the latest animation pose, including pause, invalid targets and model reset', () => {
  const { root, nodes, rig } = skeleton();
  const mixer = new THREE.AnimationMixer(root);
  const upper = nodes.get('rightUpperArm');
  mixer.clipAction(new THREE.AnimationClip('standing', 2, [new THREE.QuaternionKeyframeTrack(upper.uuid + '.quaternion', [0, 2], [0, 0, 0, 1, 0, 0, -.4, Math.sqrt(.84)])])).play();
  for (let i = 0; i < 120; i++) { rig.restore(); mixer.update(1 / 60); rig.update(new THREE.Vector3(-4, 2, 3), 1 / 60); }
  for (const options of [{}, { reducedMotion: true }]) {
    for (let i = 0; i < 240; i++) {
      rig.restore(); mixer.update(1 / 60); const animated = upper.quaternion.clone();
      const status = rig.update(options.reducedMotion ? new THREE.Vector3(-4, 2, 3) : null, 1 / 60, options);
      if (i === 239) { assert(status.weight < .0001); assert.deepEqual(upper.quaternion.toArray(), animated.toArray()); }
    }
  }
  rig.restore(); const base = upper.quaternion.clone();
  assert.equal(rig.update(new THREE.Vector3(NaN, 0, 1), 1 / 60).supported, false);
  settled(rig, new THREE.Vector3(-4, 2, 3)); rig.reset();
  assert.deepEqual(upper.quaternion.toArray(), base.toArray());
});

test('hysteresis and attached-pose selection keep the supporting arm stable; missing fingers still point', () => {
  const { nodes, rig } = skeleton(1, 0, ['rightIndexProximal', 'leftIndexProximal']);
  const target = new THREE.Vector3(3, 2, 1);
  const near = new THREE.Vector3(.3, 2, 1);
  assert.equal(settled(rig, near, 'unity-PET_SIT_05-sitting').side, 'right');
  const supporting = nodes.get('leftUpperArm').quaternion.clone();
  for (let i = 0; i < 60; i++) { rig.restore(); rig.update(new THREE.Vector3(i % 2 ? .3 : -3, 2, 1), 1 / 60, { pose: 'unity-PET_SIT_05-sitting' }); }
  assert(nodes.get('leftUpperArm').quaternion.angleTo(supporting) < 1e-8);
  assert.equal(settled(rig, target, 'unity-PET_SIT_05-sitting').side, 'left', 'lets go sooner than reach across itself');
  assert.equal(settled(rig, target, 'unity-PET_SIT_06-lying-alt').side, 'left');
  rig.reset();
  const incomplete = skeleton(1, 0, ['leftLowerArm', 'rightHand']);
  assert.equal(settled(incomplete.rig, target).supported, true);
  incomplete.rig.reset();
  const withoutArms = skeleton(1, 0, ['leftUpperArm', 'rightUpperArm']);
  assert.equal(settled(withoutArms.rig, target).supported, false);
});

test('brace follows a moving reachable contact without curling the pointing finger', () => {
  const {rig,nodes}=skeleton();
  const hand=nodes.get('rightHand');
  const base=nodes.get('rightIndexProximal').quaternion.clone();
  for (let i=0;i<90;i++) {
    const target=new THREE.Vector3(-.32-i*.0005,1.01,.08);
    rig.restore();
    rig.update(target,1/60,{contact:true});
    if(i>70) assert.ok(position(hand).distanceTo(target)<.001);
  }
  assert.ok(nodes.get('rightIndexProximal').quaternion.equals(base));
  rig.restore();
  assert.equal(rig.update(null,1/60,{reducedMotion:true}).supported,false);
});

test('independent grips track moving pins, release one hand, then restore both chains',()=>{
  const {rig,nodes,root}=skeleton();
  const left=new THREE.Vector3(.26,1.72,.24), right=new THREE.Vector3(-.28,1.68,.21);
  const start=position(nodes.get('rightHand'));
  for(let i=0;i<60;i++){rig.restore();assert.equal(rig.grip({left,right},1/60),2);}
  assert.ok(position(nodes.get('leftHand')).distanceTo(left)<.015);
  assert.ok(position(nodes.get('rightHand')).distanceTo(right)<.015);
  // The nearest valid distance follows from the 125 degree elbow limit.
  left.y-=.26;
  for(let i=0;i<40;i++){rig.restore();rig.grip({left,right},1/60);}
  const minimum=Math.sqrt(.3**2+.27**2+2*.3*.27*Math.cos(125*Math.PI/180));
  assert.ok(Math.abs(position(nodes.get('leftHand')).distanceTo(position(nodes.get('leftUpperArm')))-minimum)<.001);
  left.z=.34;
  for(let i=0;i<80;i++){rig.restore();rig.grip({left},1/60);}
  assert.ok(position(nodes.get('leftHand')).distanceTo(left)<.015);
  assert.ok(position(nodes.get('rightHand')).distanceTo(start)<.015);
  rig.reset();root.updateMatrixWorld(true);
  assert.ok(position(nodes.get('rightHand')).distanceTo(start)<1e-5);
});

test('grip contact measures each solved hand against its pin and clears on missing hand, unreachable pin or release', () => {
  const { rig, nodes } = skeleton();
  const armLength = 0.3 + 0.27;
  const left = new THREE.Vector3(.26, 1.72, .24), right = new THREE.Vector3(-.28, 1.68, .21);
  for (let i = 0; i < 60; i++) { rig.restore(); rig.grip({ left, right }, 1 / 60); }
  const settled = rig.contacts();
  assert.equal(settled.left?.inContact, true);
  assert.equal(settled.right?.inContact, true);
  assert.ok(settled.left.ratio < 0.05 && Math.abs(settled.left.armLength - armLength) < 1e-6);
  assert.ok(settled.right.ratio < 0.05 && Math.abs(settled.right.armLength - armLength) < 1e-6);
  // An unreachable pin clamps the elbow and fails the 5% arm-length contact gate.
  const farRight = new THREE.Vector3(-2.5, 1.68, .21);
  for (let i = 0; i < 60; i++) { rig.restore(); rig.grip({ left, right: farRight }, 1 / 60); }
  const clamped = rig.contacts();
  assert.equal(clamped.left?.inContact, true);
  assert.equal(clamped.right?.inContact, false);
  assert.ok(clamped.right.ratio > 0.05);
  assert.equal(rig.canReach('right', farRight), false);
  assert.equal(rig.canReach('left', left), true);
  // Releasing one hand clears its contact immediately on that frame.
  rig.restore(); rig.grip({ left }, 1 / 60);
  assert.equal(rig.contacts().right, undefined);
  assert.equal(rig.contacts().left?.inContact, true);
  // Cancellation / reset clears both hands.
  rig.reset();
  assert.deepEqual(rig.contacts(), {});
  // A missing hand bone cannot prove contact even if upper arm poses.
  const missingHand = skeleton(1, 0, ['leftHand']);
  for (let i = 0; i < 60; i++) { missingHand.rig.restore(); missingHand.rig.grip({ left, right }, 1 / 60); }
  assert.equal(missingHand.rig.contacts().left, undefined);
  assert.equal(missingHand.rig.contacts().right?.inContact, true);
});
