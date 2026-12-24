import type { PersonalityStyle } from './personality.js';

/**
 * When she makes use of the depth behind the screen, and how. The screen is the
 * front pane of a deep box: up to the glass she is large, far off she is small, and
 * other windows hang in between. This decides on a trip from how she feels; native
 * movement knows the real windows and flies it (placement/locomotion/trip.rs).
 */
export type TripKind = 'near' | 'far' | 'around' | 'behind';
/** What she does when she gets there. */
export type Act = 'close' | 'scold' | 'burst' | 'lounge';
/** `stay` in seconds; `reach` 0..1 is how far she takes it. */
export interface TripPlan { kind: TripKind; stay: number; reach: number; act: Act }

/** Trips by name, for whoever directs her: her own cues, the menu, or an agent. */
export const TRIPS: Record<string, TripPlan> = {
  'come-close': { kind: 'near', stay: 5, reach: .8, act: 'close' },
  scold: { kind: 'near', stay: 5.5, reach: .85, act: 'scold' },
  'go-far': { kind: 'far', stay: 12, reach: 1, act: 'lounge' },
  tour: { kind: 'around', stay: 14, reach: .8, act: 'lounge' },
  hide: { kind: 'behind', stay: 9, reach: 1, act: 'lounge' },
};
/** The motion that stands in for a trip where native movement cannot make it. */
export const inPlace = ({ kind, act }: TripPlan) => kind === 'near' ? act === 'scold' ? 'scold' : act === 'burst' ? 'cheer' : 'come-close' :
  kind === 'far' ? 'go-far' : kind === 'around' ? 'tour' : 'hide';

/** All 0..1 but `valence`, which is below zero when she feels bad. */
export interface Feeling { energy: number; valence: number; boredom: number }

// What each mood does to how much she moves, and whether it is a good one.
const MOODS: Record<string, [energy: number, valence: number]> = {
  excited: [.5, .8], playful: [.35, .6], cheerful: [.2, .5], proud: [.15, .5], curious: [.15, .1],
  concerned: [-.1, -.5], calm: [-.4, .2], sleepy: [-.6, 0],
};
const unit = (n: number) => Math.max(0, Math.min(1, n));

/**
 * How she feels now: her character, the mood she was last put in as it wears off,
 * what just happened (`affect`, -1..1), and how long nobody has minded her.
 */
export function feeling(style: PersonalityStyle, { affect = 0, ignored = 0, now = Date.now() } = {}): Feeling {
  const { mood } = style, [lift, tone] = mood && MOODS[mood.name] || [0, 0];
  const strength = mood && mood.minutes > 0 ? unit(mood.intensity) * unit(1.5 * (1 - (now - mood.setAtMs) / (60000 * mood.minutes))) : 0;
  const energy = unit(.6 * style.movementEnergy + .4 * style.gestureFrequency + lift * strength + .3 * Math.abs(affect) * style.expressiveness);
  // The calm and the sleepy are content with nothing to do.
  const restless = lift < 0 ? 1 + 1.4 * lift * strength : 1;
  return { energy, valence: Math.max(-1, Math.min(1, tone * strength + affect)), boredom: unit((ignored - 180) / 420) * restless * (.4 + .6 * style.movementEnergy) };
}

/** Seconds between trips of her own: about eight minutes when calm, a little over one when she cannot keep still. */
export const between = ({ energy, boredom }: Feeling) => 750 * Math.exp(-2.3 * energy) * (1 - .45 * boredom);
/** Seconds to lie about in the air: long when calm. */
export const lounging = ({ energy }: Feeling) => 46 - 32 * energy;

export function createTrips(random = Math.random) {
  let next: number | null = null, last: TripKind | undefined;
  const wait = (now: number, feel: Feeling) => { next = now + between(feel) * (.7 + .6 * random()); };
  return {
    reset() { next = null; },
    /** She has just been on one, or was told to stop. */
    rest(now: number, feel: Feeling, longer = 0) { wait(now + longer, feel); },
    /** A trip when one is due. */
    pick(now: number, feel: Feeling): TripPlan | null {
      if (feel.energy <= 0) return null;
      if (next === null) { wait(now, feel); next! -= .4 * between(feel); return null; }
      if (now < next) return null;
      wait(now, feel);
      const { energy, boredom, valence } = feel, eager = unit((energy - .5) / .4);
      const table = ([
        ['near', .15 + 2.6 * eager + .8 * boredom], ['far', valence < 0 ? 2.5 : 1.4 - .9 * energy],
        ['around', .3 + energy + .8 * boredom], ['behind', 1 + 2 * boredom],
      ] as Array<[TripKind, number]>).filter(([kind]) => kind !== last);
      let roll = random() * table.reduce((sum, [, weight]) => sum + weight, 0);
      const kind = last = table.find(([, weight]) => (roll -= weight) <= 0)?.[0] ?? table[table.length - 1][0];
      const reach = unit((.25 + .75 * energy) * (.75 + .35 * random())), spare = random();
      if (kind === 'near') return { kind, reach: energy > .75 ? reach : Math.min(.4, reach), stay: 2.5 + 2.5 * spare, act: eager > .7 && valence > .2 ? 'burst' : 'close' };
      if (kind === 'far') return { kind, reach: Math.max(.5, 1 - .6 * energy), stay: .5 * lounging(feel) + 6 * spare, act: 'lounge' };
      return { kind, reach, stay: (kind === 'around' ? 9 : 6) + 5 * spare, act: 'lounge' };
    },
  };
}
