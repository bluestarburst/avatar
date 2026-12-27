import * as THREE from 'three';
import type { VRM, VRMHumanBoneName } from '@pixiv/three-vrm';
import { airborne, lingers, lingerTime, mirrorMotion, normalizeMotion, sampleMotionScript, type HandTarget, type RootPose } from './motionScript.mjs';
import { CARRIED, DRIVE_LIBRARY, FLOATING, LINGER, MOTION_LIBRARY, OWN_TIME_LIBRARY, SINKING, TRAVEL_LIBRARY, ACT_LIBRARY } from './motionLibrary.mjs';
import { drifting, follow, followHz, spring, type Spring } from './motionSprings.mjs';
import { bodyVolumes, clearOf, newElbow, roundTo, swingElbow, turnToReach, within, type Elbow } from './armSpace.js';
import { createMotionProp, type MotionProp, type PropFrame } from './motionProps.js';

export type MotionScript = ReturnType<typeof normalizeMotion>;
type Source = 'activity' | 'request' | 'travel' | 'drive';
interface Playing { clock?: number; offset:number; motion: MotionScript; start: number; seconds: number; source: Source }

const BUILTIN = new Map<string, MotionScript>([...MOTION_LIBRARY, ...OWN_TIME_LIBRARY].map(motion => [motion.name, normalizeMotion(motion)]));
export function builtinMotion(name: string): MotionScript | undefined { return BUILTIN.get(name); }

const span = (motion: MotionScript): number[] | undefined => BUILTIN.get(motion.name) === motion ? (LINGER as Record<string, number[]>)[motion.name] : undefined;
/** How long a motion runs when asked for about `seconds`. Lying about in the air can go on; most one-shots cannot. */
export const lasting = (motion: MotionScript, seconds: number) => motion.loop ? seconds : lingers(motion, span(motion), seconds);
const length = ({ motion, seconds }: Playing) => motion.loop ? Infinity : span(motion) && Number.isFinite(seconds) ? Math.max(motion.duration, seconds) : motion.duration;
const ACTS = new Map(ACT_LIBRARY.map(motion => [motion.name, normalizeMotion(motion)]));
/** What she does in a place she went to for it. */
export function actMotion(name: 'close' | 'scold' | 'burst' | 'peek' | 'peek-shy' | 'peek-left' | 'peek-right' | 'peek-left-shy' | 'peek-right-shy') { return ACTS.get(`act-${name}`); }

// Native movement is authored travelling to the viewer's right.
const TRAVEL = new Map(TRAVEL_LIBRARY.map(motion => {
  const right = normalizeMotion(motion);
  return [motion.name, { right, left: mirrorMotion(right) }];
}));
export function travelMotion(name: string, facing: number) { return TRAVEL.get(name)?.[facing < 0 ? 'left' : 'right']; }
const LOOSE = { carried: normalizeMotion(CARRIED), floating: normalizeMotion(FLOATING), sinking: normalizeMotion(SINKING) };
/** What it does with nothing under it: held by the pointer, on the way down, or left in the air. */
export function looseMotion(name: keyof typeof LOOSE) { return LOOSE[name]; }
// Two of each, so doing the same thing twice starts it over.
const DRIVE = new Map(DRIVE_LIBRARY.map(motion => [motion.name, [0, 1].map(() => {
  const right = normalizeMotion(motion);
  return { right, left: mirrorMotion(right) };
})]));
/** Work on something `facing` her: 1 is the viewer's right. */
export function driveMotion(name: string, facing: number, serial = 0) {
  const take = serial % 2 ? name : name + '-skip';
  return (DRIVE.get(take) ?? DRIVE.get(name))?.[serial % 2][facing < 0 ? 'left' : 'right'];
}
/** A way to float there, never the same one twice running. A short way is not worth lying down for. */
export function createTravel(random = Math.random) {
  let last = '';
  return (facing: number, short = false) => {
    if (short) return travelMotion('travel-float', facing);
    const names = ['travel-glide', 'travel-recline', 'travel-float'].filter(name => name !== last);
    last = names[Math.min(names.length - 1, Math.floor(random() * names.length))];
    return travelMotion(last, facing);
  };
}

const FINGERS = ['Index', 'Middle', 'Ring', 'Little'] as const;
const SEGMENTS: Array<[string, number]> = [['Proximal', 70], ['Intermediate', 90], ['Distal', 60]];
const deg = THREE.MathUtils.degToRad;
const euler = new THREE.Euler(), target = new THREE.Quaternion(), identity = new THREE.Quaternion(), parentRotation = new THREE.Quaternion(), swing = new THREE.Quaternion();
const from = new THREE.Vector3(), to = new THREE.Vector3(), scratch = new THREE.Vector3();

const AXES = ['x', 'y', 'z', 'yaw', 'pitch', 'roll'] as const;
const ON_DESKTOP = ['ledge', 'cursor', 'target'];
/** A wrist bends this far from the forearm, in degrees. */
const WRIST = 68;
const near = (v: number, to: number, rate: number, delta: number) => v + (to - v) * (1 - Math.exp(-delta * rate));
/** Where a hand hangs, in body heights from the shoulder. */
const FRONT = new THREE.Vector3(0, 0, 1);
const HANGING = new THREE.Vector3(0, -.3, .03);
interface Arm { cheek: number; live: boolean; w: Spring; at: [Spring, Spring, Spring]; turn: THREE.Quaternion; turned: number; elbow: number; curls: number[]; shaped: number; hz: number; elbowAt: Elbow; away: number; tip: number; touch: number; fingers: THREE.Vector3; push: THREE.Vector3; goal: THREE.Vector3 }
const newArm = (): Arm => ({ cheek: 0, live: false, w: spring(), at: [spring(), spring(), spring()], turn: new THREE.Quaternion(), turned: 0, elbow: 0, curls: [0, 0, 0, 0, 0], shaped: 0, hz: 2, elbowAt: newElbow(), away: 0, tip: 0, touch: 0, fingers: new THREE.Vector3(), push: new THREE.Vector3(), goal: HANGING.clone() });

/**
 * Plays motion scripts over the base clip. The script says where each part should
 * be; springs carry it there (motionSprings.mjs) and keep going from one motion to
 * the next, so nothing returns to rest in between. Runs after locomotion and liveliness
 * and before pointing and gaze; every bone it touches is restored next frame
 * through `remember`.
 */
export function createMotionLayer(options: { vrm: VRM; pivot: THREE.Group; scene: THREE.Scene; modelHeight: number; floorLocal: number; remember(node: THREE.Object3D): void; viewer?(): THREE.Vector3; surface?(kind: 'ledge' | 'cursor' | 'target', near: THREE.Vector3, side?: 'left' | 'right'): THREE.Vector3 | null }) {
  const { vrm, pivot, scene, modelHeight, floorLocal, remember } = options;
  const flip = vrm.meta.metaVersion === '0';
  let current: Playing | null = null, next: Playing | null = null, weight = 0, stopping = false;
  const bones = new Map<string, Spring[]>();
  const root = Object.fromEntries(AXES.map(axis => [axis, spring()])) as Record<typeof AXES[number], Spring>;
  const arms = { left: newArm(), right: newArm() };
  // `afloat` is how much nothing holds it up; `lens` how close the camera comes.
  let depth = false, afloat = 0, lens = 0, facing = 0, shown = 0;
  // `standing` is how much a gesture is made on the ground, `planted` how much its feet hold their place.
  let standing = 0;
  // A spring, so taking hold of the ground never moves her all at once.
  const planted = spring();
  // A new motion of its own starts gently; work and flight keep their clock.
  let pace = 1;
  // Turned this far, in degrees, to have what it touches in front of the arm.
  let toward = 0;
  const speed = new THREE.Vector3();
  let props: Array<{ prop: MotionProp; index: number }> = [];
  const node = (name: string) => vrm.humanoid.getNormalizedBoneNode(name as VRMHumanBoneName);
  const world = (name: string, out = new THREE.Vector3()) => { const n = node(name); return n ? n.getWorldPosition(out) : null; };

  /**
   * Body bones turn by `angles` on top of whatever pose the clip holds, so a
   * motion reads the same seated or standing. Finger shapes are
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
  function applyRoot() {
    pivot.rotation.y += deg(root.yaw.x);
    pivot.rotation.x += deg(root.pitch.x);
    pivot.rotation.z += deg(root.roll.x);
    scratch.set(root.x.x, root.y.x, root.z.x).multiplyScalar(modelHeight);
    vrm.scene.position.add(scratch.applyQuaternion(swing.copy(pivot.quaternion).invert()));
  }
  /** Keep its face to the viewer as far as a neck allows, even lying down. */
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

  /**
   * On the ground the whole body takes part in what the hands do: it leans and
   * twists into a reach ahead of the arm, and its weight is always a little on the move.
   */
  function follows(time: number): Record<string, number[]> {
    const [l, r] = [arms.left, arms.right].map(arm => arm.goal.clone().sub(HANGING).multiplyScalar(THREE.MathUtils.clamp(arm.w.x, 0, 1)));
    const wave = (period: number, phase: number) => Math.sin(2 * Math.PI * time / period - phase);
    const twist = 16 * (r.z - l.z) + 10 * (l.x + r.x), side = 9 * (l.y - r.y) + 8 * (l.x + r.x), bow = 7 * (l.z + r.z) - 5 * (l.y + r.y);
    return {
      hips: [.6 * wave(3.9, 0), 2.6 * wave(6.1, 0) + .3 * twist, 2.3 * wave(5.3, .4) - .25 * side],
      spine: [1.4 * wave(3.9, .7) + .5 * bow, .35 * twist, -2.7 * wave(5.3, .9) + .55 * side],
      chest: [1.4 * wave(3.9, 1.3) + .4 * bow, 2 * wave(6.1, .8) + .45 * twist, 1.5 * wave(5.3, 1.6) + .3 * side],
      head: [2 * wave(3.9, 2) - .5 * bow, 3 * wave(7.7, 0) - .5 * twist, 2.6 * wave(5.3, 2.4) - .3 * side],
    };
  }

  function rebuildProps(motion: MotionScript | null) {
    for (const { prop } of props) prop.dispose();
    props = (motion?.props ?? []).map((spec, index) => {
      const prop = createMotionProp(spec.kind, modelHeight, { color: spec.color, text: spec.text });
      prop.object.visible = false; scene.add(prop.object);
      return { prop, index };
    });
  }

  /** The hand that took over a reach for something on the desktop. */
  let taken: 'left' | 'right' | undefined;
  let pointer: Spring[] | undefined;
  function begin(playing: Playing) { current = playing; stopping = false; taken = undefined; depth = airborne(playing.motion); shown = 0; pace = playing.source === 'activity' || playing.source === 'request' ? .5 : 1; rebuildProps(playing.motion); }
  const lifted = () => Math.max(Math.abs(root.x.x), Math.abs(root.y.x), Math.abs(root.z.x)) > .025 || Math.max(Math.abs(root.pitch.x), Math.abs(root.roll.x)) > 3;
  /** Everything is back where the base clip has it. */
  function settled() {
    const quiet = (s: Spring, most: number) => Math.abs(s.x) < most && Math.abs(s.v) < most * 4;
    return AXES.every((axis, i) => quiet(root[axis], i < 3 ? 1e-3 : .1)) && [...bones.values()].every(b => b.every(s => quiet(s, .1))) &&
      afloat < .01 && [arms.left, arms.right].every(arm => quiet(arm.w, .004));
  }

  return {
    get name() { return current && !stopping ? current.motion.name : null; },
    get request() {
      const active = next ?? (stopping ? null : current);
      return active?.source === 'request' ? active.motion : undefined;
    },
    /** Seconds of a requested motion still to come. */
    remaining(elapsed: number) {
      const active = next ?? (stopping ? null : current);
      if (active?.source !== 'request') return 0;
      const whole = Math.min(active.seconds, length(active));
      return Math.max(.05, active === next ? whole : whole - (elapsed - active.start));
    },
    offset(name:string, elapsed:number){
      return current?.motion.name===name ? current.offset+elapsed-current.start : 0;
    },
    get occupied(){return weight>.12 && Boolean(current?.motion.props.length);},
    get source() { return current?.source ?? null; },
    /** A motion that keeps it in place (no wandering while it plays). */
    get holding() { return Boolean(current && !stopping && current.motion.hold && weight > .05); },
    get gazeOwned() { return Boolean(current && current.motion.gaze !== 'follow' && weight > .5); },
    /** Lying about or flying, rather than just being in the air. */
    get flying() { return depth && Boolean(current) && current?.motion !== LOOSE.floating; },
    /** Off the ground: its feet are not where it stands. */
    get airborne() { return (depth && Boolean(current)) || lifted(); },
    /** Hold a motion to the clock of what it illustrates: native movement, or a step of work. */
    scrub(time: number, source: 'travel' | 'drive' = 'travel') { for (const playing of [current, next]) if (playing?.source === source && !playing.motion.loop) playing.clock = time; },
    /** Play `motion` (null stops). Repeating the same motion and source keeps it running. */
    play(motion: MotionScript | null, elapsed: number, source: Source, seconds?: number, offset=0) {
      if (!motion) { if (current && current.source === source) stopping = true; if (next?.source === source) next = null; return; }
      if (current && !stopping && current.motion === motion && current.source === source) return;
      if (next && next.motion === motion && next.source === source) return;
      // A queued clip gets its full playback time after the outgoing fade.
      const playing = { motion, offset, start: elapsed, seconds: seconds ?? Infinity, source };
      // The body goes straight on into it from wherever it is; only something in its hands is put away first.
      if (current && current.motion.props.length && weight > .02) { next = playing; stopping = true; } else { next = null; begin(playing); }
    },
    stop() { stopping = true; next = null; },
    /** `drift` is how native movement carries it, in body heights a second: right and up. `hovering` is with nothing under it. */
    apply(elapsed: number, delta: number, plant?: (amount: number) => void, drift = { x: 0, y: 0 }, grounded = Boolean(plant), hovering = false) {
      const holdFeet = (on: boolean) => { const held = THREE.MathUtils.clamp(follow(planted, on ? 1 : 0, 1, delta, .98), 0, 1); if (held > .0005) plant?.(held); };
      const result = { yaw: 0, face: {} as Record<string, number>, weight: 0, lens: 0 };
      if (current && !stopping && elapsed - current.start >= current.seconds) stopping = true;
      if (current && !current.motion.loop && !stopping && current.clock === undefined && current.offset + elapsed - current.start >= length(current)) stopping = true;
      weight = near(weight, current && !stopping ? 1 : 0, 7, delta);
      if (stopping && weight < .02) {
        weight = 0;
        if (next) { const playing = next; next = null; playing.start = elapsed; begin(playing); }
        else { current = null; stopping = false; rebuildProps(null); }
      }
      if (!current && settled()) { bones.clear(); for (const axis of AXES) root[axis].x = root[axis].v = 0; arms.left.live = arms.right.live = false; toward = standing = 0; holdFeet(grounded); return result; }
      const playing = current && !stopping ? current : null;
      const sample = current && sampleMotionScript(current.motion, current.clock ?? lingerTime(current.motion, span(current.motion), length(current), current.offset + elapsed - current.start));
      let pose = playing && sample;
      // A thing done with the hands goes on in the air: her legs hang and she bobs as she does with nothing to do.
      const airy = hovering && playing && !depth;
      if (airy && pose) {
        const loose = sampleMotionScript(LOOSE.floating, elapsed % LOOSE.floating.duration), own = pose.root;
        pose = { ...pose, root: { ...loose.root, ...(own.yaw === undefined ? {} : { yaw: own.yaw }) },
          bones: { ...Object.fromEntries(Object.entries(loose.bones).filter(([name]) => /(?:Leg|Foot|Toes)$/.test(name))), ...pose.bones } };
      }
      const w = weight * weight * (3 - 2 * weight);
      result.weight = w;
      afloat = near(afloat, playing && (depth || airy) ? 1 : 0, 2.2, delta);
      lens = near(lens, playing && playing.motion.keys.some(key => key.root?.z) ? 1 : 0, 3.5, delta);
      facing = near(facing, playing?.motion.gaze === 'viewer' ? 1 : 0, 4, delta);
      standing = near(standing, playing && !depth && !playing.motion.hold ? 1 : 0, 3, delta);
      pace = near(pace, 1, 2, delta);
      shown = near(shown, playing ? 1 : 0, 7, delta);

      // How it is moving, along its own axes: limbs, hair and hands stream back from that.
      speed.set(root.x.v + drift.x, root.y.v + drift.y, root.z.v).applyQuaternion(swing.copy(pivot.quaternion).invert());
      const loose = drifting(elapsed, speed.toArray());
      for (const axis of AXES) {
        let goal = (pose?.root[axis] ?? 0) + (loose.root[axis] ?? 0) * afloat;
        if (axis === 'yaw') goal += toward;
        if (axis === 'roll') goal -= THREE.MathUtils.clamp(drift.x * 14, -20, 20) * afloat;
        // The short way round.
        if (axis === 'yaw') goal += 360 * Math.round((root.yaw.x - goal) / 360);
        follow(root[axis], goal, followHz(axis, pose?.spans[axis]) * pace, delta);
      }
      const body = follows(elapsed);
      const moved = new Set([...bones.keys(), ...Object.keys(pose?.bones ?? {}), ...(afloat > .01 ? Object.keys(loose.bones) : []), ...(standing > .01 ? Object.keys(body) : [])]);
      for (const name of moved) {
        let channel = bones.get(name); if (!channel) bones.set(name, channel = [spring(), spring(), spring()]);
        const wanted = pose?.bones[name] ?? [0, 0, 0], own = loose.bones[name], hz = followHz(name, pose?.spans[name]) * pace;
        channel.forEach((s, i) => {
          let goal = wanted[i] + (own?.[i] ?? 0) * afloat + (body[name]?.[i] ?? 0) * standing;
          // Dangling never bends a knee the wrong way.
          if (i === 0 && name.endsWith('LowerLeg')) goal = Math.max(goal, Math.min(0, wanted[0]));
          follow(s, goal, hz, delta);
        });
        setRotation(name, channel.map(s => s.x), 1);
      }
      applyRoot();
      result.yaw = deg(root.yaw.x);
      result.lens = lens < .002 ? 0 : lens;
      // Resolve support before computing the world-space hand and prop anchors.
      const freeLegs = [...bones].some(([name, channel]) => /(?:Leg|Foot|Toes)$/.test(name) && channel.some(s => Math.abs(s.x) > 1.5));
      if (!freeLegs && !lifted() && (!depth || !playing) && (pose?.root.y === undefined || playing?.motion === builtinMotion('stretch')) && grounded) holdFeet(true); else holdFeet(false);
      for (const [name, value] of Object.entries(sample?.face ?? {})) result.face[name] = value;

      pivot.updateMatrixWorld(true);
      const quaternion = pivot.getWorldQuaternion(new THREE.Quaternion());
      const up = new THREE.Vector3(0, 1, 0).applyQuaternion(quaternion), forward = new THREE.Vector3(0, 0, 1).applyQuaternion(quaternion), left = new THREE.Vector3(1, 0, 0).applyQuaternion(quaternion);
      const height = modelHeight * pivot.getWorldScale(new THREE.Vector3()).y;
      const floorY = pivot.localToWorld(new THREE.Vector3(0, floorLocal, 0)).y;
      const hips = world('hips') ?? pivot.getWorldPosition(new THREE.Vector3());
      // Resolve face contacts after the neck has turned toward the viewer.
      if (facing > .01 && options.viewer) faceViewer(options.viewer(), facing);
      const headRotation = node('head')?.getWorldQuaternion(new THREE.Quaternion()) ?? quaternion;
      const face = (v: THREE.Vector3) => {
        if (flip) { v.x *= -1; v.z *= -1; }
        return v.applyQuaternion(headRotation);
      };
      const head = world('head') ?? hips.clone().addScaledVector(up, .35 * height);
      const chest = world('upperChest') ?? world('chest') ?? hips.clone().addScaledVector(up, .17 * height);
      const spine = world('spine') ?? hips.clone().addScaledVector(up, .06 * height);

      // An arm trails a quick mouse; it does not flick with it.
      const live = options.surface?.('cursor', chest.clone().addScaledVector(up, .08 * height));
      if (!live) pointer = undefined;
      else { pointer ??= live.toArray().map(v => { const s = spring(); s.x = v; return s; }); live.toArray().forEach((v, i) => follow(pointer![i], v, 1.4, delta)); }
      const trailing = pointer && new THREE.Vector3(pointer[0].x, pointer[1].x, pointer[2].x);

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
          case 'cheek': {
            const sign = side === 'left' ? 1 : -1;
            return p.copy(head).addScaledVector(face(new THREE.Vector3(sign * (.038 + spec.offset[0]), -.072 + spec.offset[1], .072 + spec.offset[2])), height);
          }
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
          case 'back': add(hips, .06, .015, -.135); break;
          // Real things on the desktop: the edge it sits on, and the pointer.
          case 'ledge': case 'cursor': case 'target': {
            add(shoulder, .07, 0, 0);
            const found = spec.at === 'cursor' ? trailing : options.surface?.(spec.at, p.clone(), side);
            if (found) p.copy(found);
            else if (spec.at === 'ledge') add(hips, .14, .02, .06);
            else add(shoulder, 0, -.04, .36);
            break;
          }
          default: add(hips, 0, 0, .08);
        }
        return p.addScaledVector(out, spec.offset[0] * height).addScaledVector(up, spec.offset[1] * height).addScaledVector(forward, spec.offset[2] * height);
      };

      const inner = quaternion.clone().invert();
      const { volumes } = bodyVolumes(node);
      // One hand reaching for something on the desktop: whichever is on that side, as a person would.
      // Computer-use motions are mirrored whole instead.
      const holding = (side: 'left' | 'right') => { const h = pose?.hands[side]; return h && [h.from.at, h.to.at].find(at => at === 'cursor' || at === 'target'); };
      const named = holding('left') ? 'left' : 'right', thing = holding(named), free = named === 'left' ? 'right' : 'left';
      if (!thing) taken = undefined;
      else if (pose && !pose.hands[free] && playing?.source !== 'drive' && !playing?.motion.props.length) {
        // By where the pointer is, not the trailing hand, so the hand letting go never crosses the face.
        const beside = (thing === 'cursor' && live ? live.clone() : resolve(named, { at: thing, offset: [0, 0, 0] })).sub(chest).applyQuaternion(inner)
          .applyAxisAngle(new THREE.Vector3(0, 1, 0), deg(root.yaw.x - (pose.root.yaw ?? 0))).x / height;
        taken ??= named;
        if (Math.abs(beside) > .06) taken = beside > 0 ? 'left' : 'right';
        if (taken !== named) pose = { ...pose, hands: { [taken]: pose.hands[named] }, spans: { ...pose.spans, [taken]: pose.spans[named] } };
      }
      let wanted = 0, reaching = false;
      /** From the shoulder, in body heights along the body: a turning body carries its hands with it. */
      const local = (point: THREE.Vector3, shoulder: THREE.Vector3) => point.clone().sub(shoulder).applyQuaternion(inner).divideScalar(height);
      for (const side of ['left', 'right'] as const) {
        const hand = pose?.hands[side], arm = arms[side];
        const upper = node(`${side}UpperArm`), lower = node(`${side}LowerArm`), wrist = node(`${side}Hand`);
        if (!upper || !lower || !wrist) continue;
        const touching = Boolean(hand && [hand.from.at, hand.to.at].some(at => typeof at === 'string' && ON_DESKTOP.includes(at)));
        if (hand && touching) {
          const spec = ON_DESKTOP.includes(hand.to.at as string) ? hand.to : hand.from;
          if (spec.at !== 'ledge' && !(holding('left') && holding('right'))) {
            reaching = true;
            const flat = resolve(side, { at: spec.at, offset: [0, 0, 0] }).sub(upper.getWorldPosition(new THREE.Vector3())).applyQuaternion(inner);
            // As it would stand without the turn, so it turns just as far as the reach needs.
            flat.applyAxisAngle(new THREE.Vector3(0, 1, 0), deg(root.yaw.x - (pose?.root.yaw ?? 0)));
            wanted = THREE.MathUtils.radToDeg(turnToReach(side, flat, .95));
          }
        }
        // It closes in on a thing gently, then keeps hold of it.
        arm.hz = near(arm.hz, hand ? Math.max(touching ? 6 : 0, followHz('reach', pose?.spans[side])) : 1.5, 5, delta);
        // The clip gets its arm back once the hand is nearly home, not on the way.
        follow(arm.w, Math.max(hand?.weight ?? 0, arm.away), 1.7, delta, .98);
        arm.touch = near(arm.touch, touching ? 1 : 0, 9, delta);
        const hw = THREE.MathUtils.clamp(arm.w.x, 0, 1);
        if (!hand && hw < .004) { arm.live = false; arm.away = 0; arm.hz = 1.5; arm.goal.copy(HANGING); continue; }
        const S = upper.getWorldPosition(new THREE.Vector3()), E0 = lower.getWorldPosition(new THREE.Vector3()), H0 = wrist.getWorldPosition(new THREE.Vector3());
        if (!arm.live) {
          // Reach from where the clip has the hand.
          local(H0, S).toArray().forEach((v, i) => { arm.at[i].x = v; arm.at[i].v = 0; });
          arm.turn.copy(wrist.quaternion); arm.cheek = arm.turned = arm.elbow = arm.shaped = arm.tip = 0; arm.live = true;
          const reach = H0.clone().sub(S).normalize(), bend = E0.clone().sub(S); bend.addScaledVector(reach, -bend.dot(reach));
          arm.push.set(0, 0, 0); arm.fingers.set(0, 0, 0);
          arm.elbowAt.axis.set(0, 0, 0); if (bend.length() > .01 * height) { arm.elbowAt.axis.copy(reach); arm.elbowAt.pole.copy(bend).normalize(); }
        }
        // Without a goal it goes back to where the clip has it.
        const home = local(H0, S), wantedAt = home.clone();
        if (hand) {
          const a = local(resolve(side, hand.from), S), b = local(resolve(side, hand.to), S), far = a.angleTo(b);
          const goal = a.clone().lerp(b, hand.f);
          // A hand swings round the shoulder from one place to the next; it does not cut straight across.
          if (!touching && far > .1 && far < 2.6) goal.normalize().multiplyScalar(THREE.MathUtils.lerp(a.length(), b.length(), hand.f));
          const own = loose.hand(side);
          arm.goal.copy(goal);
          if (!touching) goal.add(new THREE.Vector3(...own).multiplyScalar(afloat));
          wantedAt.lerp(goal, hand.weight);
        }
        // Nothing is gained by heading further out than the arm goes.
        if (touching) wantedAt.clampLength(0, (S.distanceTo(E0) + E0.distanceTo(H0)) / height + .09 * arm.tip);
        // A long way round is not hurried.
        const here = new THREE.Vector3(arm.at[0].x, arm.at[1].x, arm.at[2].x);
        arm.away = THREE.MathUtils.smoothstep(home.distanceTo(here), .02, .14);
        const calm = arm.hz / (1 + 1.5 * Math.max(0, here.angleTo(wantedAt) - .5));
        roundTo(here, wantedAt, FRONT).toArray().forEach((v, i) => follow(arm.at[i], v, calm, delta));
        const goal = new THREE.Vector3(arm.at[0].x, arm.at[1].x, arm.at[2].x).multiplyScalar(height).applyQuaternion(quaternion).add(S);
        // Touch it with the fingertip, not the wrist.
        const pointing = Boolean(touching && hand && (hand.f > .5 ? hand.to : hand.from).shape === 'point');
        arm.tip = near(arm.tip, pointing ? 1 : 0, 10, delta);
        goal.addScaledVector(goal.clone().sub(S).normalize(), -.085 * height * arm.tip);
        clearOf(goal, volumes, .012 * height, forward.clone().multiplyScalar(arm.touch));
        // The hand itself, as it was turned last, keeps out as well; touching its face or its own body is still allowed.
        const tip = goal.clone().addScaledVector(arm.fingers, .1 * height), clear = clearOf(tip.clone(), volumes, -.012 * height, forward.clone().multiplyScalar(arm.touch));
        goal.add(arm.push.lerp(clear.sub(tip), 1 - Math.exp(-delta * 9)));
        const L1 = S.distanceTo(E0), L2 = E0.distanceTo(H0);
        if (L1 < 1e-5 || L2 < 1e-5) continue;
        // Solve the full pose, then blend local rotations. Moving only the
        // goal leaves the pole fully engaged even at zero weight.
        const baseUpper = upper.quaternion.clone(), baseLower = lower.quaternion.clone();
        const T = goal.clone();
        const axis = T.clone().sub(S); let d = axis.length(); if (d < 1e-8) axis.copy(forward); else axis.normalize();
        // Keep at least a 30 degree opening between forearm and biceps.
        const minReach = Math.sqrt(L1 * L1 + L2 * L2 - 2 * L1 * L2 * Math.cos(deg(30)));
        // The last of its reach comes slowly: an arm that locks straight throws its elbow about.
        const easy = (L1 + L2) * .84, last = (L1 + L2) * .15;
        if (d > easy) d = easy + last * (1 - Math.exp((easy - d) / last));
        d = Math.max(d, minReach);
        T.copy(S).addScaledVector(axis, d);
        const a = (L1 * L1 - L2 * L2 + d * d) / (2 * d), r = Math.sqrt(Math.max(0, L1 * L1 - a * a));
        const out = left.clone().multiplyScalar(side === 'left' ? 1 : -1);
        const pole = up.clone().negate().addScaledVector(out, .35).addScaledVector(forward, -.25)
          .lerp(out.clone().addScaledVector(up, -.3), arm.elbow = near(arm.elbow, hand?.elbowOut ?? arm.elbow, arm.hz * 4, delta));
        // A reclining body's down axis points behind the head. Support the
        // jaw with the elbows below it even while turning into the pose.
        const support = hand ? THREE.MathUtils.lerp(Number(hand.from.at === 'cheek'), Number(hand.to.at === 'cheek'), hand.f) : 0;
        arm.cheek = near(arm.cheek, support * (hand?.weight ?? 0), 9, delta);
        if (arm.cheek > .001) pole.lerp(face(new THREE.Vector3(side === 'left' ? .2 : -.2, -1, .2)), arm.cheek);
        pole.addScaledVector(axis, -pole.dot(axis));
        if (pole.lengthSq() < 1e-8) pole.copy(forward).negate().addScaledVector(axis, forward.dot(axis));
        pole.normalize();
        // Taking over from the clip and handing back, the elbow is the clip's.
        const full = THREE.MathUtils.smoothstep(hw, 0, .3), bent = E0.clone().sub(S); bent.addScaledVector(axis, -bent.dot(axis));
        if (full < 1 && bent.length() > .01 * height) pole.lerp(bent.normalize(), 1 - full).addScaledVector(axis, -pole.dot(axis)).normalize();
        const E = S.clone().addScaledVector(axis, a).addScaledVector(swingElbow(arm.elbowAt, { shoulder: S, wrist: T, axis, pole, along: a, out: r }, volumes, .02 * height, 8, delta), r);
        aim(upper, from.copy(E0).sub(S), to.copy(E).sub(S));
        const E1 = lower.getWorldPosition(new THREE.Vector3()), H1 = wrist.getWorldPosition(new THREE.Vector3());
        aim(lower, from.copy(H1).sub(E1), to.copy(T).sub(E1));
        // A wrist position alone retains the clip's hand twist (a seated
        // support hand can point backwards even when the wrists meet).
        // In normalized T-pose, fingers extend along +/-X and palms face -Y.
        const orient = (spec: HandTarget) => {
          if (!spec.direction) return wrist.quaternion.clone();
          const [x, y, z] = spec.direction;
          const cheek = spec.at === 'cheek';
          const lateral = cheek ? face(new THREE.Vector3(side === 'left' ? 1 : -1, 0, 0)) : out;
          const vertical = cheek ? face(new THREE.Vector3(0, 1, 0)) : up;
          const ahead = cheek ? face(new THREE.Vector3(0, 0, 1)) : forward;
          const fingers = lateral.clone().multiplyScalar(x).addScaledVector(vertical, y).addScaledVector(ahead, z);
          fingers.normalize();
          const forearm = wrist.getWorldPosition(new THREE.Vector3()).sub(lower.getWorldPosition(new THREE.Vector3())).normalize();
          // Along the arm to what it points at, whichever way that is.
          if (pointing) fingers.lerp(forearm, .75).normalize();
          within(fingers, forearm, deg(WRIST)).multiplyScalar((side === 'left' ? 1 : -1) * (flip ? -1 : 1));
          const back = spec.palm === 'up' ? vertical.clone().negate() : spec.palm === 'down' ? vertical :
            spec.palm === 'front' ? ahead.clone().negate() : spec.palm === 'back' ? ahead : lateral;
          const normal = new THREE.Vector3().crossVectors(fingers, back);
          if (normal.lengthSq() < 1e-8) return wrist.quaternion.clone();
          normal.normalize();
          const basis = new THREE.Matrix4().makeBasis(fingers, normal.clone().cross(fingers), normal);
          return lower.getWorldQuaternion(new THREE.Quaternion()).invert().multiply(new THREE.Quaternion().setFromRotationMatrix(basis));
        };
        const aimed = Boolean(hand && (hand.from.direction || hand.to.direction));
        arm.turned = near(arm.turned, hand ? Number(aimed) : arm.turned, arm.hz * 4, delta);
        if (arm.turned > .01) {
          if (hand && aimed) arm.turn.slerp(orient(hand.from).slerp(orient(hand.to), hand.f), 1 - Math.exp(-delta * arm.hz * 4));
          remember(wrist);
          wrist.quaternion.slerp(arm.turn, hw * arm.turned);
        }
        upper.quaternion.slerp(baseUpper, 1 - full);
        lower.quaternion.slerp(baseLower, 1 - full);
        const knuckle = node(`${side}MiddleProximal`);
        if (knuckle) {
          upper.updateMatrixWorld(true);
          const palm = wrist.getWorldPosition(new THREE.Vector3());
          arm.fingers.copy(knuckle.getWorldPosition(new THREE.Vector3())).sub(palm).normalize();
          const forearm = palm.sub(lower.getWorldPosition(new THREE.Vector3())).normalize();
          // While the hand catches up with the arm it still never folds back on itself.
          if (full > .99 && arm.fingers.angleTo(forearm) > deg(WRIST + 4)) aim(wrist, arm.fingers.clone(), within(arm.fingers, forearm, deg(WRIST + 4)).clone());
        }
        arm.shaped = near(arm.shaped, hand ? Number(hand.shaped) : arm.shaped, arm.hz * 4, delta);
        if (hand?.shaped) arm.curls = arm.curls.map((c, i) => near(c, hand.curls[i], arm.hz * 4, delta));
        if (arm.shaped > .01) {
          const sign = side === 'left' ? -1 : 1, most = hw * arm.shaped;
          FINGERS.forEach((finger, i) => { for (const [segment, angle] of SEGMENTS) setRotation(`${side}${finger}${segment}`, [0, 0, sign * angle * arm.curls[i]], most, true); });
          const thumb = arm.curls[4];
          for (const segment of ['Proximal', 'Distal']) setRotation(`${side}Thumb${segment}`, [0, -sign * 20 * thumb, sign * 30 * thumb], most, true);
        }
      }

      toward = THREE.MathUtils.clamp(near(toward, reaching ? wanted : 0, 4, delta), -55, 55);

      if (props.length && sample) {
        const pop = shown * shown * (3 - 2 * shown);
        vrm.scene.updateMatrixWorld(true);
        const frame: PropFrame = {
          left: world('leftHand') ?? hips.clone(), right: world('rightHand') ?? hips.clone(),
          leftForearm: world('leftLowerArm') ?? hips.clone(), rightForearm: world('rightLowerArm') ?? hips.clone(),
          head: world('head') ?? head, chest, hips, up, forward, side: left, height, time: elapsed,
        };
        const scale = pivot.getWorldScale(scratch).x;
        for (const { prop, index } of props) {
          const spec = sample.props[index];
          prop.place(frame, spec.hand, spec.scale * pop * scale);
        }
      }
      return result;
    },
    dispose() { rebuildProps(null); current = next = null; },
  };
}
export type MotionLayer = ReturnType<typeof createMotionLayer>;
