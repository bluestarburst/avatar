import test from 'node:test';
import assert from 'node:assert/strict';
import { catalogue, internalMotions } from '../scripts/review-gallery.mjs';
import { makeGallery } from '../scripts/review-gallery-viewer.mjs';
import * as library from '../src/motionLibrary.mjs';

const { MOTION_LIBRARY, TRAVEL_LIBRARY, ACT_LIBRARY, DRIVE_LIBRARY, FLOATING } = library;
const internal = internalMotions(library);
const names = clips => clips.map(clip => clip.name ?? clip.input);

test('the gallery lists every shipped motion once, with both seats', () => {
  const clips = catalogue(MOTION_LIBRARY, internal);
  const list = names(clips);
  assert.equal(new Set(list).size, list.length);
  for (const motion of [...internal, ...MOTION_LIBRARY]) assert.equal(clips.find(c => c.input === motion.name).script, motion);
  assert.deepEqual(names(clips.filter(c => c.placement === 1 && c.input === 'idle')), ['sitting', 'sitting alternate']);
});

test('flight keeps airborne, depth and rest clips and leaves out desk activity', () => {
  const list = names(catalogue(MOTION_LIBRARY, internal, true));
  for (const motion of [...TRAVEL_LIBRARY, ...ACT_LIBRARY, FLOATING]) assert.ok(list.includes(motion.name), motion.name);
  for (const name of ['cloud', 'sitting', 'float']) assert.ok(list.includes(name), name);
  for (const name of [...DRIVE_LIBRARY.map(m => m.name), 'type']) assert.ok(!list.includes(name), name);
});

test('the gallery identifies its reviewed source safely', () => {
  const html = makeGallery([{name:'float',group:'Flight',count:1,video:''}],24,'avatar · abc123 + edits</script>');
  assert.ok(html.includes('avatar · abc123 + edits'));
  assert.equal(html.match(/<\/script>/g).length,2);
});
