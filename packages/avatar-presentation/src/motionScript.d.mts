export type Triple = [number, number, number];
export type HandShape = 'relaxed' | 'open' | 'fist' | 'point' | 'peace' | 'thumbsUp' | 'pinch' | 'grip';
export interface HandTarget { direction?: number[]; palm?: 'in' | 'up' | 'down' | 'front' | 'back'; at: string | number[]; offset: number[]; shape: HandShape | null; elbow: 'down' | 'out' }
export interface RootPose { x?: number; y?: number; z?: number; yaw?: number; pitch?: number; roll?: number }
export interface MotionKey {
  t: number; ease: 'inOut' | 'linear' | 'in' | 'out' | 'settle';
  bones?: Record<string, number[]>;
  hands?: { left?: HandTarget | null; right?: HandTarget | null };
  root?: RootPose;
  face?: Record<string, number>;
}
export interface MotionPropSpec { kind: string; hand: 'left' | 'right' | 'both' | 'head'; from: number; to: number; color: string | null; text: string }
export interface Motion {
  name: string; label: string; duration: number; loop: boolean;
  stance: 'stand' | 'any'; hold: boolean; gaze: 'own' | 'follow' | 'viewer';
  keys: MotionKey[]; props: MotionPropSpec[];
}
export interface HandSample { from: HandTarget; to: HandTarget; f: number; weight: number; curls: number[]; shaped: boolean; elbowOut: number }
export interface MotionSample {
  u: number; done: boolean;
  bones: Record<string, number[]>;
  hands: { left?: HandSample; right?: HandSample };
  root: RootPose;
  face: Record<string, number>;
  props: Array<MotionPropSpec & { scale: number }>;
  spans: Record<string, number>;
}
export const MOTION_BONES: string[];
export const HAND_ANCHORS: string[];
export const HAND_SHAPES: Record<HandShape, number[]>;
export const PROP_KINDS: string[];
export const FACE_NAMES: string[];
export const FACES: readonly string[];
export const EASES: string[];
export function normalizeMotion(input: unknown): Motion;
export function ease(kind: string, f: number): number;
export function shapeCurls(shape: HandShape | null | undefined): number[];
export function motionProgress(motion: Motion, time: number): { u: number; done: boolean; cycles: number };
export function sampleMotionScript(motion: Motion, time: number): MotionSample;
export const ROOT_LIMITS: Record<keyof RootPose, [number, number]>;
export const AIR_FLOURISHES: string[];
export function lingers(motion: Motion, span: number[] | undefined, seconds: number): number;
export function lingerTime(motion: Motion, span: number[] | undefined, seconds: number, time: number): number;
export function airborne(motion: Motion): boolean;
export function mirrorMotion(motion: Motion): Motion;
export function toolMotion(toolId: string | null | undefined): string;
export type OwnWork = 'explore' | 'research' | 'choosing' | 'searching' | 'reading' | 'writing' | 'tinkering' | 'stuck';
export type OwnMoment = 'pleased' | 'again' | 'interrupted';
export const OWN_WORK: Record<OwnWork, string>;
export const OWN_MOMENTS: Record<OwnMoment, string>;
export function activityMotion(state: { phase: string; toolId?: string | null; speaking?: boolean; spoken?: number; seated?: boolean; lying?: boolean; sleeping?: boolean; background?: OwnWork | null }): string | null;
export const STANDING_FLOURISHES: Array<[string, number]>;
export const SEATED_FLOURISHES: Array<[string, number]>;
export function createFlourishes(random?: () => number): {
  reset(): void;
  rest(until:number): void;
  dismiss(elapsed:number): void;
  pick(elapsed: number, state: { expressive?:boolean; lively?:boolean; floats?:boolean; boredom?:number; seated: boolean; energy: number; sleepy: boolean }): string | null;
};
