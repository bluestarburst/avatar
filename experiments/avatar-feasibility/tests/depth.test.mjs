import test from 'node:test';
import assert from 'node:assert/strict';
import { loadTs } from './load-ts.mjs';
import { BUILTIN_MOTION_NAMES } from '../src/motionLibrary.mjs';

const { TRIPS, between, createTrips, feeling, inPlace, lounging } = await loadTs('depth');
const seeded = (seed = 5) => () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
const style = (energy, mood) => ({ gestureFrequency: energy, movementEnergy: energy, expressiveness: energy, mood: mood ? { name: mood, intensity: 1, setAtMs: 1000, minutes: 60 } : null });

/** What she does with four hours in one frame of mind. */
function hours(feel, random = seeded()) {
  const trips = createTrips(random), found = [];
  for (let t = 0; t < 4 * 3600; t++) { const trip = trips.pick(t, feel); if (trip) found.push(trip); }
  const share = kind => found.filter(t => t.kind === kind).length / found.length;
  return { found, share, minutes: 240 / found.length };
}

test('her mood lifts or settles her, and wears off', () => {
  const now = 1000, plain = feeling(style(.5), { now });
  assert.ok(feeling(style(.5, 'excited'), { now }).energy > plain.energy + .3);
  assert.ok(feeling(style(.5, 'calm'), { now }).energy < plain.energy - .3);
  assert.ok(feeling(style(.5, 'concerned'), { now }).valence < 0);
  assert.deepEqual(feeling(style(.5, 'excited'), { now: 1000 + 3600e3 }), plain);
  assert.ok(feeling(style(.5), { now, affect: .9 }).energy > plain.energy);
});

test('she gets bored when nobody minds her, unless she is calm', () => {
  assert.equal(feeling(style(.5), { ignored: 120 }).boredom, 0);
  const bored = feeling(style(.5), { ignored: 900 }).boredom;
  assert.ok(bored > .5);
  assert.ok(feeling(style(.5, 'calm'), { ignored: 900, now: 1000 }).boredom < .5 * bored);
});

test('calm trips are rare and quiet; excited ones are frequent and come right up', () => {
  const calm = hours({ energy: .15, valence: .2, boredom: 0 }), excited = hours({ energy: 1, valence: .8, boredom: 0 });
  assert.ok(calm.minutes > 6 && calm.minutes < 13, `${calm.minutes}`);
  assert.ok(excited.minutes > 1 && excited.minutes < 2, `${excited.minutes}`);
  assert.ok(excited.share('near') > calm.share('near') + .2);
  assert.ok(calm.found.filter(t => t.kind === 'near').every(t => t.reach <= .4), 'calm, she does not cover the screen');
  assert.ok(excited.found.some(t => t.act === 'burst'));
  assert.ok(lounging({ energy: .15 }) > 2 * lounging({ energy: 1 }));
});

test('bored, she goes off to play behind the windows sooner', () => {
  const idle = { energy: .5, valence: 0, boredom: 0 }, bored = { ...idle, boredom: 1 };
  assert.ok(between(bored) < .6 * between(idle));
  assert.ok(hours(bored).share('behind') > hours(idle).share('behind'));
});

test('trips are never the same twice running, and none is due without energy', () => {
  const { found } = hours({ energy: .6, valence: .2, boredom: .3 });
  for (let i = 1; i < found.length; i++) assert.notEqual(found[i].kind, found[i - 1].kind);
  for (const { stay, reach } of found) assert.ok(stay >= 2 && stay < 40 && reach >= 0 && reach <= 1);
  assert.equal(hours({ energy: 0, valence: 0, boredom: 1 }).found.length, 0);
});

test('every trip has a motion to stand in for it, and can be asked for by name', () => {
  for (const [name, plan] of Object.entries(TRIPS)) {
    assert.ok(BUILTIN_MOTION_NAMES.includes(name), name);
    assert.equal(inPlace(plan), name);
  }
  assert.equal(inPlace({ ...TRIPS['come-close'], act: 'burst' }), 'cheer');
});
