import { Object3D, Quaternion, Vector3 } from 'three';

const position = (node: Object3D) => node.getWorldPosition(new Vector3());
const rotation = (node: Object3D) => node.getWorldQuaternion(new Quaternion());

const ramp = (x: number) => { const t = Math.min(1, Math.max(0, x)); return t*t*(3-2*t); };

// Rotate an animated segment in world space, retaining its twist.
function aim(node: Object3D, child: Object3D, target: Vector3) {
  const origin = position(node);
  const delta = new Quaternion().setFromUnitVectors(
    position(child).sub(origin).normalize(), target.clone().sub(origin).normalize());
  node.quaternion.copy(rotation(node.parent!).invert().multiply(delta).multiply(rotation(node)));
}

/** Capture ankle contacts once in the model's neutral stance, before the mixer runs. */
export function createStance(pivot: Object3D, root: Object3D,
  bone: (name: string) => Object3D | null, remember: (node: Object3D) => void) {
  const legs: Array<{ thigh: Object3D; shin: Object3D; foot: Object3D; rest: Vector3; flat: Quaternion }> = [];
  for (const side of ['left','right']) {
    const thigh = bone(side+'UpperLeg'), shin = bone(side+'LowerLeg'), foot = bone(side+'Foot');
    if (!thigh?.parent || !shin?.parent || !foot?.parent) return;
    const a = position(thigh).distanceTo(position(shin));
    const b = position(shin).distanceTo(position(foot));
    if (Math.min(a,b) < 1e-6) return;
    legs.push({thigh, shin, foot, rest: pivot.worldToLocal(position(foot)), flat: rotation(foot)});
  }
  /** `amount` blends from the clip's own feet to feet held in place. */
  return (amount = 1) => {
    // Scale and translate with the stage, but let the body rotate above the soles.
    const shift = new Vector3();
    const pins = legs.map(leg => {
      const {thigh, shin, foot, rest} = leg;
      const target = rest.clone().multiply(pivot.scale).add(pivot.position);
      const ankle = position(foot), knee = position(shin), hip = position(thigh);
      shift.addScaledVector(target.clone().sub(ankle), .5);
      return {...leg, target, hip, a: hip.distanceTo(knee), b: knee.distanceTo(ankle)};
    });
    // Transfer the common ankle excursion to the pelvis. Lower it just enough
    // for the longer reach, allowing the other knee to absorb the difference.
    shift.y = 0;
    // Feet it can barely reach any more are let go, not dropped.
    let hold = amount;
    for (const {hip,target,a,b} of pins) {
      const d = hip.clone().add(shift).sub(target);
      const reach = (a+b)**2 - d.x*d.x - d.z*d.z;
      if (reach <= 0 || d.y <= Math.abs(a-b)) return;
      hold *= ramp(reach/(a+b)**2/.5) * ramp((d.y-Math.abs(a-b))/(.4*(a+b)));
      shift.y += Math.min(0, Math.sqrt(reach) - d.y);
    }
    root.position.add(pivot.worldToLocal(position(pivot).add(shift.multiplyScalar(hold))));
    const forward = new Vector3(0,0,1).applyQuaternion(pivot.quaternion);
    for (const {thigh,shin,foot,target,flat,a,b} of pins) {
      remember(thigh); remember(shin); remember(foot);
      const free = [thigh, shin, foot].map(node => node.quaternion.clone());
      const hip = position(thigh), axis = target.clone().sub(hip);
      const length = axis.length();
      axis.normalize();
      const along = (a*a - b*b + length*length)/(2*length);
      const bend = forward.clone().addScaledVector(axis,-forward.dot(axis)).normalize();
      const knee = hip.addScaledVector(axis,along).addScaledVector(bend,Math.sqrt(Math.max(0,a*a-along*along)));
      aim(thigh,shin,knee);
      aim(shin,foot,target);
      foot.quaternion.copy(rotation(foot.parent!).invert().multiply(flat));
      if (hold < .999) [thigh, shin, foot].forEach((node, i) => node.quaternion.copy(free[i].slerp(node.quaternion, hold)));
    }
  };
}
