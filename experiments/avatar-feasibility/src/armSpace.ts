import * as THREE from 'three';

/** A part of the body an arm must go round: a capsule from `a` to `b`. */
export interface Volume { a: THREE.Vector3; b: THREE.Vector3; r: number }
type Bone = (name: string) => THREE.Object3D | null | undefined;

const at = (node: THREE.Object3D) => node.getWorldPosition(new THREE.Vector3());
/** Standing height from the length of the trunk, so proportions follow any model. */
const TRUNK = .37;

/** Head and trunk as they are posed now, or nothing for a rig without them. `height` is the body's height in world units. */
export function bodyVolumes(bone: Bone): { volumes: Volume[]; height: number } {
  const hips = bone('hips'), head = bone('head'), chest = bone('upperChest') ?? bone('chest');
  if (!hips || !head) return { volumes: [], height: 0 };
  const low = at(hips), jaw = at(head), height = low.distanceTo(jaw) / TRUNK;
  const neck = bone('neck'), base = neck ? at(neck) : low.clone().lerp(jaw, .85);
  const up = jaw.clone().sub(base); if (up.lengthSq() < 1e-10) up.copy(jaw).sub(low); up.normalize();
  const top = chest ? at(chest) : low.clone().lerp(jaw, .7);
  return { height, volumes: [
    { a: jaw.clone().addScaledVector(up, .055 * height), b: jaw.clone().addScaledVector(up, .095 * height), r: .078 * height },
    { a: low, b: top, r: .06 * height },
    { a: top, b: base, r: .045 * height },
  ] };
}

const segment = new THREE.Line3(), onSegment = new THREE.Vector3(), probe = new THREE.Vector3();
/** How far inside `volumes`, widened by `room`, the line from `p` to `q` goes. */
export function intrusion(p: THREE.Vector3, q: THREE.Vector3, volumes: Volume[], room: number) {
  let worst = 0;
  for (const { a, b, r } of volumes) {
    segment.set(a, b);
    for (let i = 0; i <= 5; i++) {
      probe.copy(p).lerp(q, i / 5);
      segment.closestPointToPoint(probe, true, onSegment);
      worst = Math.max(worst, r + room - probe.distanceTo(onSegment));
    }
  }
  return worst;
}

const turned = (angle: number) => Math.atan2(Math.sin(angle), Math.cos(angle));
/**
 * Turn the elbow about the line from shoulder to wrist until the arm goes round the
 * body, staying as near to `pole` as it can. Returns the angle; `before` is last
 * frame's, which wins ties so the elbow does not chatter between two ways round.
 */
export function elbowAngle(arm: { shoulder: THREE.Vector3; wrist: THREE.Vector3; axis: THREE.Vector3; pole: THREE.Vector3; along: number; out: number }, volumes: Volume[], room: number, before = 0) {
  if (!volumes.length || arm.out < 1e-6) return 0;
  const side = arm.axis.clone().cross(arm.pole), elbow = new THREE.Vector3();
  let best = 0, least = Infinity;
  for (let step = -9; step <= 9; step++) {
    const angle = step * Math.PI / 15;
    elbow.copy(arm.shoulder).addScaledVector(arm.axis, arm.along).addScaledVector(arm.pole, Math.cos(angle) * arm.out).addScaledVector(side, Math.sin(angle) * arm.out);
    // The upper arm starts inside the shoulder: only its lower half counts.
    const deep = intrusion(arm.shoulder.clone().lerp(elbow, .55), elbow, volumes, room) + 1.5 * intrusion(elbow, elbow.clone().lerp(arm.wrist, .92), volumes, room);
    const cost = deep / (arm.along + arm.out) * 30 + angle * angle * .35 + turned(angle - before) ** 2 * .15;
    if (cost < least) { least = cost; best = angle; }
  }
  return best;
}

/** Which way the elbow points now, square to the line from shoulder to wrist. */
export interface Elbow { axis: THREE.Vector3; pole: THREE.Vector3 }
export const newElbow = (): Elbow => ({ axis: new THREE.Vector3(), pole: new THREE.Vector3() });
const carry = new THREE.Quaternion();
/**
 * Bring the elbow towards where it wants to be, clear of the body. It is carried
 * along with the arm and swings round at a limited speed, so it never flips from
 * one side to the other, even as the arm passes straight through its own pole.
 */
export function swingElbow(elbow: Elbow, arm: Parameters<typeof elbowAngle>[0], volumes: Volume[], room: number, rate: number, dt: number) {
  const { axis, pole } = arm;
  if (elbow.axis.lengthSq() < .5) elbow.pole.copy(pole);
  else elbow.pole.applyQuaternion(carry.setFromUnitVectors(elbow.axis, axis));
  elbow.axis.copy(axis);
  elbow.pole.addScaledVector(axis, -elbow.pole.dot(axis));
  if (elbow.pole.lengthSq() < 1e-8) elbow.pole.copy(pole);
  elbow.pole.normalize();
  const now = Math.atan2(axis.dot(probe.copy(pole).cross(elbow.pole)), pole.dot(elbow.pole));
  const way = turned(elbowAngle(arm, volumes, room, now) - now);
  return elbow.pole.applyAxisAngle(axis, THREE.MathUtils.clamp(way * (1 - Math.exp(-dt * rate)), -9 * dt, 9 * dt)).normalize();
}

/**
 * The next place to head for on the way from `from` to `to`, both measured from the
 * shoulder: round it at most `most` radians at a time, and by way of the front when it
 * is a long way round. A hand never cuts through its own shoulder.
 */
export function roundTo(from: THREE.Vector3, to: THREE.Vector3, front: THREE.Vector3, most = .9) {
  const angle = from.angleTo(to);
  if (!(angle > most)) return to.clone();
  const way = to.clone().normalize().addScaledVector(front, .9 * (angle / Math.PI) ** 2).normalize();
  const hinge = from.clone().cross(way);
  if (hinge.lengthSq() < 1e-10) hinge.copy(from).cross(front);
  if (hinge.lengthSq() < 1e-10) return to.clone();
  const step = Math.min(most, from.angleTo(way));
  return from.clone().normalize().applyAxisAngle(hinge.normalize(), step).multiplyScalar(THREE.MathUtils.lerp(from.length(), to.length(), step / angle));
}

/** Move a wrist that would end up inside the body out of it, by the shortest way or round to the `front`. */
export function clearOf(point: THREE.Vector3, volumes: Volume[], room: number, front?: THREE.Vector3) {
  for (let pass = 0; pass < 2; pass++) for (const { a, b, r } of volumes) {
    segment.set(a, b).closestPointToPoint(point, true, onSegment);
    const away = point.clone().sub(onSegment), gap = away.length();
    if (gap >= r + room) continue;
    if (gap < 1e-6) away.copy(front ?? new THREE.Vector3(0, 0, 1)); else away.divideScalar(gap);
    if (front) away.addScaledVector(front, .6).normalize();
    // Far enough along that way to reach the surface.
    const from = point.clone().sub(onSegment), along = from.dot(away);
    point.addScaledVector(away, -along + Math.sqrt(Math.max(0, along * along - from.lengthSq() + (r + room) ** 2)));
  }
  return point;
}

/** Keep `direction` within `most` radians of `axis`. */
export function within(direction: THREE.Vector3, axis: THREE.Vector3, most: number) {
  const angle = axis.angleTo(direction);
  if (angle <= most) return direction;
  const hinge = axis.clone().cross(direction);
  if (hinge.lengthSq() < 1e-10) return direction.copy(axis);
  return direction.copy(axis).applyAxisAngle(hinge.normalize(), most);
}

/**
 * How far the body should turn to put something `flat` (its direction along the
 * ground, from the shoulder: x to the body's left, z in front) where the arm on
 * `side` can reach it without crossing the chest or going behind the back.
 */
export function turnToReach(side: 'left' | 'right', flat: { x: number; z: number }, most: number) {
  if (Math.hypot(flat.x, flat.z) < 1e-5) return 0;
  // Positive is out to the arm's own side.
  const sign = side === 'left' ? 1 : -1, outward = Math.atan2(sign * flat.x, flat.z);
  const INNER = -.5, OUTER = 1.2;
  const over = outward < INNER ? outward - INNER : outward > OUTER ? outward - OUTER : 0;
  return sign * THREE.MathUtils.clamp(over, -most, most);
}
