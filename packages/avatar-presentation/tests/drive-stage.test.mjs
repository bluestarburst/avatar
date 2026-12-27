import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import { DRIVE_LIBRARY } from '../src/motionLibrary.mjs';
import { airborne, normalizeMotion, sampleMotionScript } from '../src/motionScript.mjs';

const source = fs.readFileSync(new URL('../src/driveStage.ts', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } });
const { createDrive, driveAct, DRIVE_POISED } = await import('data:text/javascript;base64,' + Buffer.from(outputText).toString('base64'));
const step = (stage, action = 'click') => ({ stage, action, found: true, precise: true });

test('she poises over a control until Hermes says it happened, then acts once she is there', () => {
  const drive = createDrive();
  const run = (from, to, arrived, busy = true) => { for (let t = from; t < to; t += 1 / 60) drive.tick(t, 1 / 60, 1.5, arrived, busy); };
  drive.show(step('aim'), 0);
  run(0, 2, false);
  assert.equal(drive.clock, 0, 'waits until she arrives');
  run(2, 5, true);
  assert.equal(drive.clock, DRIVE_POISED);
  assert.equal(drive.acted, -Infinity, 'nothing is shown as done before it is');
  drive.show(step('done'), 5);
  assert.equal(drive.serial, 1, 'the same act carries on');
  run(5, 5.4, true);
  assert.ok(drive.acted > 5 && drive.acted < 5.3);
  run(5.4, 7, true);
  assert.equal(drive.clock, 1);
  drive.show(step('aim'), 7);
  assert.deepEqual([drive.serial, drive.clock], [2, 0], 'a second click plays again');
  drive.show(step('failed'), 8);
  run(8, 9, true);
  assert.ok(drive.acted < 6, 'a failed click never lands');
});

test('she goes home soon after the run ends, and in the end without being told', () => {
  const drive = createDrive();
  drive.show(step('done'), 0);
  for (let t = 0; t < 60; t += .1) drive.tick(t, .1, 1, true, true);
  assert.ok(drive.step, 'stays through a long think');
  drive.tick(60, .1, 1, true, false); drive.tick(64, .1, 1, true, true);
  assert.ok(drive.step, 'this chat pausing does not end a teammate\'s work');
  drive.show({ stage: 'end', found: false }, 64); drive.tick(66.5, .1, 1, true, true);
  assert.ok(drive.step);
  drive.tick(67.5, .1, 1, true, true);
  assert.equal(drive.step, null);
  drive.show(step('aim'), 100); drive.tick(144, .1, 1, true, false);
  assert.ok(drive.step, 'a teammate can work while this chat is idle');
  drive.tick(145.1, .1, 1, true, false);
  assert.equal(drive.step, null);
  drive.show(step('done'), 150); drive.show({ stage: 'end', found: false }, 150.2); drive.tick(154, .1, 1, false, false);
  assert.ok(drive.step, 'still on her way to show the last act');
  drive.tick(158.3, .1, 1, false, false);
  assert.equal(drive.step, null);
  drive.show(step('aim'), 200); drive.show({ stage: 'aim', action: 'click', found: false, precise: false }, 201);
  assert.equal(drive.step, null, 'nothing to stand beside');
});

test('every action has a valid motion whose hand is on the spot while it waits', () => {
  const library = new Map(DRIVE_LIBRARY.map(script => [script.name, normalizeMotion(script)]));
  for (const action of ['capture', 'click', 'double_click', 'right_click', 'middle_click', 'drag', 'resize', 'carry', 'scroll', 'type', 'key', 'set_value', 'focus_app']) {
    const motion = library.get(driveAct({ action }).motion);
    assert.ok(motion && airborne(motion), action);
    if (!['drive-tap', 'drive-drag', 'drive-scroll'].includes(motion.name)) continue;
    const poised = sampleMotionScript(motion, motion.duration * DRIVE_POISED);
    assert.equal(poised.hands.left.to.at, 'target');
    assert.ok(poised.hands.left.weight > .99);
  }
  assert.equal(driveAct({ action: 'scroll', direction: 'up' }).motion, 'drive-scroll-up');
  const tap = library.get('drive-tap');
  assert.deepEqual(sampleMotionScript(tap, tap.duration * .55).hands.left.to.offset, [0, 0, 0], 'touches it');
});

test('both takes hold the target through contact and have distinct poses', () => {
  for (const action of ['click','drag','resize','carry']) {
    const name=driveAct({action}).motion;
    const poses=[name,name+'-skip'].map(id=>{
      const script=normalizeMotion(DRIVE_LIBRARY.find(m=>m.name===id));
      const pose=sampleMotionScript(script,script.duration*.52);
      assert.equal(pose.hands.left.to.at,'target');
      assert.deepEqual(pose.hands.left.to.offset,[0,0,0]);
      return pose.bones;
    });
    assert.notDeepEqual(...poses);
  }
});
