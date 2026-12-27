import test from 'node:test';
import assert from 'node:assert/strict';
import { loadTs } from './load-ts.mjs';
import { seededRandom } from '../src/liveliness.mjs';

const { AT_GLASS, PLACES, createGlances, createSpace, feeling, nearnessOf, staying, workOf } = await loadTs('space');
const calm = { energy: .2, valence: .2, boredom: 0 }, lively = { energy: .9, valence: .6, boredom: 0 };
/** Every place she took over `seconds`, a second at a time. */
function live(space, from, seconds, now) {
  const spots = [];
  for (let t = from; t < from + seconds; t++) {
    const spot = space.step(t, typeof now === 'function' ? now(t) : now);
    if (spot && spot.id !== spots.at(-1)?.id) spots.push({ ...spot, t, doing: space.doing });
  }
  return spots;
}

test('how large she looks follows from her distance alone', () => {
  assert.equal(nearnessOf(1, 1, 400), 1);
  assert.equal(nearnessOf(1, 2, 400), .5);
  assert.equal(nearnessOf(1, .2, 400), AT_GLASS, 'the glass stops her');
  assert.ok(Math.abs(nearnessOf(.5, 10, 400) - .22) < 1e-9, 'never too far off to be seen');
  assert.equal(nearnessOf(.1, 2, 400), .1, 'nor nearer for that than she usually is');
});

test('a mood sets how much she moves and wears off', () => {
  const now = 1e9, style = { movementEnergy: .5, gestureFrequency: .5, expressiveness: .5 };
  const with_ = (name, ago) => feeling({ ...style, mood: { name, intensity: 1, minutes: 60, setAtMs: now - ago * 60000 } }, { now });
  const plain = feeling(style, { now });
  assert.ok(with_('excited', 0).energy > plain.energy && with_('calm', 0).energy < plain.energy);
  assert.equal(with_('excited', 60).energy, plain.energy);
  assert.ok(with_('concerned', 0).valence < 0);
  assert.equal(feeling(style, { ignored: 60, now }).boredom, 0);
  assert.ok(feeling(style, { ignored: 900, now }).boredom > .5);
});

test('left to herself she stays in one place for minutes, longer when calm', () => {
  for (const [feel, least, most] of [[calm, 700, 1500], [lively, 240, 700]]) {
    assert.ok(staying(feel) > least && staying(feel) < most);
    const spots = live(createSpace(seededRandom(7)), 0, 6 * 3600, { doing: null, feel, free: true });
    const own = spots.filter(s => ['open', 'seat', 'back'].includes(s.place)), waits = own.slice(1).map(s => s.t - spots[spots.indexOf(s) - 1].t);
    assert.ok(waits.every(w => w >= 40), String(Math.min(...waits)));
    assert.ok(6 * 3600 / spots.length > least * .6, `${spots.length} moves in six hours`);
  }
});

test('she never pretends to work, and has a corner for when she does', () => {
  const space = createSpace(seededRandom(3)), idle = live(space, 0, 8 * 3600, { doing: null, feel: lively, free: true });
  assert.ok(idle.every(s => !['studying', 'making', 'sleeping'].includes(s.doing)));
  assert.equal(workOf('writing'), 'making'); assert.equal(workOf('reading'), 'studying'); assert.equal(workOf(null), null);
  let t = 8 * 3600;
  assert.equal(live(space, t, 5, { doing: 'studying', feel: lively, free: true }).at(-1)?.place !== 'corner', true, 'not for a moment of it');
  assert.equal(live(space, t += 5, 10, { doing: 'studying', feel: lively, free: true }).at(-1).place, 'corner');
  const there = space.spot.id;
  live(space, t += 10, 1200, { doing: 'studying', feel: lively, free: true });
  assert.equal(space.spot.id, there, 'and stays for all of it');
  live(space, t += 1200, 20, { doing: null, feel: lively, free: true });
  assert.equal(space.spot.id, there, 'without leaving the moment it is over');
});

test('talking brings her back from far off, and leaves her where she is otherwise', () => {
  for (let seed = 1; seed < 20; seed++) {
    const space = createSpace(seededRandom(seed));
    const spots = live(space, 0, 7200, { doing: null, feel: calm, free: true }), before = spots.at(-1), t = 7200;
    space.step(t, { doing: 'talking', feel: calm, free: true });
    assert.ok(!['back', 'corner', 'behind'].includes(space.spot.place));
    if (['seat', 'open', 'near'].includes(before.place)) assert.equal(space.spot.id, before.id);
  }
});

test('asked somewhere she goes, stays as long as asked, and goes back', () => {
  const space = createSpace(seededRandom(5)), now = { doing: null, feel: calm, free: true };
  live(space, 0, 3600, now);
  const before = space.spot, at = 3600;
  const asked = space.visit(PLACES['come-close'], at);
  assert.deepEqual([asked.place, asked.act], ['near', 'close']);
  assert.equal(space.step(at + 40, { ...now, doing: 'talking' }).id, asked.id);
  const back = space.step(at + 46, now);
  assert.ok(back.id > asked.id);
  assert.deepEqual([back.place, back.away], before ? [before.place, before.away] : ['seat', 1]);
});

test('sent far off, she comes back when she is next talked to', () => {
  const space = createSpace(seededRandom(3)), at = 100, now = { doing: null, feel: lively, free: true };
  space.step(at, { ...now, doing: 'talking' });
  // Asked in the middle of a conversation: that is not a reason to turn straight round.
  const far = space.visit(PLACES['go-far'], at + 1);
  assert.equal(space.step(at + 60, { ...now, doing: 'talking' }).id, far.id);
  assert.equal(space.step(at + 120, now).id, far.id);
  assert.ok(!['back', 'corner', 'behind'].includes(space.step(at + 130, { ...now, doing: 'talking' }).place));
  assert.equal(space.visiting, false);
});

test('put somewhere by the person, she stays there', () => {
  const space = createSpace(seededRandom(9));
  live(space, 0, 3600, { doing: null, feel: lively, free: true });
  space.put(3600, lively, 600);
  assert.equal(space.spot, null);
  assert.equal(live(space, 3600, 600, { doing: null, feel: lively, free: true }).length, 0);
  assert.equal(live(createSpace(seededRandom(9)), 0, 7200, { doing: null, feel: { ...calm, energy: 0 }, free: true }).length, 0, 'told not to move, she does not');
});

test('she looks at the person\'s pointer or window now and then, briefly, and seldom while busy', () => {
  const share = (doing, seen = { cursor: true, window: true }) => {
    const glances = createGlances(seededRandom(2)); let looking = 0; const kinds = new Set();
    for (let t = 0; t < 36000; t++) { const g = glances.sample(t / 5, doing, seen); if (g) { looking++; kinds.add(g.at); assert.ok(g.until - g.start <= 4); } }
    return { share: looking / 36000, kinds };
  };
  const company = share('company');
  assert.ok(company.share > .02 && company.share < .12, String(company.share));
  assert.equal(company.kinds.size, 2);
  assert.ok(share('studying').share < company.share / 2);
  assert.equal(share('talking').share, 0);
  assert.equal(share('company', { cursor: false, window: false }).share, 0);
});

test('free floating requests a window-aware spot once and respects manual placement', () => {
  const space = createSpace();
  const input = { free: true, floating: true, doing: null, feel: lively };
  assert.equal(space.step(0, input), null);
  assert.equal(space.step(2, { ...input, free: false }), null);
  assert.equal(space.step(3, input), null);
  const spot = space.step(6, input);
  assert.equal(spot.place, 'open');
  assert.equal(space.step(15, input), spot);
  const manual = createSpace();
  manual.put(0, lively);
  assert.equal(manual.step(1, input), null);
  assert.equal(manual.step(10, input), null);
});

test('explicit depth outlasts motions, speech and autonomous timers until released', () => {
  const space = createSpace();
  const input = { free: true, doing: null, feel: lively };
  const far = space.hold(PLACES['go-far'], 0);
  assert.equal(space.step(900, { ...input, doing: 'talking' }), far);
  assert.equal(space.step(7200, input), far);
  space.put(7201, lively);
  assert.equal(space.step(7202, input), null);
});
