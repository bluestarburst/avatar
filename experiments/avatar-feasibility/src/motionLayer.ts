import * as THREE from 'three';
import type { VRM, VRMHumanBoneName } from '@pixiv/three-vrm';
import { airborne, mirrorMotion, normalizeMotion, sampleMotionScript, type HandTarget, type RootPose } from './motionScript.mjs';
import { DRIVE_LIBRARY, MOTION_LIBRARY, TRAVEL_LIBRARY } from './motionLibrary.mjs';
import { createMotionProp, type MotionProp, type PropFrame } from './motionProps.js';

export type MotionScript = ReturnType<typeof normalizeMotion>;
type Source = 'activity' | 'request' | 'travel' | 'drive';
interface Playing { clock?: number; offset:number; motion: MotionScript; start: number; seconds: number; source: Source }

const BUILTIN = new Map<string, MotionScript>(MOTION_LIBRARY.map(motion => [motion.name, normalizeMotion(motion)]));
export function builtinMotion(name: string): MotionScript | undefined { return BUILTIN.get(name); }

// Native movement is authored travelling to the viewer's right.
const TRAVEL = new Map(TRAVEL_LIBRARY.map(motion => {
  const right = normalizeMotion(motion);
  return [motion.name, { right, left: mirrorMotion(right) }];
}));
export function travelMotion(name: string, facing: number) { return TRAVEL.get(name)?.[facing < 0 ? 'left' : 'right']; }
// Two of each, so doing the same thing twice starts it over.
const DRIVE = new Map(DRIVE_LIBRARY.map(motion => [motion.name, [0, 1].map(() => {
  const right = normalizeMotion(motion);
  return { right, left: mirrorMotion(right) };
})]));
/** Work on something `facing` her: 1 is the viewer's right. */
export function driveMotion(name: string, facing: number, serial = 0) { return DRIVE.get(name)?.[serial % 2][facing < 0 ? 'left' : 'right']; }
/** A way to fly there, never the same one twice running. */
export function createTravel(random = Math.random) {
  let last = '';
  return (facing: number) => {
    const names = [...TRAVEL.keys()].filter(name => name !== last && name !== 'travel-hop' && name !== 'travel-dash');
    last = names[Math.min(names.length - 1, Math.floor(random() * names.length))];
    return travelMotion(last, facing);
  };
}

const FINGERS = ['Index', 'Middle', 'Ring', 'Little'] as const;
const SEGMENTS: Array<[string, number]> = [['Proximal', 70], ['Intermediate', 90], ['Distal', 60]];
const deg = THREE.MathUtils.degToRad;
const euler = new THREE.Euler(), target = new THREE.Quaternion(), identity = new THREE.Quaternion(), parentRotation = new THREE.Quaternion(), swing = new THREE.Quaternion();
const from = new THREE.Vector3(), to = new THREE.Vector3(), scratch = new THREE.Vector3();

/**
 * Plays motion scripts over the base clip. Runs after locomotion and liveliness
 * and before pointing and gaze; every bone it touches is restored next frame
 * through `remember`.
 */
export function createMotionLayer(options: { vrm: VRM; pivot: THREE.Group; scene: THREE.Scene; modelHeight: number; floorLocal: number; remember(node: THREE.Object3D): void; viewer?(): THREE.Vector3; surface?(kind: 'ledge' | 'cursor' | 'target', near: THREE.Vector3): THREE.Vector3 | null }) {
  const { vrm, pivot, scene, modelHeight, floorLocal, remember } = options;
  const flip = vrm.meta.metaVersion === '0';
  let current: Playing | null = null, next: Playing | null = null, weight = 0, stopping = false;
  let turned: { pitch: number; roll: number } | null = null, depth = false;
  let props: Array<{ prop: MotionProp; index: number }> = [];
  const node = (name: string) => vrm.humanoid.getNormalizedBoneNode(name as VRMHumanBoneName);
  const world = (name: string, out = new THREE.Vector3()) => { const n = node(name); return n ? n.getWorldPosition(out) : null; };

  /**
   * Body bones turn by `angles` on top of whatever pose the clip holds, so a
   * motion reads the same seated, standing or mid-walk. Finger shapes are
   * absolute: a fist is a fist whatever the clip did with the hand.
   */
  function setRotation(name: string, angles: number[], w: number, absolute = false) {
    const n = node(name); if (!n || w <= 1e-3) return;
    remember(n);
    euler.set(deg(angles[0]), deg(angles[1]), deg(angles[2]), 'XYZ');
    target.setFromEuler(euler);
    if (flip) { target.x *= -1; target.z *= -1; }
    if (absolute) n.quaternion.slerp(target, w);
    else n.quaternion.multiply(identity.identity().slerp(target, w)).normalize();
  }
  /** Rotate `n` so the direction `a` (world) turns to `b`. */
  function aim(n: THREE.Object3D, a: THREE.Vector3, b: THREE.Vector3) {
    if (a.lengthSq() < 1e-10 || b.lengthSq() < 1e-10) return;
    remember(n);
    swing.setFromUnitVectors(a.normalize(), b.normalize());
    if (n.parent) n.parent.getWorldQuaternion(parentRotation); else parentRotation.identity();
    n.quaternion.premultiply(parentRotation.clone().invert().multiply(swing).multiply(parentRotation)).normalize();
    n.updateMatrixWorld(true);
  }

  /** Move and turn the whole body. Offsets stay on screen axes however it is turned. */
  function applyRoot(root: RootPose, w: number) {
    // Release from the nearest upright, so a finished somersault never unwinds.
    if (stopping && !turned) turned = { pitch: Math.round((root.pitch ?? 0) / 360) * 360, roll: Math.round((root.roll ?? 0) / 360) * 360 };
    pivot.rotation.y += deg(root.yaw ?? 0) * w;
    pivot.rotation.x += deg((root.pitch ?? 0) - (turned?.pitch ?? 0)) * w;
    pivot.rotation.z += deg((root.roll ?? 0) - (turned?.roll ?? 0)) * w;
    scratch.set(root.x ?? 0, root.y ?? 0, root.z ?? 0).multiplyScalar(modelHeight * w);
    vrm.scene.position.add(scratch.applyQuaternion(swing.copy(pivot.quaternion).invert()));
  }
  /** Keep its face to the viewer as far as a neck allows, lying down or upside down. */
  function faceViewer(eye: THREE.Vector3, w: number) {
    for (const [name, share, most] of [['neck', .45, 35], ['head', 1, 45]] as const) {
      const n = node(name); if (!n) continue;
      n.updateWorldMatrix(true, true);
      const front = new THREE.Vector3(0, 0, flip ? -1 : 1).applyQuaternion(n.getWorldQuaternion(new THREE.Quaternion()));
      const wanted = eye.clone().sub(n.getWorldPosition(new THREE.Vector3())).normalize();
      const angle = front.angleTo(wanted);
      if (angle < 1e-3 || angle > Math.PI - .05) continue;
      aim(n, front.clone(), front.clone().applyAxisAngle(new THREE.Vector3().crossVectors(front, wanted).normalize(), Math.min(angle * share, deg(most)) * w));
    }
  }

  function rebuildProps(motion: MotionScript | null) {
    for (const { prop } of props) prop.dispose();
    props = (motion?.props ?? []).map((spec, index) => {
      const prop = createMotionProp(spec.kind, modelHeight, { color: spec.color, text: spec.text });
      prop.object.visible = false; scene.add(prop.object);
      return { prop, index };
    });
  }

  function begin(playing: Playing) { current = playing; stopping = false; turned = null; depth = airborne(playing.motion); rebuildProps(playing.motion); }

  return {
    get name() { return current && !stopping ? current.motion.name : null; },
    get request() {
      const active = next ?? (stopping ? null : current);
      return active?.source === 'request' ? active.motion : undefined;
    },
    offset(name:string, elapsed:number){
      return current?.motion.name===name ? current.offset+elapsed-current.start : 0;
    },
    get occupied(){return weight>.12 && Boolean(current?.motion.props.length);},
    get source() { return current?.source ?? null; },
    /** A motion that keeps it in place (no wandering while it plays). */
    get holding() { return Boolean(current && !stopping && current.motion.hold && weight > .05); },
    get gazeOwned() { return Boolean(current && current.motion.gaze !== 'follow' && weight > .5); },
    /** Off the ground: its feet are not where it stands. */
    get airborne() { return depth && Boolean(current) && weight > .01; },
    /** Hold a motion to the clock of what it illustrates: native movement, or a step of work. */
    scrub(time: number, source: 'travel' | 'drive' = 'travel') { for (const playing of [current, next]) if (playing?.source === source && !playing.motion.loop) playing.clock = time; },
    /** Play `motion` (null stops). Repeating the same motion and source keeps it running. */
    play(motion: MotionScript | null, elapsed: number, source: Source, seconds?: number, offset=0) {
      if (!motion) { if (current && current.source === source) stopping = true; if (next?.source === source) next = null; return; }
      if (current && !stopping && current.motion === motion && current.source === source) return;
      if (next && next.motion === motion && next.source === source) return;
      // A queued clip gets its full playback time after the outgoing fade.
      const playing = { motion, offset, start: elapsed, seconds: seconds ?? Infinity, source };
      // Acts of one job begin where the last left off: no drop back to standing between them.
      if (current && !stopping && source === 'drive' && current.source === 'drive') { next = null; begin(playing); }
      else if (current && weight > .02) { next = playing; stopping = true; } else { next = null; begin(playing); }
    },
    stop() { stopping = true; next = null; },
    apply(elapsed: number, delta: number, plant?: () => void) {
      const result = { yaw: 0, face: {} as Record<string, number>, weight: 0, lens: 0 };
      if (current && !stopping && elapsed - current.start >= current.seconds) stopping = true;
      weight += ((current && !stopping ? 1 : 0) - weight) * (1 - Math.exp(-delta * (depth || next?.source === 'travel' || next?.source === 'drive' ? 16 : 7)));
      if (stopping && weight < .02) {
        weight = 0;
        if (next) { const playing = next; next = null; playing.start = elapsed; begin(playing); }
        else { current = null; stopping = false; rebuildProps(null); }
      }
      if (!current || weight < 1e-3) { plant?.(); return result; }
      const sample = sampleMotionScript(current.motion, current.clock ?? current.offset + elapsed - current.start);
      if (!current.motion.loop && sample.done && !stopping && current.clock === undefined) stopping = true;
      const w = weight * weight * (3 - 2 * weight);
      result.weight = w;
      for (const [name, angles] of Object.entries(sample.bones)) setRotation(name, angles, w);
      applyRoot(sample.root, w);
      result.yaw = deg(sample.root.yaw ?? 0) * w;
      result.lens = depth ? w : 0;
      // Resolve support before computing the world-space hand and prop anchors.
      const freeLegs = Object.keys(sample.bones).some(name => /(?:Leg|Foot|Toes)$/.test(name));
      if (!freeLegs && !depth && (sample.root.y === undefined || current.motion === builtinMotion('stretch'))) plant?.();
      for (const [name, value] of Object.entries(sample.face)) result.face[name] = value;

      pivot.updateMatrixWorld(true);
      const quaternion = pivot.getWorldQuaternion(new THREE.Quaternion());
      const up = new THREE.Vector3(0, 1, 0).applyQuaternion(quaternion), forward = new THREE.Vector3(0, 0, 1).applyQuaternion(quaternion), left = new THREE.Vector3(1, 0, 0).applyQuaternion(quaternion);
      const height = modelHeight * pivot.getWorldScale(new THREE.Vector3()).y;
      const floorY = pivot.localToWorld(new THREE.Vector3(0, floorLocal, 0)).y;
      const hips = world('hips') ?? pivot.getWorldPosition(new THREE.Vector3());
      const head = world('head') ?? hips.clone().addScaledVector(up, .35 * height);
      const chest = world('upperChest') ?? world('chest') ?? hips.clone().addScaledVector(up, .17 * height);
      const spine = world('spine') ?? hips.clone().addScaledVector(up, .06 * height);

      const resolve = (side: 'left' | 'right', spec: { at: string | number[]; offset: number[] }) => {
        const out = left.clone().multiplyScalar(side === 'left' ? 1 : -1);
        const shoulder = world(`${side}UpperArm`) ?? chest;
        const p = new THREE.Vector3();
        const add = (base: THREE.Vector3, o: number, u: number, f: number) => p.copy(base).addScaledVector(out, o * height).addScaledVector(up, u * height).addScaledVector(forward, f * height);
        if (Array.isArray(spec.at)) add(hips, spec.at[0], spec.at[1], spec.at[2]);
        else switch (spec.at) {
          case 'belly': add(spine, 0, 0, .11); break;
          case 'chest': add(chest, 0, 0, .11); break;
          case 'front': add(chest, 0, -.06, .24); break;
          case 'lap': add(hips, 0, .02, .14); break;
          case 'chin': add(head, 0, -.005, .065); break;
          case 'mouth': add(head, 0, .03, .075); break;
          case 'eyes': {
            // The head joint is near the jaw. Follow the eye line as the
            // animated head pitches and turns, including on seated clips.
            const l = world('leftEye'), r = world('rightEye');
            if (l && r) add(l.lerp(r, .5), 0, 0, .065);
            else add(head, 0, .04, .1);
            break;
          }
          case 'forehead': add(head, 0, .1, .07); break;
          case 'top': add(head, 0, .16, 0); break;
          case 'ear': add(head, .075, .05, 0); break;
          case 'shoulder': add(shoulder, 0, 0, 0); break;
          case 'hip': add(hips, .12, 0, .02); break;
          case 'side': add(shoulder, .06, -.3, 0); break;
          case 'out': add(shoulder, .38, 0, 0); break;
          case 'up': add(shoulder, .03, .36, 0); break;
          case 'forward': add(shoulder, 0, -.04, .36); break;
          case 'floor': add(shoulder, 0, 0, 0); p.y = floorY + .012 * height; break;
          case 'back': add(hips, .08, 0, -.1); break;
          // Real things on the desktop: the edge it sits on, and the pointer.
          case 'ledge': case 'cursor': case 'target': {
            add(shoulder, .07, 0, 0);
            const found = options.surface?.(spec.at, p.clone());
            if (found) p.copy(found);
            else if (spec.at === 'ledge') add(hips, .14, .02, .06);
            else add(shoulder, 0, -.04, .36);
            break;
          }
          default: add(hips, 0, 0, .08);
        }
        return p.addScaledVector(out, spec.offset[0] * height).addScaledVector(up, spec.offset[1] * height).addScaledVector(forward, spec.offset[2] * height);
      };

      for (const side of ['left', 'right'] as const) {
        const hand = sample.hands[side]; if (!hand) continue;
        const hw = w * hand.weight; if (hw < 1e-3) continue;
        const upper = node(`${side}UpperArm`), lower = node(`${side}LowerArm`), wrist = node(`${side}Hand`);
        if (!upper || !lower || !wrist) continue;
        const goal = resolve(side, hand.from).lerp(resolve(side, hand.to), hand.f);
        const S = upper.getWorldPosition(new THREE.Vector3()), E0 = lower.getWorldPosition(new THREE.Vector3()), H0 = wrist.getWorldPosition(new THREE.Vector3());
        const L1 = S.distanceTo(E0), L2 = E0.distanceTo(H0);
        if (L1 < 1e-5 || L2 < 1e-5) continue;
        // Solve the full pose, then blend local rotations. Moving only the
        // goal leaves the pole fully engaged even at zero weight.
        const baseUpper = upper.quaternion.clone(), baseLower = lower.quaternion.clone();
        const T = goal.clone();
        const axis = T.clone().sub(S); let d = axis.length(); if (d < 1e-8) axis.copy(forward); else axis.normalize();
        // Keep at least a 30 degree opening between forearm and biceps.
        const minReach = Math.sqrt(L1 * L1 + L2 * L2 - 2 * L1 * L2 * Math.cos(deg(30)));
        d = THREE.MathUtils.clamp(d, minReach, (L1 + L2) * .999);
        T.copy(S).addScaledVector(axis, d);
        const a = (L1 * L1 - L2 * L2 + d * d) / (2 * d), r = Math.sqrt(Math.max(0, L1 * L1 - a * a));
        const out = left.clone().multiplyScalar(side === 'left' ? 1 : -1);
        const pole = up.clone().negate().addScaledVector(out, .35).addScaledVector(forward, -.25)
          .lerp(out.clone().addScaledVector(up, -.3), hand.elbowOut);
        pole.addScaledVector(axis, -pole.dot(axis));
        if (pole.lengthSq() < 1e-8) pole.copy(forward).negate().addScaledVector(axis, forward.dot(axis));
        pole.normalize();
        const E = S.clone().addScaledVector(axis, a).addScaledVector(pole, r);
        aim(upper, from.copy(E0).sub(S), to.copy(E).sub(S));
        const E1 = lower.getWorldPosition(new THREE.Vector3()), H1 = wrist.getWorldPosition(new THREE.Vector3());
        aim(lower, from.copy(H1).sub(E1), to.copy(T).sub(E1));
        // A wrist position alone retains the clip's hand twist (a seated
        // support hand can point backwards even when the wrists meet).
        // In normalized T-pose, fingers extend along +/-X and palms face -Y.
        const orient = (spec: HandTarget) => {
          if (!spec.direction) return wrist.quaternion.clone();
          const [x, y, z] = spec.direction;
          const fingers = out.clone().multiplyScalar(x).addScaledVector(up, y).addScaledVector(forward, z);
          fingers.normalize().multiplyScalar((side === 'left' ? 1 : -1) * (flip ? -1 : 1));
          const back = spec.palm === 'up' ? up.clone().negate() : spec.palm === 'down' ? up :
            spec.palm === 'front' ? forward.clone().negate() : spec.palm === 'back' ? forward : out;
          const normal = new THREE.Vector3().crossVectors(fingers, back);
          if (normal.lengthSq() < 1e-8) return wrist.quaternion.clone();
          normal.normalize();
          const basis = new THREE.Matrix4().makeBasis(fingers, normal.clone().cross(fingers), normal);
          return lower.getWorldQuaternion(new THREE.Quaternion()).invert().multiply(new THREE.Quaternion().setFromRotationMatrix(basis));
        };
        if (hand.from.direction || hand.to.direction) {
          remember(wrist);
          wrist.quaternion.slerp(orient(hand.from).slerp(orient(hand.to), hand.f), hw);
        }
        upper.quaternion.slerp(baseUpper, 1 - hw);
        lower.quaternion.slerp(baseLower, 1 - hw);
        if (hand.shaped) {
          const sign = side === 'left' ? -1 : 1;
          FINGERS.forEach((finger, i) => { for (const [segment, angle] of SEGMENTS) setRotation(`${side}${finger}${segment}`, [0, 0, sign * angle * hand.curls[i]], hw, true); });
          const thumb = hand.curls[4];
          for (const segment of ['Proximal', 'Distal']) setRotation(`${side}Thumb${segment}`, [0, -sign * 20 * thumb, sign * 30 * thumb], hw, true);
        }
      }

      if (current.motion.gaze === 'viewer' && options.viewer) faceViewer(options.viewer(), w);

      if (props.length) {
        vrm.scene.updateMatrixWorld(true);
        const frame: PropFrame = {
          left: world('leftHand') ?? hips.clone(), right: world('rightHand') ?? hips.clone(),
          leftForearm: world('leftLowerArm') ?? hips.clone(), rightForearm: world('rightLowerArm') ?? hips.clone(),
          head: world('head') ?? head, chest, hips, up, forward, side: left, height, time: elapsed,
        };
        const scale = pivot.getWorldScale(scratch).x;
        for (const { prop, index } of props) {
          const spec = sample.props[index];
          prop.place(frame, spec.hand, spec.scale * w * scale);
        }
      }
      return result;
    },
    dispose() { rebuildProps(null); current = next = null; },
  };
}
export type MotionLayer = ReturnType<typeof createMotionLayer>;
