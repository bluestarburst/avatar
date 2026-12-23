import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFaceDirector } from '../src/drawnFace.ts';

const ALL = ['neutral', 'blink', 'talk_a', 'talk_o', 'smug', 'laugh', 'shy', 'love', 'crying', 'star', 'hollow', 'shout', 'pout', 'deadpan', 'gasp'];
const rest = { values: {}, phase: 'idle', sleeping: false, dragging: false, speaking: false, scene: null, yaw: 0, pitch: 0 };
const settle = (face, from, state, seconds = 1) => {
  let frame;
  for (let t = from; t <= from + seconds; t += 1 / 60) frame = face.step(t, { ...rest, ...state });
  return frame;
};

test('each situation shows its own drawing and rest returns to neutral', () => {
  const cases = [
    [{ dragging: true }, 'gasp'], [{ sleeping: true }, 'blink'], [{ phase: 'error' }, 'crying'], [{ phase: 'thinking' }, 'deadpan'],
    [{ scene: 'peek' }, 'smug'], [{ scene: 'pull' }, 'pout'], [{ values: { happy: .9 } }, 'laugh'], [{}, 'neutral'],
  ];
  const face = createFaceDirector(ALL);
  cases.forEach(([state, expected], index) => assert.equal(settle(face, index * 2, state).face, expected));
});

test('a touch reaction outranks the resting mood, then lets go', () => {
  const face = createFaceDirector(ALL);
  settle(face, 0, { phase: 'thinking' });
  face.react('pat', 1);
  assert.equal(settle(face, 1.01, { phase: 'thinking' }, 1).face, 'love');
  assert.equal(settle(face, 3.1, { phase: 'thinking' }).face, 'deadpan');
});

test('an expression arrives over three held drawings and flickering input cannot strobe it', () => {
  const face = createFaceDirector(ALL);
  settle(face, 0, {});
  const seen = new Set();
  for (let t = 1.1; t < 1.5; t += 1 / 60) seen.add(face.step(t, { ...rest, phase: 'error' }).mix);
  assert.deepEqual([...seen], [.45, .85, 1]);
  let changes = 0, last = 'crying';
  for (let i = 0; i < 120; i++) {
    const next = face.step(3 + i / 60, { ...rest, phase: i % 2 ? 'error' : 'thinking' }).face;
    if (next !== last) changes++;
    last = next;
  }
  assert.ok(changes <= 9, `${changes} changes in two seconds`);
});

test('speech moves only the mouth, over any mood, and closes afterwards', () => {
  const face = createFaceDirector(ALL);
  const open = settle(face, 0, { phase: 'thinking', speaking: true, values: { aa: .8 } });
  assert.deepEqual([open.face, open.mouth, open.mouthOn], ['deadpan', 'talk_a', 1]);
  assert.equal(settle(face, 2, { phase: 'thinking', speaking: true, values: { oh: .8 } }).mouth, 'talk_o');
  assert.equal(settle(face, 4, { phase: 'thinking' }).mouthOn, 0);
});

test('a motion can ask for a face, its strength and its side, but sleep and being picked up win', () => {
  const face = createFaceDirector([...ALL, 'wink']);
  const asked = { smug: -.9, star: .3 };
  const smug = settle(face, 0, { asked, phase: 'error' });
  assert.deepEqual([smug.face, smug.strength], ['smug', -.9]);
  assert.equal(settle(face, 2, { asked, dragging: true }).face, 'gasp');
  assert.equal(settle(face, 4, { asked, sleeping: true }).face, 'blink');
  assert.equal(settle(face, 6, { asked: { wink: 1 } }).face, 'wink');
  assert.equal(settle(face, 8, { asked: { wink: .1 } }).face, 'neutral');
});

test('a face without a drawing shows its nearest one', () => {
  const face = createFaceDirector(ALL);
  assert.equal(settle(face, 0, { asked: { wink: 1 } }).face, 'smug');
  assert.equal(settle(face, 2, { asked: { smile: 1 } }).face, 'laugh');
});

test('blinks skip drawings whose eyes are already closed, and gaze stays inside the eye', () => {
  const face = createFaceDirector(ALL);
  assert.equal(settle(face, 0, { values: { blink: 1 } }).blink, 1);
  assert.equal(settle(face, 2, { values: { blink: 1, happy: 1 } }).blink, 0);
  const far = settle(face, 4, { yaw: 90, pitch: -90 });
  assert.ok(far.gazeX <= .021 && far.gazeY >= -.014);
});

test('a pack with only the required drawings falls back to neutral', () => {
  const face = createFaceDirector(['neutral', 'blink']);
  assert.equal(settle(face, 0, { phase: 'error', speaking: true, values: { aa: 1 } }).face, 'neutral');
});
