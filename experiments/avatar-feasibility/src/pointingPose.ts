import * as THREE from 'three';

type Side = 'left' | 'right';
type BoneLookup = (name: string) => THREE.Object3D | null;
type SavedBone = { node: THREE.Object3D; base: THREE.Quaternion };
export interface HandContact {
  side: Side;
  error: number;
  armLength: number;
  ratio: number;
  inContact: boolean;
}
export const CONTACT_TOLERANCE = 0.05;
const sides: Side[] = ['left', 'right'];
const minimumFlex = THREE.MathUtils.degToRad(22);
const maximumFlex = THREE.MathUtils.degToRad(125);
const point = (node: THREE.Object3D) => node.getWorldPosition(new THREE.Vector3());
function limitDirection(direction: THREE.Vector3, axis: THREE.Vector3, maximum: number) {
  const angle = axis.angleTo(direction);
  if (angle > maximum) direction.copy(axis.clone().applyQuaternion(new THREE.Quaternion()
    .setFromUnitVectors(axis, direction).slerp(new THREE.Quaternion(), 1 - maximum / angle)));
  return direction.normalize();
}

/** Align a bone's observed child direction in world space, without changing length. */
function aim(node: THREE.Object3D, child: THREE.Object3D, destination: THREE.Vector3) {
  const origin = point(node);
  const current = point(child).sub(origin).normalize();
  const wanted = destination.clone().sub(origin).normalize();
  if (current.lengthSq() < .9 || wanted.lengthSq() < .9) return;
  const parent = node.parent?.getWorldQuaternion(new THREE.Quaternion()) ?? new THREE.Quaternion();
  const swing = new THREE.Quaternion().setFromUnitVectors(current, wanted);
  node.quaternion.premultiply(parent.clone().invert().multiply(swing).multiply(parent)).normalize();
  node.updateWorldMatrix(false, true);
}

/** Procedural gesture only: accepts renderer-world targets, never performs computer input.
 * restore() belongs before the animation mixer; update() belongs after it and before VRM.update().
 */
export function createPointingRig(getBone: BoneLookup) {
  const nodes = new Map<string, THREE.Object3D>();
  for (const side of sides) for (const part of ['UpperArm', 'LowerArm', 'Hand',
    'IndexProximal', 'IndexIntermediate', 'IndexDistal', 'MiddleProximal', 'MiddleIntermediate',
    'MiddleDistal', 'RingProximal', 'RingIntermediate', 'RingDistal', 'LittleProximal',
    'LittleIntermediate', 'LittleDistal']) {
    const node = getBone(side + part);
    if (node) nodes.set(side + part, node);
  }
  const saved: SavedBone[] = [];
  let selected: Side = 'right';
  let candidate: Side = selected;
  let candidateTime = 0;
  let weight = 0;
  let contact = false;
  const armWeight = { left: 0, right: 0 };
  const grips:Partial<Record<Side,THREE.Vector3>>={};
  const strength={left:0,right:0};
  let lastContacts: Partial<Record<Side, HandContact>> = {};
  let smoothedTarget: THREE.Vector3 | undefined;

  function clearContacts() { lastContacts = {}; }
  function restore() {
    for (const { node, base } of saved) node.quaternion.copy(base);
    saved.length = 0;
  }
  function remember(node: THREE.Object3D) {
    const base = node.quaternion.clone(); saved.push({ node, base }); return base;
  }
  function blend(node: THREE.Object3D, base: THREE.Quaternion, amount: number) {
    node.quaternion.slerpQuaternions(base, node.quaternion.clone(), amount).normalize();
    node.updateWorldMatrix(false, true);
  }

  function solve(side: Side, target: THREE.Vector3, amount: number, gripping=false): { solved: boolean; contact?: HandContact } {
    const upper = nodes.get(side + 'UpperArm'), lower = nodes.get(side + 'LowerArm'), hand = nodes.get(side + 'Hand');
    if (!upper || amount < .0001) return { solved: false };
    if (!lower || !hand) {
      // Partial humanoids still offer a comfortable gesture; missing hands cannot prove contact.
      upper.updateWorldMatrix(true, true);
      const base = remember(upper), parent = upper.parent?.getWorldQuaternion(new THREE.Quaternion()) ?? new THREE.Quaternion();
      const axis = new THREE.Vector3(side === 'left' ? 1 : -1, 0, 0).applyQuaternion(upper.getWorldQuaternion(new THREE.Quaternion()));
      const desired = limitDirection(target.clone().sub(point(upper)).normalize(), axis, Math.PI / 3);
      const rotation = new THREE.Quaternion().setFromUnitVectors(axis, desired);
      upper.quaternion.premultiply(parent.clone().invert().multiply(rotation).multiply(parent));
      blend(upper, base, amount); return { solved: true };
    }
    upper.updateWorldMatrix(true, true);
    const shoulder = point(upper), elbow = point(lower), wrist = point(hand);
    const a = shoulder.distanceTo(elbow), b = elbow.distanceTo(wrist);
    if (a < 1e-5 || b < 1e-5) return { solved: false };
    const direction = target.clone().sub(shoulder).normalize();
    if (direction.lengthSq() < .9) return { solved: false };

    // Indicate distant UI by direction, at a comfortable anatomical reach.
    // Avoid crossing the arm deeply through the torso or reaching behind it.
    const outward = side === 'left' ? 1 : -1;
    const hips = getBone('hips'), head = getBone('head');
    const l = nodes.get('leftUpperArm'), r = nodes.get('rightUpperArm');
    const across = l && r ? point(l).sub(point(r)).normalize() : new THREE.Vector3(1, 0, 0);
    const up = hips && head ? point(head).sub(point(hips)).normalize() : new THREE.Vector3(0, 1, 0);
    const front = across.clone().cross(up).normalize();
    if (front.lengthSq() < .9) front.set(0, 0, 1);
    if (front.z < 0) front.negate();
    up.copy(front.clone().cross(across).normalize());
    if (!contact) direction.copy(across.clone().multiplyScalar(outward * Math.max(-.18, outward * direction.dot(across)))
      .addScaledVector(up, THREE.MathUtils.clamp(direction.dot(up), -.8, .85))
      .addScaledVector(front, Math.max(.15, direction.dot(front))).normalize());
    const minimum = Math.sqrt(a * a + b * b + 2 * a * b * Math.cos(maximumFlex));
    const maximum = Math.sqrt(a * a + b * b + 2 * a * b * Math.cos(minimumFlex));
    const reach = THREE.MathUtils.clamp(contact ? shoulder.distanceTo(target) : (a + b) * .86, minimum, maximum);
    const destination = shoulder.clone().addScaledVector(direction, reach);

    // Body-relative downward pole remains stable through sitting and reclining.
    const pole = up.clone().negate().addScaledVector(across, outward * .25).addScaledVector(front, .35);
    pole.addScaledVector(direction, -pole.dot(direction));
    if (pole.lengthSq() < 1e-5) pole.set(0, 0, 1).addScaledVector(direction, -direction.z);
    if (pole.lengthSq() < 1e-5) pole.set(1, 0, 0).addScaledVector(direction, -direction.x);
    pole.normalize();
    const along = (a * a - b * b + reach * reach) / (2 * reach);
    const height = Math.sqrt(Math.max(0, a * a - along * along));
    const elbowTarget = shoulder.clone().addScaledVector(direction, along).addScaledVector(pole, height);
    const upperBase = remember(upper), lowerBase = remember(lower), handBase = remember(hand);
    aim(upper, lower, elbowTarget);
    aim(lower, hand, destination);

    // The index aims toward the exact far target; optional fingers never gate the arm.
    const index = nodes.get(side + 'IndexProximal');
    if (index && !contact) {
      const wristDirection = limitDirection(target.clone().sub(point(hand)).normalize(), point(hand).sub(point(lower)).normalize(), THREE.MathUtils.degToRad(65));
      aim(hand, index, point(hand).add(wristDirection));
    }
    blend(upper, upperBase, amount);
    blend(lower, lowerBase, amount);
    blend(hand, handBase, amount);
    upper.updateWorldMatrix(true, true);
    const armLength = a + b;
    const error = point(hand).distanceTo(target);
    const ratio = armLength > 1e-5 ? error / armLength : Infinity;
    const measured: HandContact = {
      side,
      error,
      armLength,
      ratio,
      inContact: Number.isFinite(ratio) && ratio <= CONTACT_TOLERANCE,
    };
    if (!contact || gripping) for (const finger of ['Index', 'Middle', 'Ring', 'Little']) for (const joint of ['Proximal', 'Intermediate', 'Distal']) {
      const node = nodes.get(side + finger + joint); if (!node) continue;
      const base = remember(node);
      // Normalized finger axes extend outwards along X. Keep the index nearly straight.
      const curl = gripping ? (joint==='Proximal'?.65:.85) : finger === 'Index' ? .025 : joint === 'Proximal' ? .45 : .65;
      node.quaternion.multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, outward), -curl));
      blend(node, base, amount);
    }
    return { solved: true, contact: measured };
  }

  return {
    restore,
    contacts(): Partial<Record<Side, HandContact>> {
      return {
        ...(lastContacts.left ? { left: { ...lastContacts.left } } : {}),
        ...(lastContacts.right ? { right: { ...lastContacts.right } } : {}),
      };
    },
    canReach(side: Side, target: THREE.Vector3): boolean {
      const upper = nodes.get(side + 'UpperArm'), lower = nodes.get(side + 'LowerArm'), hand = nodes.get(side + 'Hand');
      if (!upper || !lower || !hand || !target.toArray().every(Number.isFinite)) return false;
      upper.updateWorldMatrix(true, true);
      const shoulder = point(upper), elbow = point(lower), wrist = point(hand);
      const a = shoulder.distanceTo(elbow), b = elbow.distanceTo(wrist);
      if (a < 1e-5 || b < 1e-5) return false;
      const minimum = Math.sqrt(a * a + b * b + 2 * a * b * Math.cos(maximumFlex));
      const maximum = Math.sqrt(a * a + b * b + 2 * a * b * Math.cos(minimumFlex));
      const distance = shoulder.distanceTo(target);
      const clampError = distance < minimum ? minimum - distance : distance > maximum ? distance - maximum : 0;
      return clampError / (a + b) <= CONTACT_TOLERANCE;
    },
    // Latch each hand independently. Move an anchor without restarting the blend.
    grip(points:Partial<Record<Side,THREE.Vector3>>,delta:number,amount=1){
      weight=0;smoothedTarget=undefined;contact=true;clearContacts();
      const fade=1-Math.exp(-Math.min(.05,Math.max(0,delta))*16);
      let held=0;
      for(const side of sides){
        const p=points[side];
        const valid=Boolean(p && p.toArray().every(Number.isFinite));
        if(valid)grips[side]=p!.clone();
        strength[side]+=((valid?THREE.MathUtils.clamp(amount,0,1):0)-strength[side])*fade;
        const pin=grips[side];
        if(!pin||strength[side]<.001){delete grips[side];continue;}
        const result=solve(side,pin,strength[side],true);
        if(result.solved)held++;
        if(valid && result.contact)lastContacts[side]=result.contact;
      }
      return held;
    },
    reset() { restore(); clearContacts(); delete grips.left;delete grips.right;strength.left=strength.right=0; weight = 0; armWeight.left = armWeight.right = 0; smoothedTarget = undefined; candidateTime = 0; },
    update(target: THREE.Vector3 | null, delta: number, options: { reducedMotion?: boolean; pose?: string; contact?: boolean } = {}) {
      clearContacts();
      if(grips.left||grips.right){
        if(!target&&!options.reducedMotion){
          this.grip({},delta,0);
          return {supported:false,side:selected,weight:0,target:null};
        }
        delete grips.left;delete grips.right;strength.left=strength.right=0;
      }
      const dt = Number.isFinite(delta) ? THREE.MathUtils.clamp(delta, 0, .05) : 0;
      const valid = target && target.toArray().every(Number.isFinite) && !options.reducedMotion;
      if (options.reducedMotion || (valid && contact !== Boolean(options.contact))) {
        weight = armWeight.left = armWeight.right = candidateTime = 0;
        smoothedTarget = undefined;
      }
      if (valid) contact = Boolean(options.contact);
      const fade = 1 - Math.exp(-dt * 10);
      weight = THREE.MathUtils.lerp(weight, valid ? 1 : 0, fade);
      if (valid) {
        if (!smoothedTarget || contact) smoothedTarget = target.clone();
        else smoothedTarget.lerp(target, 1 - Math.exp(-dt * 8));
        const left = nodes.get('leftUpperArm'), right = nodes.get('rightUpperArm');
        if (contact) selected = 'right';
        else if (left && right) {
          const l = point(left), r = point(right), middle = l.clone().add(r).multiplyScalar(.5);
          const horizontal = l.clone().sub(r).normalize();
          const offset = smoothedTarget.clone().sub(middle).dot(horizontal);
          const threshold = l.distanceTo(r) * .3;
          let next = offset > threshold ? 'left' as const : offset < -threshold ? 'right' as const : selected;
          // Retain the supporting arm in the app's seated/reclined clips.
          if (options.pose?.includes('PET_SIT_06')) next = 'left';
          else if (options.pose?.includes('PET_SIT_05')) next = 'right';
          if (candidate !== next) { candidate = next; candidateTime = 0; }
          candidateTime += dt;
          if (candidateTime >= .25) selected = candidate;
        } else if (left) selected = 'left';
      }
      for (const side of sides) armWeight[side] = THREE.MathUtils.lerp(armWeight[side], side === selected ? 1 : 0, fade);
      let supported = false;
      if (smoothedTarget && weight > .0001) {
        const torso = getBone('upperChest') ?? getBone('chest'), hips = getBone('hips'), head = getBone('head');
        const left = nodes.get('leftUpperArm'), right = nodes.get('rightUpperArm');
        if (!contact && torso && hips && head && left && right) {
          const across = point(left).sub(point(right)).normalize(), up = point(head).sub(point(hips)).normalize();
          const direction = smoothedTarget.clone().sub(point(torso)).normalize();
          const maximum = options.pose?.includes('sitting') || options.pose?.includes('lying') ? .025 : .1;
          const angle = THREE.MathUtils.clamp(direction.dot(across), -maximum, maximum) * weight;
          const base = remember(torso), parent = torso.parent?.getWorldQuaternion(new THREE.Quaternion()) ?? new THREE.Quaternion();
          const turn = new THREE.Quaternion().setFromAxisAngle(up, angle);
          torso.quaternion.premultiply(parent.clone().invert().multiply(turn).multiply(parent));
          torso.updateWorldMatrix(false, true);
        }
        for (const side of sides) {
          const result = solve(side, smoothedTarget, weight * armWeight[side]);
          supported = result.solved || supported;
          if (valid && contact && side === selected && result.contact) lastContacts[side] = result.contact;
        }
      }
      if (!valid && weight < .0001) smoothedTarget = undefined;
      return { supported, side: selected, weight, target: smoothedTarget?.clone() ?? null };
    },
  };
}
