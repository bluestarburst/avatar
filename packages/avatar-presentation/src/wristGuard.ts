import * as THREE from 'three';

const rad = THREE.MathUtils.degToRad;
const x = new THREE.Vector3(1, 0, 0);

/**
 * Last pass on normalized hands, after the clip, script and pointing rig.
 * Both VRM versions extend the arms along opposite signs of local X.
 * Limit bend independently of forearm roll. A quaternion and its negative
 * must choose the same path, including when roll crosses a half turn.
 */
export function createWristGuard() {
  const last = new THREE.Quaternion(), parent = new THREE.Quaternion();
  const correction = new THREE.Quaternion(), neutral = new THREE.Quaternion();
  const swing = new THREE.Quaternion(), twist = new THREE.Quaternion();
  const direction = new THREE.Vector3();
  let roll = 0, live = false;
  return (hand: THREE.Object3D, dt: number, remember: (bone: THREE.Object3D) => void) => {
    const q = hand.quaternion;
    direction.copy(x).applyQuaternion(q);
    swing.setFromUnitVectors(x, direction);
    twist.copy(swing).invert().multiply(q);
    let angle = 2 * Math.atan2(twist.x, twist.w);
    angle += 2 * Math.PI * Math.round((roll - angle) / (2 * Math.PI));
    // Release the old branch once the requested roll is back in easy reach.
    if (Math.abs(angle) > rad(230)) angle -= Math.sign(angle) * 2 * Math.PI;
    const step = rad(600) * Math.min(.05, Math.max(0, dt));
    roll = THREE.MathUtils.clamp(angle, -rad(100), rad(100));
    const bend = 2 * Math.acos(Math.min(1, Math.abs(swing.w)));
    if (bend > rad(55)) swing.slerp(neutral, 1 - rad(55) / bend);
    swing.multiply(twist.setFromAxisAngle(x, roll));
    // A changing elbow pole can spin the parent without moving the wrist.
    // Follow in world space, then keep the hand inside the forearm cone.
    if (hand.parent) hand.parent.getWorldQuaternion(parent);
    if (live) {
      swing.premultiply(parent);
      last.rotateTowards(swing, step);
      swing.copy(parent).invert().multiply(last);
      direction.copy(x).applyQuaternion(swing);
      const excess = direction.angleTo(x) - rad(55);
      if (excess > 0) {
        correction.setFromUnitVectors(direction, x).slerp(neutral, 1 - excess / (excess + rad(55)));
        swing.premultiply(correction);
      }
    }
    last.copy(parent).multiply(swing);
    live = true;
    // Pronation belongs along the forearm. Rotate around the actual link
    // and counter-rotate the hand, preserving both contact and palm normal.
    if (hand.parent && hand.position.lengthSq() > 1e-10) {
      const axis = direction.copy(hand.position).normalize();
      const axial = swing.x * axis.x + swing.y * axis.y + swing.z * axis.z;
      const residual = 2 * Math.atan2(axial, swing.w);
      if (Math.abs(axial) > 1e-6) {
        remember(hand.parent);
        correction.setFromAxisAngle(axis, residual);
        hand.parent.quaternion.multiply(correction);
        swing.premultiply(correction.invert());
      }
    }
    if (Math.abs(q.dot(swing)) < 1 - 1e-10) {
      remember(hand);
      q.copy(swing);
    }
  };
}
