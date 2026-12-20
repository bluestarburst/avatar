import idle from './assets/mate/idle.fbx?url';
import idleAlternate from './assets/mate/idle-alt.fbx?url';
import wave from './assets/mate/wave.fbx?url';
import sitting from './assets/mate/sitting.json?url';
import sittingAlternate from './assets/mate/sitting-alt.json?url';
import lying from './assets/mate/lying.json?url';
import lyingAlternate from './assets/mate/lying-alt.json?url';
import credits from './assets/mate/credits.json?url';
import type {AnimationKind} from './retarget.js';

export const defaultAnimationCreditsUrl = credits;

const motions: Array<[AnimationKind, string]> = [
  ['idle', idle], ['idle-alt', idleAlternate], ['wave', wave],
  ['sitting', sitting], ['sitting-alt', sittingAlternate], ['lying', lying], ['lying-alt', lyingAlternate],
];
let loaded: Promise<Array<[AnimationKind, ArrayBuffer]>> | undefined;

/** Shared, packaged defaults in every renderer build; no developer paths or network catalog. */
export function readDefaultAnimations() {
  return loaded ??= Promise.all(motions.map(async ([kind, url]): Promise<[AnimationKind, ArrayBuffer]> => {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`The bundled ${kind} animation could not load.`);
    return [kind, await response.arrayBuffer()];
  })).catch(error => { loaded = undefined; throw error; });
}
