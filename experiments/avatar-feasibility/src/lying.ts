import * as THREE from 'three';
import type { VRM, VRMHumanBoneName } from '@pixiv/three-vrm';

type Bone = (name: string) => THREE.Object3D | null | undefined;
const SIDES = ['left', 'right'] as const;
/** Half as thick as a limb usually is, in body heights, for a model that does not say. */
const USUAL: Record<string, number> = { hips: .06, UpperLeg: .045, LowerLeg: .03, LowerArm: .022, Hand: .015, Foot: .03 };
const usual = (name: string) => USUAL[name.replace(/^(left|right)/, '')];
/** A point of skin or clothing, in the space of each bone that carries it. */
type Skin = { node: THREE.Object3D; at: THREE.Vector3; share: number }[];
/** What can touch a floor, by the bone whose joint it is measured from. */
export type Flesh = Map<string, Skin[]>;

const at = (node: THREE.Object3D, out = new THREE.Vector3()) => node.getWorldPosition(out);
const turnOf = (node: THREE.Object3D) => node.getWorldQuaternion(new THREE.Quaternion());

/** The skin around the joints this model lies on, read from its mesh in the rest pose. */
export function measureFlesh(vrm: VRM, height: number): Flesh {
  const human = new Map<THREE.Object3D, { name: string; node: THREE.Object3D }>(), flesh: Flesh = new Map();
  for (const name of Object.keys(vrm.humanoid.humanBones) as VRMHumanBoneName[]) {
    const raw = vrm.humanoid.getRawBoneNode(name), node = vrm.humanoid.getNormalizedBoneNode(name);
    if (raw && node) human.set(raw, { name, node });
  }
  vrm.scene.updateMatrixWorld(true);
  // A bent elbow or knee is skin of both its bones, close to the joint. The rest is told by its own bone.
  const joints = SIDES.flatMap(side => ['LowerArm', 'LowerLeg'].flatMap(part => {
    const node = vrm.humanoid.getNormalizedBoneNode(side + part as VRMHumanBoneName);
    return node ? [{ name: side + part, of: new RegExp(`^${side}(Upper|Lower)${part.slice(5)}$`), at: at(node) }] : [];
  }));
  const place = (name: string, point: THREE.Vector3) => {
    const found = joints.filter(joint => joint.of.test(name) && joint.at.distanceTo(point) < .05 * height).map(joint => joint.name);
    // The knee end of a thigh is the knee's: the floor is where the seat and the top of the thighs lie.
    const thigh = /^(left|right)UpperLeg$/.test(name) && vrm.humanoid.getNormalizedBoneNode(name as VRMHumanBoneName);
    const knee = thigh && vrm.humanoid.getNormalizedBoneNode(name.replace('Upper', 'Lower') as VRMHumanBoneName);
    if (name === 'hips' || thigh && knee && at(thigh).distanceTo(point) < .6 * at(thigh).distanceTo(at(knee))) found.push(name);
    const end = /^(left|right)(?:(Hand|Thumb|Index|Middle|Ring|Little)|Foot|Toes)/.exec(name);
    if (end) found.push(end[1] + (end[2] ? 'Hand' : 'Foot'));
    return found;
  };
  vrm.scene.traverse(object => {
    const mesh = object as THREE.SkinnedMesh;
    if (!mesh.isSkinnedMesh) return;
    const { skinIndex, skinWeight, position } = mesh.geometry.attributes;
    if (!skinIndex || !skinWeight || !position) return;
    for (let i = 0; i < position.count; i++) {
      let most = 0;
      for (let k = 1; k < 4; k++) if (skinWeight.getComponent(i, k) > skinWeight.getComponent(i, most)) most = k;
      // Cloth on its own bones hangs and swings; it does not hold her up.
      const main = human.get(mesh.skeleton.bones[skinIndex.getComponent(i, most)]);
      if (!main) continue;
      const point = mesh.localToWorld(mesh.getVertexPosition(i, new THREE.Vector3())), names = place(main.name, point);
      if (!names.length || ![point.x, point.y, point.z].every(Number.isFinite)) continue;
      const skin: Skin = [];
      for (let k = 0; k < 4; k++) {
        const share = skinWeight.getComponent(i, k);
        if (share < .02) continue;
        let bone: THREE.Object3D | null = mesh.skeleton.bones[skinIndex.getComponent(i, k)];
        while (bone && !human.has(bone)) bone = bone.parent;
        const { node } = human.get(bone!) ?? main;
        skin.push({ node, at: node.worldToLocal(point.clone()), share });
      }
      const sum = skin.reduce((total, part) => total + part.share, 0);
      for (const part of skin) part.share /= sum;
      for (const name of names) (flesh.get(name) ?? flesh.set(name, []).get(name)!).push(skin);
    }
  });
  // A couple of hundred points spread over a part say how low it reaches.
  for (const [name, points] of flesh) {
    const every = Math.ceil(points.length / 200);
    flesh.set(name, points.filter((_, i) => i % every === 0));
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
    /** How far the skin around this joint reaches below it, in the pose she is in now. */
    const thick = (name: string) => {
      const points = flesh.get(name);
      if (!points || points.length < 12) return usual(name) * height;
      let low = Infinity;
      for (const skin of points) {
        let y = 0;
        for (const { node, at: { x, y: up, z }, share } of skin) {
          const e = node.matrixWorld.elements; // Only the height of the point is needed.
          y += share * (e[1] * x + e[5] * up + e[9] * z + e[13]);
        }
        low = Math.min(low, y);
      }
      return THREE.MathUtils.clamp(at(bone(name)!).y - low, 0, usual(name) * height * 2.5);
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
      return thigh && shin ? [{ side, thigh, shin, foot, rest: [thigh.quaternion.clone(), shin.quaternion.clone()],
        sure: weight * meant(at(shin).y, `${side}LowerLeg`), stretched: foot ? meant(at(foot).y, `${side}Foot`, STRETCHED) : 0 }] : [];
    });
    /** Put knees, or the foot of a stretched leg, on the floor. Returns what came to rest there. */
    const layLegs = () => legs.flatMap(({ side, thigh, shin, foot, rest, sure, stretched }) => {
      thigh.quaternion.copy(rest[0]); shin.quaternion.copy(rest[1]); thigh.updateMatrixWorld(true);
      const hipAt = at(thigh), kneeAt = at(shin);
      const footAt = foot && at(foot), straight = footAt ? THREE.MathUtils.smoothstep(
        kneeAt.clone().sub(hipAt).normalize().dot(footAt.clone().sub(kneeAt).normalize()), .8, .95) : 0;
      // The more surely the knee holds the leg, the less the foot does, so neither ever lets go at once.
      const share = foot ? (weight - sure) * straight * stretched : 0;
      if (sure > 0) {
        const shinTurn = turnOf(shin);
        aim(thigh, shin, landing(hipAt, kneeAt, floor + thick(`${side}LowerLeg`)));
        thigh.quaternion.copy(rest[0].clone().slerp(thigh.quaternion, sure)); thigh.updateMatrixWorld(true);
        // Its feet go on kicking as they did.
        face(shin, shinTurn);
      }
      if (share > 0) {
        const before = thigh.quaternion.clone();
        aim(thigh, foot!, landing(hipAt, at(foot!), floor + thick(`${side}Foot`)));
        thigh.quaternion.copy(before.slerp(thigh.quaternion, share)); thigh.updateMatrixWorld(true);
      }
      return [...sure > .5 ? [shin] : [], ...share > .5 ? [foot!] : []];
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
      const shoulders = () => props.reduce((sum, arm) => sum + at(arm.upper).y, 0) / props.length, start = shoulders();
      // The back gives a little at each joint, more than once, as far as it comfortably goes.
      for (const [node, share, most] of [[spine, .6, .3], [chest, 1, .3], [spine, 1, .2]] as const) {
        if (!node) continue;
        const out = props.reduce((sum, arm) => sum.add(at(arm.upper)), new THREE.Vector3()).divideScalar(props.length).sub(at(node)).setY(0), length = out.length();
        if (length < .02 * height) continue;
        const angle = Math.asin(THREE.MathUtils.clamp((drop * share - (start - shoulders())) / length, -Math.sin(most), Math.sin(most)));
        turn(node, new THREE.Quaternion().setFromAxisAngle(out.normalize().cross(down).normalize(), angle));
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
      // More than once, because how low the elbow reaches depends on how it has come to lie.
      for (let pass = 0; pass < 3; pass++) {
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
