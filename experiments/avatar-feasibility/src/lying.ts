import * as THREE from 'three';
import type { VRM, VRMHumanBoneName } from '@pixiv/three-vrm';

type Bone = (name: string) => THREE.Object3D | null | undefined;
const SIDES = ['left', 'right'] as const;
/** Half as thick as a limb usually is, in body heights, for a model that does not say. */
const USUAL: Record<string, number> = { hips: .06, upperLeg: .045, lowerLeg: .03, lowerArm: .022, hand: .015 };
export type Girth = typeof USUAL;

const at = (node: THREE.Object3D, out = new THREE.Vector3()) => node.getWorldPosition(out);
const turnOf = (node: THREE.Object3D) => node.getWorldQuaternion(new THREE.Quaternion());

/** How thick this model is where it touches a floor, clothes included, read from its mesh in the rest pose. */
export function measureGirth(vrm: VRM, height: number): Girth {
  const parts = new Map<THREE.Object3D, { part: string; from: THREE.Vector3; to: THREE.Vector3 }>();
  const raw = (name: string) => vrm.humanoid.getRawBoneNode(name as VRMHumanBoneName);
  const add = (part: string, name: string, next: string) => { const a = raw(name), b = raw(next); if (a && b) parts.set(a, { part, from: at(a), to: at(b) }); };
  vrm.scene.updateMatrixWorld(true);
  add('hips', 'hips', 'spine');
  for (const side of SIDES) {
    add('upperLeg', `${side}UpperLeg`, `${side}LowerLeg`); add('lowerLeg', `${side}LowerLeg`, `${side}Foot`);
    add('lowerArm', `${side}LowerArm`, `${side}Hand`); add('hand', `${side}Hand`, `${side}MiddleProximal`);
  }
  const found: Record<string, number[]> = {}, p = new THREE.Vector3(), near = new THREE.Vector3(), line = new THREE.Line3();
  vrm.scene.traverse(object => {
    const mesh = object as THREE.SkinnedMesh;
    if (!mesh.isSkinnedMesh) return;
    const { skinIndex, skinWeight, position } = mesh.geometry.attributes;
    if (!skinIndex || !skinWeight || !position) return;
    for (let i = 0; i < position.count; i += 3) {
      if (skinWeight.getX(i) < .5) continue;
      const bone = parts.get(mesh.skeleton.bones[skinIndex.getX(i)]);
      if (!bone) continue;
      mesh.localToWorld(mesh.getVertexPosition(i, p));
      line.set(bone.from, bone.to).closestPointToPoint(p, false, near);
      (found[bone.part] ??= []).push(near.distanceTo(p) / height);
    }
  });
  return Object.fromEntries(Object.entries(USUAL).map(([part, usual]) => {
    const all = (found[part] ?? []).filter(Number.isFinite).sort((a, b) => a - b);
    return [part, all.length < 12 ? usual : THREE.MathUtils.clamp(all[Math.floor(all.length * .85)], usual * .5, usual * 1.8)];
  }));
}

/** A limb this far off the floor, in body heights, was meant to lie on it; past the second it was not. */
const MEANT = [.05, .09] as const;
/** The same for the foot of a leg stretched out along the floor, which has further to fall. */
const STRETCHED = [.16, .24] as const;

/**
 * Lay a lying body on a floor. The clip only knows bones, so on a thick hip thin
 * arms and shins hang in the air. The trunk decides where the floor is; the chest
 * comes down until the elbows touch, and elbows, hands and knees are put on it.
 * A stretched leg comes down to its foot, and a hand resting on the body stays there.
 * Runs over the clip and before gaze.
 */
export function createFloorRest(bone: Bone, remember: (node: THREE.Object3D) => void, girth: Girth) {
  const down = new THREE.Vector3(0, -1, 0);
  const touched = new Set<THREE.Object3D>();
  const keep = (node: THREE.Object3D) => { if (!touched.has(node)) { touched.add(node); remember(node); } };
  /** Give `node` this turn in the world. */
  function face(node: THREE.Object3D, world: THREE.Quaternion) {
    keep(node);
    node.quaternion.copy(node.parent ? turnOf(node.parent).invert().multiply(world) : world).normalize();
    node.updateMatrixWorld(true);
  }
  const turn = (node: THREE.Object3D, by: THREE.Quaternion) => face(node, by.clone().multiply(turnOf(node)));
  /** Point the limb from `node` to `child` at `target`. */
  const aim = (node: THREE.Object3D, child: THREE.Object3D, target: THREE.Vector3) => {
    const from = at(node);
    turn(node, new THREE.Quaternion().setFromUnitVectors(at(child).sub(from).normalize(), target.clone().sub(from).normalize()));
  };
  /** The end of a limb of `length` from `from`, going the way it went but ending at height `y`. */
  function landing(from: THREE.Vector3, end: THREE.Vector3, y: number) {
    const length = from.distanceTo(end), flat = end.clone().sub(from).setY(0);
    const fall = THREE.MathUtils.clamp(y - from.y, -length * .999, length * .999);
    if (flat.lengthSq() < 1e-10) flat.set(0, 0, 1);
    return from.clone().add(flat.setLength(Math.sqrt(length * length - fall * fall))).setY(from.y + fall);
  }
  /** Bend a limb, the way it already bends, until its end is at `target`. */
  function reach(upper: THREE.Object3D, lower: THREE.Object3D, end: THREE.Object3D, target: THREE.Vector3) {
    const root = at(upper), joint = at(lower), a = root.distanceTo(joint), b = joint.distanceTo(at(end));
    const axis = target.clone().sub(root), length = THREE.MathUtils.clamp(axis.length(), Math.abs(a - b) + 1e-6, (a + b) * .9999);
    axis.normalize();
    const bend = joint.sub(root); bend.addScaledVector(axis, -bend.dot(axis));
    if (bend.lengthSq() < 1e-12) return;
    const along = (a * a - b * b + length * length) / (2 * length);
    aim(upper, lower, root.addScaledVector(axis, along).addScaledVector(bend.normalize(), Math.sqrt(Math.max(0, a * a - along * along))));
    aim(lower, end, target);
  }

  /** `height` is the body's in world units. Returns where it touches the floor, or nothing for a rig without the bones. */
  return (weight: number, height: number): THREE.Vector3[] | undefined => {
    touched.clear();
    const hips = bone('hips'); if (!hips) return;
    const thick = (part: keyof Girth) => girth[part] * height;
    const under = [at(hips).y - thick('hips')];
    for (const side of SIDES) {
      const thigh = bone(`${side}UpperLeg`), knee = bone(`${side}LowerLeg`);
      if (thigh) under.push(at(thigh).y - thick('upperLeg'));
      if (knee) under.push(at(knee).y - thick('lowerLeg'));
    }
    const floor = Math.min(...under), contacts = [at(hips).setY(floor)];
    /** How surely something this high belongs on the floor. */
    const meant = (y: number, part: keyof Girth, range: readonly [number, number] = MEANT) => 1 - THREE.MathUtils.smoothstep((y - thick(part) - floor) / height, ...range);

    const arms = SIDES.flatMap(side => {
      const upper = bone(`${side}UpperArm`), lower = bone(`${side}LowerArm`), hand = bone(`${side}Hand`);
      if (!upper || !lower || !hand) return [];
      const elbowAt = at(lower), handAt = at(hand), sure = meant(elbowAt.y, 'lowerArm');
      return [{ upper, lower, hand, sure, handAt, flat: meant(handAt.y, 'hand'), gap: elbowAt.y - thick('lowerArm') - floor, handTurn: turnOf(hand) }];
    });
    const props = arms.filter(arm => arm.sure > 0);

    // The chest comes down as far as the higher elbow needs, and the head stays turned as it was.
    const spine = bone('spine'), chest = bone('upperChest') ?? bone('chest'), neck = bone('neck') ?? bone('head');
    const drop = weight * Math.max(0, ...arms.map(arm => arm.gap * arm.sure));
    if (spine && drop > 1e-5) {
      const headTurn = neck && turnOf(neck);
      const shoulders = props.reduce((sum, arm) => sum.add(at(arm.upper)), new THREE.Vector3()).divideScalar(props.length);
      const start = shoulders.y;
      for (const [node, share] of [[spine, .6], [chest, 1]] as const) {
        if (!node) continue;
        const now = props.reduce((sum, arm) => sum + at(arm.upper).y, 0) / props.length;
        const arm = shoulders.clone().sub(at(node)).setY(0), length = arm.length();
        if (length < .02 * height) continue;
        const angle = Math.asin(THREE.MathUtils.clamp((drop * share - (start - now)) / length, -.3, .3));
        turn(node, new THREE.Quaternion().setFromAxisAngle(arm.normalize().cross(down).normalize(), angle));
      }
      if (neck && headTurn) face(neck, headTurn);
      for (const { upper, lower, hand, sure, handAt, handTurn } of arms) {
        if (sure >= 1) continue;
        reach(upper, lower, hand, at(hand).lerp(handAt, 1 - sure));
        face(hand, handTurn);
      }
    }

    for (const { upper, lower, hand, sure, flat, handTurn } of props) {
      const before = [upper, lower, hand].map(node => node.quaternion.clone()), handAt = at(hand);
      const elbow = landing(at(upper), at(lower), floor + thick('lowerArm'));
      aim(upper, lower, elbow);
      // A hand that holds up the head stays with it; the other lies flat on the floor.
      aim(lower, hand, handAt.lerp(landing(at(lower), at(hand), floor + thick('hand')), flat));
      face(hand, handTurn);
      [upper, lower, hand].forEach((node, i) => { node.quaternion.copy(before[i].slerp(node.quaternion, weight * sure)); });
      upper.updateMatrixWorld(true);
      if (sure > .5) contacts.push(at(lower).setY(floor));
      if (sure > .5 && flat > .5) contacts.push(at(hand).setY(floor));
    }

    for (const side of SIDES) {
      const thigh = bone(`${side}UpperLeg`), shin = bone(`${side}LowerLeg`), foot = bone(`${side}Foot`);
      if (!thigh || !shin) continue;
      const kneeAt = at(shin), sure = weight * meant(kneeAt.y, 'lowerLeg');
      if (sure <= 0) {
        if (!foot) continue;
        const hipAt = at(thigh), footAt = at(foot);
        const straight = THREE.MathUtils.smoothstep(kneeAt.clone().sub(hipAt).normalize().dot(footAt.clone().sub(kneeAt).normalize()), .8, .95);
        const share = weight * straight * meant(footAt.y, 'lowerLeg', STRETCHED);
        if (share <= 0) continue;
        const before = thigh.quaternion.clone();
        aim(thigh, foot, landing(hipAt, footAt, floor + thick('lowerLeg')));
        thigh.quaternion.copy(before.slerp(thigh.quaternion, share)); thigh.updateMatrixWorld(true);
        if (share > .5) contacts.push(at(foot).setY(floor));
        continue;
      }
      const before = thigh.quaternion.clone(), shinTurn = turnOf(shin);
      aim(thigh, shin, landing(at(thigh), kneeAt, floor + thick('lowerLeg')));
      thigh.quaternion.copy(before.slerp(thigh.quaternion, sure)); thigh.updateMatrixWorld(true);
      // Its feet go on kicking as they did.
      face(shin, shinTurn);
      contacts.push(at(shin).setY(floor));
    }
    return contacts;
  };
}
