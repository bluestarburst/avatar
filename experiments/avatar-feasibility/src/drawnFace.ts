/** Chooses which drawing shows, from the same expression values, speech and gaze that
 * drive the 3D face. Pure state: no clock, randomness or rendering of its own. */
export interface DrawnFaceState {
  values: Record<string, number>;
  /** Faces a motion asks for by name, -1 to 1. Below zero mirrors a one-sided face. */
  asked?: Record<string, number>;
  phase: string;
  sleeping: boolean;
  dragging: boolean;
  speaking: boolean;
  scene: string | null;
  /** Eye direction in degrees. */
  yaw: number; pitch: number;
}
export interface DrawnFaceFrame {
  from: string; face: string; mix: number;
  /** How strongly, below zero for the mirrored side. */
  strength: number;
  mouthFrom: string; mouth: string; mouthMix: number; mouthOn: number;
  blink: number; gazeX: number; gazeY: number;
}

const REACTIONS: Record<string, [face: string, seconds: number]> = {
  pat: ['love', 2], poke: ['pout', 1.5], cheer: ['star', 2.2], fall: ['gasp', 1.2], land: ['laugh', 1],
  wake: ['gasp', .7], delight: ['laugh', 1.8], concern: ['shy', 1.9], curious: ['star', 1.1],
};
/** A new expression arrives over three drawings at 12 per second, like held anime frames. */
const FRAME = 1 / 12, STEPS = [.45, .85, 1];
/** Whole-face drawings whose skin tone or tears a separate mouth or lid would cut through. */
const WHOLE = new Set(['hollow']);
const CLOSED = new Set(['blink', 'laugh']);
/** What stands in for a face this model has no drawing of. */
const INSTEAD: Record<string, string> = { wink: 'smug', smile: 'laugh' };

export function createFaceDirector(available: readonly string[]) {
  const has = (name: string) => available.includes(name);
  const pick = (name: string) => has(name) ? name : has(INSTEAD[name]) ? INSTEAD[name] : 'neutral';
  let from = 'neutral', face = 'neutral', changedAt = -Infinity;
  let mouthFrom = 'neutral', mouth = 'neutral', mouthAt = -Infinity;
  let reaction: { face: string; until: number } | null = null;

  let strength = 1;
  const strongest = ({ asked = {} }: DrawnFaceState) => Object.keys(asked).filter((name) => Math.abs(asked[name]) > .2).sort((a, b) => Math.abs(asked[b]) - Math.abs(asked[a]))[0];
  function choose(state: DrawnFaceState): string {
    const { values, phase } = state;
    if (state.sleeping) return 'blink';
    if (state.dragging) return 'gasp';
    const asked = strongest(state);
    if (asked) return asked;
    if (reaction) return reaction.face;
    if (phase === 'error') return 'crying';
    if ((values.angry ?? 0) > .3) return values.angry > .7 ? 'shout' : 'pout';
    if ((values.sad ?? 0) > .3) return values.sad > .7 ? 'crying' : 'shy';
    if ((values.surprised ?? 0) > .45) return 'gasp';
    if ((values.happy ?? 0) > .55) return 'laugh';
    if (state.scene === 'peek' || state.scene === 'close') return 'smug';
    if (state.scene === 'hang') return 'laugh';
    if (state.scene === 'pull') return 'pout';
    if (phase === 'thinking' || phase === 'working') return 'deadpan';
    return 'neutral';
  }

  return {
    react(kind: string, elapsed: number) {
      const next = REACTIONS[kind];
      if (next) reaction = { face: pick(next[0]), until: elapsed + next[1] };
    },
    step(elapsed: number, state: DrawnFaceState): DrawnFaceFrame {
      if (reaction && elapsed >= reaction.until) reaction = null;
      const next = pick(choose(state));
      const wanted = state.asked?.[strongest(state) ?? ''];
      // Hold each drawing for at least three frames so mixed signals never flicker.
      if (next !== face && elapsed - changedAt >= FRAME * STEPS.length) { from = face; face = next; changedAt = elapsed; strength = 1; }
      if (next === face && wanted !== undefined && !state.dragging && !state.sleeping) strength = wanted;
      const mix = STEPS[Math.min(STEPS.length - 1, Math.max(0, Math.floor((elapsed - changedAt) / FRAME)))];
      const { values } = state;
      const round = Math.max(values.ou ?? 0, values.oh ?? 0), wide = Math.max(values.aa ?? 0, values.ih ?? 0, values.ee ?? 0);
      const shape = Math.max(round, wide) < .12 ? 'neutral' : round > wide ? pick('talk_o') : pick('talk_a');
      if (shape !== mouth && elapsed - mouthAt >= FRAME * .75) { mouthFrom = mouth; mouth = shape; mouthAt = elapsed; }
      const whole = WHOLE.has(face) || WHOLE.has(from) && mix < 1;
      const speaking = state.speaking || mouth !== 'neutral';
      const limit = (value: number, range: number) => Math.max(-range, Math.min(range, value));
      return {
        from, face, mix, strength, mouthFrom, mouth,
        mouthMix: elapsed - mouthAt < FRAME * .5 ? .6 : 1,
        mouthOn: speaking && !whole ? 1 : 0,
        blink: whole || CLOSED.has(face) ? 0 : (values.blink ?? 0) > .75 ? 1 : (values.blink ?? 0) > .35 ? .6 : 0,
        gazeX: limit(state.yaw, 15) / 15 * .021, gazeY: limit(state.pitch, 12) / 12 * .014,
      };
    },
  };
}
