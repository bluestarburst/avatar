export type Triple = [number, number, number];
export type HandShape = 'relaxed' | 'open' | 'fist' | 'point' | 'peace' | 'thumbsUp' | 'pinch' | 'grip';
export interface HandTarget { direction?: number[]; palm?: 'in' | 'up' | 'down' | 'front' | 'back'; at: string | number[]; offset: number[]; shape: HandShape | null; elbow: 'down' | 'out' }
export interface MotionKey {
  t: number; ease: 'inOut' | 'linear' | 'in' | 'out';
  bones?: Record<string, number[]>;
  hands?: { left?: HandTarget | null; right?: HandTarget | null };
  root?: { y?: number; yaw?: number };
  face?: Record<string, number>;
}
export interface MotionPropSpec { kind: string; hand: 'left' | 'right' | 'both' | 'head'; from: number; to: number; color: string | null; text: string }
export interface Motion {
  name: string; label: string; duration: number; loop: boolean;
  stance: 'stand' | 'any'; hold: boolean; gaze: 'own' | 'follow';
  keys: MotionKey[]; props: MotionPropSpec[];
}
export interface HandSample { from: HandTarget; to: HandTarget; f: number; weight: number; curls: number[]; shaped: boolean; elbowOut: number }
export interface MotionSample {
  u: number; done: boolean;
  bones: Record<string, number[]>;
  hands: { left?: HandSample; right?: HandSample };
  root: { y?: number; yaw?: number };
  face: Record<string, number>;
  props: Array<MotionPropSpec & { scale: number }>;
}
export const MOTION_BONES: string[];
export const HAND_ANCHORS: string[];
export const HAND_SHAPES: Record<HandShape, number[]>;
export const PROP_KINDS: string[];
export const FACE_NAMES: string[];
export const EASES: string[];
export function normalizeMotion(input: unknown): Motion;
export function ease(kind: string, f: number): number;
export function shapeCurls(shape: HandShape | null | undefined): number[];
export function motionProgress(motion: Motion, time: number): { u: number; done: boolean; cycles: number };
export function sampleMotionScript(motion: Motion, time: number): MotionSample;
export function toolMotion(toolId: string | null | undefined): string;
export function activityMotion(state: { phase: string; toolId?: string | null; speaking?: boolean; seated?: boolean; lying?: boolean; sleeping?: boolean; background?: 'explore' | 'research' | null }): string | null;
export const STANDING_FLOURISHES: Array<[string, number]>;
export const SEATED_FLOURISHES: Array<[string, number]>;
export function createFlourishes(random?: () => number): {
  reset(): void;
  dismiss(elapsed:number): void;
  pick(elapsed: number, state: { expressive?:boolean; seated: boolean; energy: number; sleepy: boolean }): string | null;
};
