import * as THREE from 'three';
import type { VRM, VRMHumanBoneName } from '@pixiv/three-vrm';

type Bone = (name: string) => THREE.Object3D | null | undefined;
const SIDES = ['left', 'right'] as const;
/** Half as thick as a limb usually is, in body heights, for a model that does not say. */
const USUAL: Record<string, number> = { hips: .06, UpperLeg: .045, LowerLeg: .03, LowerArm: .022, Hand: .015, Foot: .03 };
const usual = (name: string) => USUAL[name.replace(/^(left|right)/, '')];
/** Points on the skin and clothes around each bone, in that bone's own space. */
export type Flesh = Map<string, THREE.Vector3[]>;

const at = (node: THREE.Object3D, out = new THREE.Vector3()) => node.getWorldPosition(out);
const turnOf = (node: THREE.Object3D) => node.getWorldQuaternion(new THREE.Quaternion());

/** What touches a floor when this model lies on it, read from its mesh in the rest pose. */
export function measureFlesh(vrm: VRM): Flesh {
  const bones = new Map<THREE.Object3D, { name: string; node: THREE.Object3D; reach: number }>(), flesh: Flesh = new Map();
  for (const name of ['hips', ...SIDES.flatMap(side => ['UpperLeg', 'LowerLeg', 'Foot', 'LowerArm', 'Hand'].map(part => side + part))]) {
    const raw = vrm.humanoid.getRawBoneNode(name as VRMHumanBoneName), node = vrm.humanoid.getNormalizedBoneNode(name as VRMHumanBoneName);
    // An elbow and a knee touch around the joint; the rest of the limb may lean away from it.
    const end = name.includes('Lower') && vrm.humanoid.getNormalizedBoneNode(name.replace('LowerArm', 'Hand').replace('LowerLeg', 'Foot') as VRMHumanBoneName);
    if (raw && node) bones.set(raw, { name, node, reach: end ? end.position.length() * .45 : Infinity });
  }
  vrm.scene.updateMatrixWorld(true);
  vrm.scene.traverse(object => {
    const mesh = object as THREE.SkinnedMesh;
    if (!mesh.isSkinnedMesh) return;
    const { skinIndex, skinWeight, position } = mesh.geometry.attributes;
    if (!skinIndex || !skinWeight || !position) return;
    for (let i = 0; i < position.count; i++) {
      if (skinWeight.getX(i) < .5) continue;
      const bone = bones.get(mesh.skeleton.bones[skinIndex.getX(i)]);
      if (!bone) continue;
      const point = bone.node.worldToLocal(mesh.localToWorld(mesh.getVertexPosition(i, new THREE.Vector3())));
      if (!(point.length() <= bone.reach)) continue;
      if (!flesh.has(bone.name)) flesh.set(bone.name, []);
      flesh.get(bone.name)!.push(point);
    }
  });
  // A few dozen points spread over a limb say how low it reaches.
  for (const [name, points] of flesh) {
    const step = Math.max(1, points.length / 160);
    flesh.set(name, Array.from({ length: Math.ceil(points.length / step) }, (_, i) => points[Math.floor(i * step)]));
  }
  return flesh;
}

/** A limb this far off the floor, in body heights, was meant to lie on it; past the second it was not. */
const MEANT = [.05, .09] as const;
/** The same for an elbow: the chest above it comes down with it. */
const PROPPED = [.11, .17] as const;
/** The same for the foot of a leg stretched out along the floor, which has further to fall. */
const STRETCHED = [.16, .24] as const;

/**
 * Lay a lying body on a floor. The clip only knows bones, so on a thick hip thin
 * arms and shins hang in the air. The trunk decides where the floor is; the chest
 * comes down until the elbows touch, and elbows, hands and knees are put on it.
 * A stretched leg comes down to its foot, and a hand resting on the body stays there.
 * Runs over the clip and before gaze.
 */
export function createFloorRest(bone: Bone, remember: (node: THREE.Object3D) => void, flesh: Flesh) {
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
    const spot = new THREE.Vector3();
    /** How far this limb reaches below its joint as it lies now, but for the odd button or crease. */
    const thick = (name: string) => {
      const node = bone(name)!, points = flesh.get(name);
      if (!points || points.length < 12) return usual(name) * height;
      const lows = points.map(point => spot.copy(point).applyMatrix4(node.matrixWorld).y).sort((a, b) => a - b);
      return THREE.MathUtils.clamp(at(node).y - lows[Math.floor(lows.length * .01)], 0, usual(name) * height * 2.5);
    };
    // The trunk lies where it lies; what hangs from it is put on the same floor.
    const lowest = () => Math.min(at(hips).y - thick('hips'), ...SIDES.map(side => {
      const thigh = bone(`${side}UpperLeg`);
      return thigh ? at(thigh).y - thick(`${side}UpperLeg`) : Infinity;
    }));
    let floor = lowest();
    /** How surely something this high belongs on the floor. */
    const meant = (y: number, name: string, range: readonly [number, number] = MEANT) => 1 - THREE.MathUtils.smoothstep((y - thick(name) - floor) / height, ...range);

    const legs = SIDES.flatMap(side => {
      const thigh = bone(`${side}UpperLeg`), shin = bone(`${side}LowerLeg`), foot = bone(`${side}Foot`);
      return thigh && shin ? [{ side, thigh, shin, foot, rest: [thigh.quaternion.clone(), shin.quaternion.clone()] }] : [];
    });
    /** Put knees, or the foot of a stretched leg, on the floor. Returns what came to rest there. */
    const layLegs = () => legs.flatMap(({ side, thigh, shin, foot, rest }) => {
      thigh.quaternion.copy(rest[0]); shin.quaternion.copy(rest[1]); thigh.updateMatrixWorld(true);
      const hipAt = at(thigh), kneeAt = at(shin), sure = weight * meant(kneeAt.y, `${side}LowerLeg`);
      if (sure > 0) {
        const shinTurn = turnOf(shin);
        aim(thigh, shin, landing(hipAt, kneeAt, floor + thick(`${side}LowerLeg`)));
        thigh.quaternion.copy(rest[0].clone().slerp(thigh.quaternion, sure)); thigh.updateMatrixWorld(true);
        // Its feet go on kicking as they did.
        face(shin, shinTurn);
        return [shin];
      }
      if (!foot) return [];
      const footAt = at(foot);
      const straight = THREE.MathUtils.smoothstep(kneeAt.clone().sub(hipAt).normalize().dot(footAt.clone().sub(kneeAt).normalize()), .8, .95);
      const share = weight * straight * meant(footAt.y, `${side}Foot`, STRETCHED);
      if (share <= 0) return [];
      aim(thigh, foot, landing(hipAt, footAt, floor + thick(`${side}Foot`)));
      thigh.quaternion.copy(rest[0].clone().slerp(thigh.quaternion, share)); thigh.updateMatrixWorld(true);
      return share > .5 ? [foot] : [];
    });
    // Laying a leg down turns its thigh, which can then reach lower than anything did before.
    layLegs(); floor = lowest();
    const contacts = [hips, ...layLegs()].map(node => at(node).setY(floor));

    const arms = SIDES.flatMap(side => {
      const upper = bone(`${side}UpperArm`), lower = bone(`${side}LowerArm`), hand = bone(`${side}Hand`);
      if (!upper || !lower || !hand) return [];
      const elbowAt = at(lower), handAt = at(hand), sure = meant(elbowAt.y, `${side}LowerArm`, PROPPED);
      return [{ side, upper, lower, hand, sure, handAt, flat: 1 - THREE.MathUtils.smoothstep((handAt.y - elbowAt.y) / height, ...MEANT), gap: elbowAt.y - thick(`${side}LowerArm`) - floor, handTurn: turnOf(hand) }];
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

    for (const { side, upper, lower, hand, sure, flat, handTurn } of props) {
      const before = [upper, lower, hand].map(node => node.quaternion.clone()), handAt = at(hand);
      // Twice, because how low the forearm reaches depends on how flat it has come to lie.
      for (let pass = 0; pass < 2; pass++) {
        aim(upper, lower, landing(at(upper), at(lower), floor + thick(`${side}LowerArm`)));
        // A hand that holds up the head stays with it; the other lies flat on the floor.
        aim(lower, hand, handAt.clone().lerp(landing(at(lower), at(hand), floor + thick(`${side}Hand`)), flat));
        face(hand, handTurn);
      }
      [upper, lower, hand].forEach((node, i) => { node.quaternion.copy(before[i].slerp(node.quaternion, weight * sure)); });
      upper.updateMatrixWorld(true);
      if (sure > .5) contacts.push(at(lower).setY(floor));
      if (sure > .5 && flat > .5) contacts.push(at(hand).setY(floor));
    }

    return contacts;
  };
}
