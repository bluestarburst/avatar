import type { PersonalityStyle } from './personality.js';

/**
 * Where she is in the room behind the screen, and why.
 *
 * The screen is a window onto a deep room, and how large she looks follows from how
 * far off she is in it and from nothing else. `nearness` is one over that distance:
 * twice as far is half as near, and looks half as tall. She always has a place and a reason
 * to be there, and moves when the reason changes. This decides on the place; native
 * movement knows the real windows and finds the spot (placement/locomotion/away.rs).
 */

/** Right up at the glass. */
export const AT_GLASS = 3;
/** She never goes so far off that nobody can see what she is up to, in CSS pixels. */
const SMALLEST = 88;
/** How near she is at `away` times her usual distance. */
export const nearnessOf = (home: number, away: number, tallAt1: number) =>
  Math.min(AT_GLASS, Math.max(home / away, Math.min(home, SMALLEST / tallAt1)));

/** Kinds of place. `seat` is any window's edge or the taskbar; the others are in mid-air. */
export type Place = 'seat' | 'open' | 'corner' | 'back' | 'near' | 'behind';
/** What she is about, in the plainest terms. */
export type Doing = 'talking' | 'company' | 'studying' | 'making' | 'musing' | 'playing' | 'visiting' | 'sleeping';
/** What she does right up close. */
export type Act = 'close' | 'scold' | 'burst';
/** `away` multiplies how far off she usually is: above 1 is further. */
export interface Spot { id: number; place: Place; away: number; act?: Act }
export interface Plan { place: Place; away: number; act?: Act; /** Seconds. */ stay: number }

/** Places by name, for whoever directs her: her own cues, the menu, or an agent. */
export const PLACES: Record<string, Plan & { label: string }> = {
  'come-close': { label: 'Coming closer', place: 'near', away: .2, act: 'close', stay: 45 },
  'go-far': { label: 'Going far off', place: 'back', away: 2.1, stay: 600 },
  hide: { label: 'Hiding behind a window', place: 'behind', away: 1.1, stay: 90 },
  scold: { label: 'Telling you off', place: 'near', away: .22, act: 'scold', stay: 5.5 },
  burst: { label: 'Too pleased to keep still', place: 'near', away: .25, act: 'burst', stay: 5 },
};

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

/** Seconds to lie about in the air: long when calm. */
export const lounging = ({ energy }: Feeling) => 46 - 32 * energy;
/** Seconds in one place when nothing changes: twenty minutes when calm, about five when she cannot keep still. */
export const staying = ({ energy, boredom }: Feeling) => 60 * (20 - 14 * unit(energy)) * (1 - .3 * boredom);

/** The words for her own work (`avatar background`) that are done with the hands rather than the eyes. */
const HANDS = new Set(['writing', 'tinkering']);
/** What she is about while her own work runs. Nothing here is acted out unless it really does. */
export const workOf = (word: string | null | undefined): Doing | null => !word ? null : HANDS.has(word) ? 'making' : 'studying';

export interface Now {
  /** Set by what is really going on; without it she pleases herself. */
  doing: Doing | null;
  feel: Feeling;
  /** She may go somewhere by herself. */
  free: boolean;
  floating?: boolean;
}

/** Too far from the person to talk with. */
const AWAY = new Set<Place>(['back', 'corner', 'behind']);
/** Seconds something has to have been going on before she goes somewhere for it. */
const SETTLE = 6;

export function createSpace(random = Math.random, firstId = 1) {
  let id = firstId, spot: Spot | null = null, doing: Doing = 'company', until: number | null = null;
  let initial = true, floatingSince: number | null = null;
  let since = 0, cause: Doing | null = null;
  let visit: { at: number; until: number; back: Spot | null; doing: Doing } | null = null;
  const go = (place: Place, away: number, act?: Act): Spot => spot = { id: ++id, place, away, ...(act ? { act } : {}) };
  const stay = (now: number, feel: Feeling) => { until = now + staying(feel) * (.75 + .5 * random()); };

  /** Something else to be about while nothing calls for her. */
  function please(now: number, feel: Feeling) {
    const { energy, valence, boredom } = feel;
    const table = ([
      ['company', 3], ['musing', 1.6 + (valence < 0 ? 1.5 : 0) + 1.2 * (1 - energy)],
      ['playing', .3 + 1.4 * boredom], ['visiting', valence > 0 && energy > .5 ? .4 + energy : 0],
    ] as Array<[Doing, number]>).filter(([kind]) => kind !== doing || kind === 'company');
    let roll = random() * table.reduce((sum, [, weight]) => sum + weight, 0);
    doing = table.find(([, weight]) => (roll -= weight) <= 0)?.[0] ?? 'company';
    stay(now, feel);
    if (doing === 'company') { if (random() < .55) go('seat', 1); else go('open', 1.1); }
    else if (doing === 'musing') go('back', 1.8 + .4 * random());
    else if (doing === 'playing') { go('behind', 1.1); until = now + 60 + 60 * random(); }
    else { go('near', .7); until = now + 40 + 40 * random(); }
  }
  /** Somewhere to be with the person again, after being off on her own. */
  const comeBack = () => { if (spot && AWAY.has(spot.place)) go(random() < .6 ? 'seat' : 'open', 1); };

  return {
    get spot() { return spot; },
    get doing() { return doing; },
    /** An explicit location persists until released. Conversation cues use finite visits. */
    hold(plan: Plan, now: number) { return this.visit({ ...plan, stay: Infinity }, now); },
    visit(plan: Plan, now: number) {
      initial = false;
      visit = { at: now, until: now + plan.stay, back: visit ? visit.back : spot, doing: visit ? visit.doing : doing };
      return go(plan.place, plan.away, plan.act);
    },
    get visiting() { return Boolean(visit); },
    /** She is somewhere she did not choose: the person put her there, or sent her away. She stays. */
    put(now: number, feel: Feeling, longer = 0) { initial = false; spot = null; visit = null; doing = 'company'; stay(now + longer, feel); },
    step(now: number, { doing: called, feel, free, floating }: Now): Spot | null {
      if (until === null) until = now + .5 * staying(feel);
      if (called !== cause) { cause = called; since = now; }
      floatingSince = floating && free && !called ? floatingSince ?? now : null;
      if (!free) return spot;
      if (initial && floatingSince !== null && now - floatingSince >= 3 && feel.energy > 0) {
        initial = false;
        if (!spot) return go('open', 1);
      }
      if (visit) {
        // Sent far off or hiding, she comes back as soon as she is talked to.
        const spoken = Number.isFinite(visit.until) && called === 'talking' && since > visit.at && spot && AWAY.has(spot.place);
        if (now < visit.until && !spoken) return spot;
        const { back, doing: before } = visit;
        visit = null; doing = spoken ? 'talking' : before;
        if (spoken && back && AWAY.has(back.place)) return go('open', 1);
        // Where she was, or down on an edge.
        spot = back ? { ...back, id: ++id } : { id: ++id, place: 'seat', away: 1 };
        return spot;
      }
      if (called) {
        if (called === doing || now - since < (called === 'talking' ? 0 : SETTLE)) return spot;
        doing = called;
        if (called === 'talking') comeBack();
        else if (called === 'studying') go('corner', 1.35);
        else if (called === 'making') go('corner', 1.2);
        else if (called === 'sleeping' && spot && spot.place !== 'seat') go('seat', 1);
        // She does not leave the moment it is over.
        until = now;
        return spot;
      }
      if (doing === 'talking' || doing === 'studying' || doing === 'making' || doing === 'sleeping') {
        const before = doing;
        doing = 'company';
        if (before === 'talking' || before === 'sleeping') stay(now, feel); else until = now + 30 + 60 * random();
        return spot;
      }
      if (feel.energy > 0 && now >= until) please(now, feel);
      return spot;
    },
  };
}

/**
 * What catches her eye while she keeps to herself: now and then the person's pointer or
 * the window they are in, for a few seconds. She is company, not a camera on them.
 */
export function createGlances(random = Math.random) {
  let next: number | null = null, glance: { at: 'cursor' | 'window'; start: number; until: number } | null = null;
  const every: Partial<Record<Doing, number>> = { company: 45, visiting: 14, playing: 12, studying: 200, making: 200, musing: 260 };
  return {
    reset() { next = null; glance = null; },
    sample(now: number, doing: Doing, { cursor, window }: { cursor: boolean; window: boolean }) {
      if (glance && now >= glance.until) glance = null;
      const mean = every[doing];
      if (!mean) { next = null; return glance = null; }
      if (next === null || next > now + 2 * mean) next = now + mean * (.5 + random());
      if (!glance && now >= next) {
        next = now + mean * (.5 + random());
        const at = cursor && (!window || random() < .65) ? 'cursor' : window ? 'window' : null;
        if (at) glance = { at, start: now, until: now + 1.6 + 2.4 * random() };
      }
      return glance;
    },
  };
}
