export interface Spring { x: number; v: number }
export const FOLLOW_HZ: Record<string, number>;
export function followHz(name: string, span?: number): number;
export function spring(x?: number): Spring;
export function follow(s: Spring, target: number, hz: number, dt: number, damping?: number): number;
export function drifting(time: number, moving: [number, number, number] | number[]): {
  root: Record<string, number>;
  bones: Record<string, number[]>;
  hand(side: 'left' | 'right'): number[];
};
