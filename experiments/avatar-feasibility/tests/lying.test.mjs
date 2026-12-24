import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { loadTs } from './load-ts.mjs';

const { createFloorRest } = await loadTs('lying');
const { targetBones } = await loadTs('retarget');
const GIRTH = { hips: .06, LowerLeg: .03, LowerArm: .022, Hand: .015, Foot: .03 };
const at = node => node.getWorldPosition(new THREE.Vector3());

/** A body 1 tall with its hips at the origin, each bone given by where its joint is. */
function body(joints, flesh = new Map()) {
  const parents = { spine: 'hips', upperChest: 'spine', neck: 'upperChest' };
  for (const side of ['left', 'right']) Object.assign(parents, {
    [side + 'UpperArm']: 'upperChest', [side + 'LowerArm']: side + 'UpperArm', [side + 'Hand']: side + 'LowerArm',
    [side + 'UpperLeg']: 'hips', [side + 'LowerLeg']: side + 'UpperLeg', [side + 'Foot']: side + 'LowerLeg' });
  const root = new THREE.Group(), bones = {};
  for (const [name, place] of Object.entries(joints)) {
    const node = bones[name] = new THREE.Bone(), parent = parents[name];
    node.position.set(...place); if (parent) node.position.sub(new THREE.Vector3(...joints[parent]));
    (parent ? bones[parent] : root).add(node);
  }
  root.updateMatrixWorld(true);
  const restore = [];
  const rest = createFloorRest(name => bones[name], node => { const q = node.quaternion.clone(); restore.push(() => node.quaternion.copy(q)); }, flesh);
  return { root, bones, rest, undo() { while (restore.length) restore.pop()(); root.updateMatrixWorld(true); } };
}
const prone = flesh => body({
  hips: [0, 0, 0], spine: [-.1, .01, 0], upperChest: [-.2, .05, 0], neck: [-.27, .12, 0],
  leftUpperArm: [-.24, .13, .08], leftLowerArm: [-.25, -.01, .08], leftHand: [-.38, -.01, .06],
  rightUpperArm: [-.24, .13, -.08], rightLowerArm: [-.25, -.01, -.08], rightHand: [-.38, -.01, -.06],
  leftUpperLeg: [.02, 0, .05], leftLowerLeg: [.25, 0, .06], leftFoot: [.25, .22, .06],
  rightUpperLeg: [.02, 0, -.05], rightLowerLeg: [.25, 0, -.06], rightFoot: [.25, .22, -.06] }, flesh);

test('elbows, hands and knees rest where the hips do, and the clip gets its pose back', () => {
  const { bones, rest, undo } = prone(), before = Object.values(bones).map(at), head = bones.neck.getWorldQuaternion(new THREE.Quaternion());
  const contacts = rest(1, 1);
  for (const name of ['LowerArm', 'Hand', 'LowerLeg'])
    for (const side of ['left', 'right'])
      assert.ok(Math.abs(at(bones[side + name]).y - GIRTH[name] + GIRTH.hips) < 1e-4, `${side}${name} hovers`);
  assert.ok(contacts.length >= 7 && contacts.every(point => Math.abs(point.y + GIRTH.hips) < 1e-9));
  assert.ok(at(bones.leftFoot).y > .15, 'raised feet stay raised');
  assert.ok(bones.neck.getWorldQuaternion(new THREE.Quaternion()).angleTo(head) < 1e-6, 'the head keeps its turn');
  undo();
  Object.values(bones).forEach((node, i) => assert.ok(at(node).distanceTo(before[i]) < 1e-9));
});

test('a limb that is flat underneath lies as low as it really reaches', () => {
  // Twice as wide as it is deep: how far it is round says nothing about how high it lies.
  const slab = new Map();
  const { bones, rest } = prone(slab);
  slab.set('leftLowerArm', Array.from({ length: 40 }, (_, i) => [{ node: bones.leftLowerArm, share: 1, at: new THREE.Vector3(-.03, i % 2 ? .01 : -.01, (i / 39 - .5) * .1) }]));
  const floor = rest(1, 1)[0].y;
  assert.ok(at(bones.leftLowerArm).y - floor < .018);
  assert.ok(at(bones.rightLowerArm).y - floor > .0215);
});

test('it eases in with the lying pose', () => {
  const half = prone(), full = prone(), start = at(half.bones.leftLowerArm).y;
  half.rest(0, 1); assert.ok(Math.abs(at(half.bones.leftLowerArm).y - start) < 1e-9);
  half.rest(.5, 1); full.rest(1, 1);
  const [a, b] = [half, full].map(one => at(one.bones.leftLowerArm).y);
  assert.ok(a < start - .005 && a > b + .005);
});

test('on her side a stretched leg comes down to its foot while a hand on the hip stays there', () => {
  const { bones, rest } = body({
    hips: [0, 0, 0], spine: [-.1, .01, 0], upperChest: [-.2, .03, 0], neck: [-.27, .06, 0],
    rightUpperArm: [-.24, -.01, 0], rightLowerArm: [-.36, -.02, .05], rightHand: [-.3, .1, .05],
    leftUpperArm: [-.22, .11, 0], leftLowerArm: [-.12, .17, .03], leftHand: [.01, .12, .02],
    rightUpperLeg: [.02, -.02, 0], rightLowerLeg: [.2, -.03, .16], rightFoot: [.25, -.03, -.05],
    leftUpperLeg: [.02, .06, 0], leftLowerLeg: [.26, .055, 0], leftFoot: [.5, .04, 0] });
  const hand = at(bones.leftHand), propped = at(bones.rightHand).y;
  const floor = rest(1, 1)[0].y;
  assert.ok(Math.abs(at(bones.leftFoot).y - floor - GIRTH.Foot) < 1e-4);
  assert.ok(Math.abs(at(bones.rightLowerArm).y - floor - GIRTH.LowerArm) < 1e-4);
  assert.ok(at(bones.leftHand).distanceTo(hand) < .005);
  assert.ok(Math.abs(at(bones.rightHand).y - propped) < .04, 'the hand under the head is not flattened');
});

test('a leg that rises off its knee never lets its foot go at once', () => {
  let last;
  for (let lift = 0; lift < .14; lift += .001) {
    const { bones, rest } = body({ hips: [0, 0, 0], leftUpperLeg: [.02, 0, 0], leftLowerLeg: [.26, lift, 0], leftFoot: [.5, lift + .02, 0] });
    rest(1, 1);
    const foot = at(bones.leftFoot).y;
    if (last !== undefined) assert.ok(Math.abs(foot - last) < .008, `the foot jumps ${Math.abs(foot - last)} at ${lift}`);
    last = foot;
  }
});

test('clips that name a bone differently blend, and stopping one leaves the other\'s pose', () => {
  const root = new THREE.Group(), arm = new THREE.Bone(); arm.name = 'arm'; root.add(arm);
  const turned = angle => new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), angle);
  const clip = (name, angle) => { const q = turned(angle).toArray(); return new THREE.AnimationClip(name, 1, [new THREE.QuaternionKeyframeTrack(name + '.quaternion', [0, 1], [...q, ...q])]); };
  const mixer = new THREE.AnimationMixer(root);
  const [idle, lying] = [clip('arm', .4), clip(arm.uuid, 1)].map(each => mixer.clipAction(targetBones(each, root)));
  idle.play(); mixer.update(.1);
  lying.play(); idle.crossFadeTo(lying, .5, false); mixer.update(.25);
  assert.ok(arm.quaternion.angleTo(turned(.7)) < .02);
  mixer.update(.5); idle.stop(); mixer.update(.1);
  const off = arm.quaternion.angleTo(turned(1)); assert.ok(off < 1e-3, `${off} from the pose`);
});
