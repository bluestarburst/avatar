import assert from 'node:assert/strict';
import test from 'node:test';
import { loadTs } from './load-ts.mjs';

test('motions asked for in one go play in turn; a later request takes over', async () => {
  const { createMotionRequests } = await loadTs('motionRequests');
  const requests = createMotionRequests();
  assert.equal(requests.ask('wave', 10, false), 'wave');
  assert.equal(requests.ask('think', 10.1, true), undefined);
  assert.equal(requests.ask('pushups', 10.2, true), undefined);
  assert.equal(requests.next(), 'think');
  assert.equal(requests.ask('nod', 20, true), 'nod', 'a new request does not wait behind the old ones');
  assert.equal(requests.next(), undefined);
  requests.ask('clap', 20.5, true);
  requests.clear();
  assert.equal(requests.next(), undefined);
});
