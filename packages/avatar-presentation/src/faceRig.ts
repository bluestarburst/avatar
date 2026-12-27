import * as THREE from 'three';
import type { VRM } from '@pixiv/three-vrm';
import { createFaceDirector, type DrawnFaceState } from './drawnFace.js';
import { follow, spring, type Spring } from './motionSprings.mjs';

/** Anime faces for any VRM's own 3D face. A VRoid-made face has separate brow, eye and mouth shapes, and
 * mixing those goes well past the five standard expressions. Any other face mixes the standard ones. */
type Recipe = Record<string, number>;
/** `L`/`R` controls are the character's own left and right. `Iris*`, `Brow*`, `Smirk*` are worked out from the mesh. */
const SHAPES: Record<string, Recipe> = {
  smile: { BRW_Fun: .8, EYE_Fun: .45, MTH_Fun: 1, MTH_A: .12, SmirkL: .3, SmirkR: .3 },
  laugh: { BRW_Joy: 1, EYE_Joy: 1, MTH_Joy: 1, BrowUpL: .25, BrowUpR: .25 },
  smug: { EYE_Close: .36, EYE_Angry: .4, MTH_Fun: 1, MTH_Up: .25, MTH_A: .12, BrowUpL: .75, BrowTiltL: .3, BrowUpR: -.2, BrowTiltR: .5, SmirkL: 1.25, SmirkR: -.2 },
  shy: { BRW_Sorrow: .8, EYE_Sorrow: .45, MTH_Small: .55, MTH_Fun: .35, MTH_A: .1, LookDown: .5, IrisL: .06, IrisR: .06 },
  love: { BRW_Joy: .8, EYE_Fun: .5, MTH_Joy: .62, IrisL: -.12, IrisR: -.12, BrowUpL: .3, BrowUpR: .3 },
  crying: { BRW_Sorrow: 1, EYE_Sorrow: 1, MTH_Sorrow: .8, MTH_A: .3, BrowTiltL: -.4, BrowTiltR: -.4 },
  star: { BRW_Surprised: .7, EYE_Spread: .75, MTH_Joy: .85, IrisL: -.16, IrisR: -.16 },
  hollow: { EYE_Spread: .3, EYE_Highlight_Hide: 1, BRW_Sorrow: .5, MTH_Small: .7, IrisL: .3, IrisR: .3 },
  shout: { BRW_Angry: 1, EYE_Angry: .75, EYE_Spread: .35, MTH_Angry: .5, MTH_A: 1, MTH_Large: .35, BrowTiltL: .45, BrowTiltR: .45, IrisL: .14, IrisR: .14 },
  pout: { BRW_Angry: .8, EYE_Angry: .5, MTH_Angry: 1, MTH_Small: .35, MTH_Down: .2, MTH_A: .1, BrowTiltL: .25, BrowTiltR: .25 },
  deadpan: { EYE_Close: .4, MTH_Neutral: .8, MTH_Small: .25, BrowUpL: -.3, BrowUpR: -.3 },
  gasp: { BRW_Surprised: 1, EYE_Spread: 1, EYE_Surprised: .4, MTH_Surprised: .7, MTH_O: .3, IrisL: .26, IrisR: .26, BrowUpL: .5, BrowUpR: .5 },
  wink: { BRW_Fun: .6, EYE_Joy_L: 1, MTH_Joy: .55, BrowUpR: .45, SmirkL: .35 },
};
/** Standard expressions only, one main expression each: two whole-face shapes on top of each other break an unknown face. */
const PRESETS: Record<string, Recipe> = {
  smile: { happy: .5 }, laugh: { happy: 1 }, smug: { happy: .4 }, shy: { sad: .4 }, love: { happy: .85 }, crying: { sad: 1 }, star: { happy: .8 },
  hollow: { sad: .6 }, shout: { angry: 1, aa: .5 }, pout: { angry: .7 }, deadpan: { blink: .35 }, gasp: { surprised: 1 }, wink: { happy: .45, blinkLeft: 1 },
};
const BLUSH: Record<string, number> = { shy: 1, love: .9, laugh: .3, crying: .45, wink: .35, pout: .35, star: .3 };
const EMOTIONS = ['happy', 'angry', 'sad', 'relaxed', 'surprised'], MOUTHS = ['aa', 'ih', 'ou', 'ee', 'oh'];
/** Faces whose eyes are already shut: a blink on top pushes the lids through each other. */
const SHUT = new Set(['laugh']);
/** Shapes that open the mouth. */
const PARTS = ['MTH_Joy', 'MTH_A', 'MTH_O', 'MTH_Surprised'];
const mirror = (recipe: Recipe) => Object.fromEntries(Object.entries(recipe).map(([name, value]) =>
  [/_L$|[a-z]L$/.test(name) ? name.replace(/L$/, 'R') : /_R$|[a-z]R$/.test(name) ? name.replace(/R$/, 'L') : name === 'blinkLeft' ? 'blinkRight' : name, value]));

export interface FaceRig {
  /** `shapes`: separate brows, eyes and mouth. `presets`: the standard VRM expressions only. */
  readonly kind: 'shapes' | 'presets';
  readonly blush: number;
  /** How open the eyes are, 0–1. */
  readonly open: number;
  /** How far the lips are apart, 0–1. */
  readonly parted: number;
  react(kind: string, elapsed: number): void;
  /** Reads the evaluated expressions and replaces the emotional ones; call before `vrm.update`. */
  update(elapsed: number, delta: number, state: Omit<DrawnFaceState, 'values'>): string;
  /** Adds the mixed shapes; call after `vrm.update`. */
  settle(): void;
}

type FaceMesh = THREE.Mesh & { morphTargetInfluences: number[]; morphTargetDictionary: Record<string, number> };
/** VRoid writes `Fcl_EYE_Close`, newer exports `Face_Blendshape.Fcl_EYE_HighlightHide`. */
const shapeName = (raw: string) => /Fcl_([A-Z]+_\w+)$/.exec(raw)?.[1].replace('HighlightHide', 'Highlight_Hide').replace('IrisHide', 'Iris_Hide');

export function createFaceRig(vrm: VRM): FaceRig | undefined {
  const manager = vrm.expressionManager;
  if (!manager) return undefined;
  const meshes: FaceMesh[] = [];
  vrm.scene.traverse((node) => {
    const mesh = node as FaceMesh;
    if (mesh.isMesh && Object.keys(mesh.morphTargetDictionary ?? {}).some(shapeName)) meshes.push(mesh);
  });
  // A line drawn round the face shares its weights and geometry with the face.
  const own = meshes.filter((mesh, i) => meshes.findIndex((other) => other.geometry === mesh.geometry) === i);
  const shapes = own.length > 0 && own.some((mesh) => ['EYE_Joy', 'BRW_Joy', 'MTH_Joy'].every((name) => Object.keys(mesh.morphTargetDictionary).some((raw) => shapeName(raw) === name)));
  if (shapes) try { addControls(own, vrm.meta.metaVersion === '0' ? -1 : 1); } catch { /* The model's own shapes still mix without the extras. */ }
  const slots = new Map<string, Array<{ weights: number[]; index: number }>>();
  if (shapes) for (const mesh of own) for (const [raw, index] of Object.entries(mesh.morphTargetDictionary)) {
    const name = raw.startsWith('Avatar_') ? raw.slice(7) : shapeName(raw);
    if (name) slots.set(name, [...slots.get(name) ?? [], { weights: mesh.morphTargetInfluences, index }]);
  }
  const recipes = shapes ? filled(own) : opened(vrm);
  const director = createFaceDirector(['neutral', 'blink', ...Object.keys(recipes)]);
  const weights = new Map<string, Spring>(), presence = spring(), shut = spring(), pink = spring();
  let blush = 0, open = 1, parted = 0;
  return {
    kind: shapes ? 'shapes' : 'presets',
    get blush() { return blush; },
    get open() { return open; },
    get parted() { return parted; },
    react: (kind, elapsed) => director.react(kind, elapsed),
    update(elapsed, delta, state) {
      const values: Record<string, number> = { ...state.asked };
      for (const name of [...EMOTIONS, ...MOUTHS, 'blink']) values[name] = manager.getValue(name) ?? 0;
      const frame = director.step(elapsed, { ...state, values });
      const active = frame.face in recipes, strength = active ? Math.abs(frame.strength) : 0;
      const recipe = active ? frame.strength < 0 ? mirror(recipes[frame.face]) : recipes[frame.face] : {};
      const dt = Math.min(delta, .05);
      for (const name of Object.keys(recipe)) if (!weights.has(name)) weights.set(name, spring());
      // Arrives in about a sixth of a second with a touch of overshoot, then holds: an anime face change, not a morph.
      for (const [name, weight] of weights) follow(weight, (recipe[name] ?? 0) * strength, 5.2, dt, .82);
      const mixed = Math.min(1, Math.max(0, follow(presence, strength, 5.2, dt, .98)));
      const closed = Math.min(1, Math.max(0, follow(shut, SHUT.has(frame.face) ? strength : 0, 5.2, dt, .98)));
      blush = Math.max(0, follow(pink, (BLUSH[frame.face] ?? 0) * strength, 1.6, dt, .98));
      for (const name of EMOTIONS) manager.setValue(name, values[name] * (1 - mixed));
      manager.setValue('blink', values.blink * (1 - closed));
      open = 1 - Math.min(1, Math.max(closed, values.blink, frame.face === 'wink' ? strength : 0) * 1.4);
      if (!shapes) for (const [name, weight] of weights) {
        // One-eyed blinks are only ever set here, so they have to be taken back here too.
        const others = name.startsWith('blink') && name !== 'blink' ? 0 : manager.getValue(name) ?? 0;
        manager.setValue(name, Math.max(others, Math.min(1, weight.x)));
      }
      // Shapes no expression uses keep what was last written to them.
      for (const name of weights.keys()) for (const { weights: to, index } of slots.get(name) ?? []) to[index] = 0;
      return frame.face;
    },
    settle() {
      const lips = Math.max(...MOUTHS.map((name) => manager.getValue(name) ?? 0)), talking = Math.min(1, lips * 1.6);
      parted = Math.min(1, Math.max(talking, ...EMOTIONS.map((name) => (manager.getValue(name) ?? 0) * 1.2 - .2), ...PARTS.map((name) => weights.get(name)?.x ?? 0)));
      if (!shapes) return;
      // Speech keeps the mouth: the face's own mouth steps back while the lips move.
      for (const [name, weight] of weights) {
        const value = weight.x * (name.startsWith('MTH_') ? 1 - .75 * talking : 1);
        if (Math.abs(value) > .0005) for (const { weights: to, index } of slots.get(name) ?? []) to[index] += value;
      }
    },
  };
}

/** Some makers keep the happy or surprised mouth nearly shut. The speech shape then opens it instead. */
function filled(meshes: readonly FaceMesh[]): Record<string, Recipe> {
  const reach = (name: string) => {
    let most = 0;
    for (const mesh of meshes) for (const [raw, index] of Object.entries(mesh.morphTargetDictionary)) {
      const target = shapeName(raw) === name ? mesh.geometry.morphAttributes.position?.[index] : undefined;
      if (target) for (let i = 0; i < target.count; i++) most = Math.max(most, Math.abs(target.getY(i)));
    }
    return most;
  };
  const lacking = (name: string, speech: string) => Math.max(0, 1 - reach(name) / (1.1 * reach(speech) || 1));
  const joy = lacking('MTH_Joy', 'MTH_A'), surprise = lacking('MTH_Surprised', 'MTH_O');
  return Object.fromEntries(Object.entries(SHAPES).map(([face, recipe]) => {
    const a = (recipe.MTH_Joy ?? 0) * joy * 1.7, o = (recipe.MTH_Surprised ?? 0) * surprise;
    return [face, { ...recipe, ...a && { MTH_A: Math.min(1, (recipe.MTH_A ?? 0) + a) }, ...o && { MTH_O: Math.min(1, (recipe.MTH_O ?? 0) + o) } }];
  }));
}

/** Unknown faces: a laugh or a gasp whose own expression leaves the mouth shut opens it with the speech shape. */
function opened(vrm: VRM): Record<string, Recipe> {
  type Bind = { primitives?: THREE.Mesh[]; index?: number; weight?: number };
  /** How far an expression moves each vertex up or down. */
  const lift = (name: string) => {
    const moved = new Map<THREE.BufferGeometry, Float32Array>();
    for (const { primitives = [], index, weight = 1 } of (vrm.expressionManager?.getExpression(name) as unknown as { binds?: Bind[] } | null)?.binds ?? []) for (const { geometry } of primitives) {
      const target = index === undefined ? undefined : geometry.morphAttributes.position?.[index];
      if (!target) continue;
      const sum = moved.get(geometry) ?? new Float32Array(target.count);
      for (let i = 0; i < target.count; i++) sum[i] += target.getY(i) * weight;
      moved.set(geometry, sum);
    }
    return moved;
  };
  const speech = lift('aa');
  /** How much of the open mouth is missing from an expression, 0–1. */
  const missing = (name: string) => {
    const other = lift(name);
    let along = 0, all = 0;
    for (const [geometry, sum] of speech) for (let i = 0; i < sum.length; i++) { all += sum[i] ** 2; along += sum[i] * (other.get(geometry)?.[i] ?? 0); }
    return all ? Math.min(1, Math.max(0, 1 - along / all)) : 0;
  };
  const happy = missing('happy'), surprised = missing('surprised');
  const add = (face: string, amount: number) => amount > .2 ? { [face]: { ...PRESETS[face], aa: amount } } : {};
  return { ...PRESETS, ...add('laugh', happy * .7), ...add('star', happy * .45), ...add('gasp', surprised * .5) };
}

/** Controls VRoid leaves out: iris size, brow height and tilt, a one-sided smile. */
function addControls(meshes: readonly FaceMesh[], forward: number) {
  const nameOf = (mesh: FaceMesh) => (Array.isArray(mesh.material) ? mesh.material[0] : mesh.material).name;
  const parts = meshes.map((mesh) => {
    const name = nameOf(mesh), position = mesh.geometry.attributes.position;
    return {
      mesh, position, used: new Set<number>(mesh.geometry.index ? mesh.geometry.index.array : Array.from({ length: position.count }, (_, i) => i)),
      kind: /Iris|Highlight/i.test(name) ? 'iris' : /Brow/i.test(name) ? 'brow' : /Mouth/i.test(name) ? 'mouth' : /Lash|Eyeline|White/i.test(name) ? 'lid' : 'skin',
    };
  });
  const p = new THREE.Vector3(), box = (kind: string, side: number) => {
    const found = new THREE.Box3();
    for (const part of parts) if (part.kind === kind) for (const i of part.used) { p.fromBufferAttribute(part.position, i); if (Math.sign(p.x) === side) found.expandByPoint(p); }
    return found;
  };
  const middle = (value: THREE.Box3) => value.getCenter(new THREE.Vector3());
  // The character's left is +X when it faces +Z.
  const sides = [['L', forward], ['R', -forward]] as const;
  const iris = Object.fromEntries(sides.map(([name, side]) => [name, box('iris', side)])), brow = Object.fromEntries(sides.map(([name, side]) => [name, box('brow', side)]));
  if ([...Object.values(iris), ...Object.values(brow)].some((value) => value.isEmpty())) throw new Error('No separate eyes and brows.');
  const unit = iris.L.max.y - iris.L.min.y, eyeY = middle(iris.L).y;
  // The mouth is where the model's own wide mouth moves things.
  const mouth = new THREE.Box3(), moved = new THREE.Vector3();
  for (const { mesh, position, used } of parts) {
    const index = Object.entries(mesh.morphTargetDictionary).find(([raw]) => shapeName(raw) === 'MTH_I')?.[1];
    const target = index === undefined ? undefined : mesh.geometry.morphAttributes.position?.[index];
    if (target) for (const i of used) if (moved.fromBufferAttribute(target, i).length() > unit * .04 && p.fromBufferAttribute(position, i).y < eyeY - unit * .6) mouth.expandByPoint(p);
  }
  const lips = middle(mouth), wide = Math.max(unit * .5, (mouth.max.x - mouth.min.x) / 2);
  const ease = (x: number) => { x = Math.max(0, Math.min(1, x)); return x * x * (3 - 2 * x); };
  let chin = Infinity;
  for (const part of parts) if (part.kind === 'skin') for (const i of part.used) {
    p.fromBufferAttribute(part.position, i);
    if (Math.abs(p.x) < unit * .25 && (p.z - lips.z) * forward > -unit * .45) chin = Math.min(chin, p.y);
  }
  // Fades out towards the chin, the edge of the cheeks and anything not facing forward: the jaw line stays put.
  const nearLips = (v: THREE.Vector3) => ease((v.y - chin - unit * .1) / (unit * .4)) * ease((Math.abs(middle(iris.L).x) * 1.75 - Math.abs(v.x)) / (unit * .6))
    * ease(1 + ((v.z - lips.z) * forward + unit * .35) / (unit * .3)) * ease(1.7 - Math.hypot((v.x - lips.x) / (wide * .95), (v.y - lips.y) / (unit * .62)));
  type Move = (v: THREE.Vector3, kind: string) => [number, number, number] | undefined;
  const moves: Record<string, Move> = {
    LookDown: (_, kind) => kind === 'iris' ? [0, -unit * .16, 0] : undefined,
  };
  for (const [name, side] of sides) {
    const eye = middle(iris[name]), line = middle(brow[name]), half = (brow[name].max.x - brow[name].min.x) / 2;
    const here = (v: THREE.Vector3) => Math.sign(v.x) === side;
    moves[`Iris${name}`] = (v, kind) => kind === 'iris' && here(v) ? [eye.x - v.x, eye.y - v.y, 0] : undefined;
    moves[`BrowUp${name}`] = (v, kind) => kind === 'brow' && here(v) ? [0, unit * .4, 0] : undefined;
    moves[`BrowTilt${name}`] = (v, kind) => kind === 'brow' && here(v) ? [0, side * (v.x - line.x) / half * unit * .3, forward * unit * .04] : undefined;
    moves[`Smirk${name}`] = (v, kind) => {
      if (kind !== 'skin' && kind !== 'mouth') return undefined;
      const w = nearLips(v) * ease(.5 + side * (v.x - lips.x) / (wide * .6)), x = Math.abs(v.x - lips.x) / wide;
      return w ? [side * unit * .1 * w * Math.min(1, x), unit * .34 * w * Math.min(1.4, x * x) - unit * .05 * w, 0] : undefined;
    };
  }
  for (const { mesh, position, used, kind } of parts) {
    const { morphAttributes } = mesh.geometry, targets = morphAttributes.position!;
    for (const [name, move] of Object.entries(moves)) {
      const offsets = new Float32Array(position.count * 3);
      for (const i of used) { const by = move(p.fromBufferAttribute(position, i), kind); if (by) offsets.set(by, i * 3); }
      mesh.morphTargetDictionary[`Avatar_${name}`] = targets.push(new THREE.BufferAttribute(offsets, 3)) - 1;
      morphAttributes.normal?.push(new THREE.BufferAttribute(new Float32Array(position.count * 3), 3));
      mesh.morphTargetInfluences.push(0);
    }
  }
}
