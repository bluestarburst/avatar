import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import ts from 'typescript';
import { Window } from 'happy-dom';
import * as THREE from 'three';

let tempId = 0;
async function loadModule(rel) {
  const file = new URL(`./.seq-${process.pid}-${++tempId}.mjs`, import.meta.url);
  writeFileSync(file, ts.transpileModule(readFileSync(new URL(rel, import.meta.url), 'utf8'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  }).outputText);
  try { return await import(file.href); } finally { unlinkSync(file); }
}

const { createActivityMemory, createSupportTracker, createBodyDirector, createBudget } = await loadModule('../src/embodiment.ts');
const { createLife } = await loadModule('../src/life.ts');
const { createPerformance, sampleReveal } = await loadModule('../src/performance.ts');
const { createPointingRig } = await loadModule('../src/pointingPose.ts');

function makeRig() {
  const root = new THREE.Group(), nodes = new Map();
  const bone = (name, parent, pos) => {
    const b = new THREE.Bone(); b.name = name; b.position.set(...pos);
    parent.add(b); nodes.set(name, b); return b;
  };
  const hips = bone('hips', root, [0, 1, 0]), chest = bone('chest', hips, [0, .4, 0]);
  bone('head', chest, [0, .3, 0]);
  for (const [side, sign] of [['left', 1], ['right', -1]]) {
    const u = bone(side + 'UpperArm', chest, [sign * .2, .05, 0]);
    const l = bone(side + 'LowerArm', u, [sign * .3, 0, 0]);
    bone(side + 'Hand', l, [sign * .27, 0, 0]);
  }
  root.updateMatrixWorld(true);
  return createPointingRig(n => nodes.get(n) ?? null);
}

// Deterministic P2.1 fixture connecting activity memory, life director, body
// director, support tracker, arm rig and reply presentation with inference off.
function createSequenceHarness(t) {
  const win = new Window(), doc = win.document;
  const root = doc.createElement('section');
  doc.body.append(root);
  const style = { movementEnergy: .7, gestureFrequency: .7, expressiveness: .8 };
  const life = createLife(() => .2);
  const memory = createActivityMemory();
  const supports = createSupportTracker();
  const budget = createBudget();
  const body = createBodyDirector(() => .4, budget);
  const rig = makeRig();
  const trace = [];
  const cues = [];
  let now = 0, phase = 'idle', typingUntil = 0, currentActivity = null, activeCue = null, support = null;
  const state = {
    activity: { phase: 'idle' },
    workspace: { activeConversationId: 'c', projections: { c: { messages: [] } } },
  };
  const stage = createPerformance(root, {
    snapshot: () => state,
    actor: () => ({ x: 40, y: 100, width: 120, height: 260 }),
    blocked: () => phase !== 'idle',
    cue: cue => {
      activeCue = cue;
      cues.push(cue);
      if (cue?.reveal) trace.push(`reveal:${cue.reveal.contact}`);
      else if (cue === null) { rig.reset(); trace.push('reveal:cleared'); }
    },
    canReach: () => true,
    energy: () => style.expressiveness,
    changed() {},
  });
  stage.viewport({ x: 0, y: 0, width: 1080, height: 600 });
  t.after(async () => { stage.dispose(); await win.happyDOM.close(); });

  function step(dt) {
    now += dt;
    const recovering = supports.recovering(now);
    const lean = supports.lean(now);
    body.step({
      now, clockMs: now * 1000, style, supported: Boolean(support),
      blocked: now < typingUntil, busy: phase !== 'idle' || Boolean(activeCue),
      guide: false, card: Boolean(activeCue),
    });
    if (phase !== 'idle' || now < typingUntil || activeCue) {
      if (currentActivity) {
        const offset = currentActivity.offset + (now - currentActivity.startedAt);
        memory.pause(now, { name: currentActivity.name, until: currentActivity.until }, offset);
        trace.push(`activity:paused:${currentActivity.name}@${offset.toFixed(2)}`);
        currentActivity = null;
      } else {
        memory.pause(now, null, 0);
      }
    } else if (!currentActivity) {
      const resumed = memory.resume(now);
      if (resumed) {
        currentActivity = { name: resumed.name, offset: resumed.offset, startedAt: now, until: resumed.until };
        trace.push(`activity:resumed:${resumed.name}@${resumed.offset.toFixed(2)}`);
      }
    }
    if (activeCue?.reveal && !recovering && now >= typingUntil) {
      rig.restore();
      rig.grip({ left: new THREE.Vector3(.26, 1.72, .24) }, dt, 1);
    } else if (recovering) {
      rig.reset();
    }
    return { recovering, lean, contacts: rig.contacts() };
  }

  return {
    trace, cues, stage, life, memory, supports, rig,
    get now() { return now; },
    get currentActivity() { return currentActivity; },
    perch(rect) { support = supports.observe(rect, now); trace.push(support ? 'support:perched' : 'support:lost'); },
    startActivity(name, duration = 12) {
      const chosen = life.choose(name, style, now) ?? name;
      currentActivity = { name: chosen, offset: 0, startedAt: now, until: now + duration };
      trace.push(`activity:start:${chosen}`);
      return chosen;
    },
    beginWork() { phase = 'working'; state.activity.phase = 'working'; life.event('working', now); trace.push('work:start'); step(.05); },
    deliverResultWhileTyping(text) {
      phase = 'idle'; state.activity.phase = 'idle';
      state.workspace.projections.c.messages.push({ role: 'assistant', status: 'final', messageId: 'm-' + now, conversationId: 'c', text });
      life.event('result', now);
      body.finish(now);
      typingUntil = now + 1.8;
      trace.push('result:delivered+typing');
      step(.05);
    },
    inviteWide() {
      const items = stage.menu();
      assert.ok(items.some(i => i.id === 'stage'));
      trace.push('invitation:menu');
      assert.equal(stage.start(true), true);
      trace.push('invitation:started');
    },
    stop() {
      stage.stop();
      life.event('stop', now);
      memory.reset();
      body.stop(now);
      rig.reset();
      currentActivity = null;
      trace.push('stop');
    },
    advance(seconds, dt = 1 / 60) {
      let last;
      for (let t = 0; t < seconds; t += dt) last = step(dt);
      return last;
    },
  };
}

test('P2.1 result-to-reply sequence: no unsolicited reveal, quiet typing wait, invitation before reveal, support-loss recovery, offset resume and Stop discard', t => {
  // Run 1: Without invitation -> no unsolicited presentation, quiet while typing, resumes from saved offset, then Stop discards pending return.
  const withoutInvite = createSequenceHarness(t);
  withoutInvite.perch({ x: 0, y: 300, width: 650, height: 300 });
  const chosen1 = withoutInvite.startActivity('read', 14);
  withoutInvite.advance(2.5);
  withoutInvite.beginWork();
  withoutInvite.advance(1.0);
  withoutInvite.deliverResultWhileTyping('Listen → Think → Reply');
  assert.equal(withoutInvite.stage.active(), false, 'no unsolicited presentation on result delivery');
  withoutInvite.advance(1.2);
  assert.equal(withoutInvite.currentActivity, null, 'quiet wait while user is typing');
  assert.equal(withoutInvite.stage.active(), false, 'still no unsolicited presentation during typing');
  withoutInvite.advance(1.5);
  assert.equal(withoutInvite.stage.active(), false, 'without invitation, reply never self-presents');
  assert.equal(withoutInvite.currentActivity?.name, chosen1, 'resumes the interrupted activity');
  assert.ok(withoutInvite.currentActivity.offset > 2.4 && withoutInvite.currentActivity.offset < 2.7, 'resumes from saved offset');
  // Interrupt again, then Stop must discard the pending return.
  withoutInvite.beginWork();
  assert.equal(withoutInvite.memory.waiting, true);
  withoutInvite.stop();
  assert.equal(withoutInvite.memory.waiting, false, 'Stop discards pending return');
  withoutInvite.advance(3.0);
  assert.equal(withoutInvite.currentActivity, null, 'no resume after Stop');

  // Run 2: With invitation -> quiet while typing, explicit invitation before reveal, then resumes from saved offset after dismissal.
  const withInvite = createSequenceHarness(t);
  withInvite.perch({ x: 0, y: 300, width: 650, height: 300 });
  const chosen2 = withInvite.startActivity('read', 14);
  withInvite.advance(3.0);
  withInvite.beginWork();
  withInvite.deliverResultWhileTyping('Listen → Think → Reply');
  withInvite.advance(1.0);
  assert.equal(withInvite.currentActivity, null, 'quiet wait while typing');
  assert.equal(withInvite.stage.active(), false, 'no reveal before invitation');
  withInvite.advance(1.0); // typing finishes
  withInvite.inviteWide();
  const invIdx = withInvite.trace.indexOf('invitation:menu');
  const revIdx = withInvite.trace.findIndex(e => e.startsWith('reveal:reply-edge-'));
  assert.ok(invIdx >= 0 && revIdx > invIdx, 'invitation strictly precedes reveal');
  const reveal = withInvite.cues.at(-1).reveal;
  assert.equal(sampleReveal(reveal, reveal.startedAt + reveal.delayMs + reveal.durationMs).done, true);
  withInvite.advance(0.6);
  assert.equal(withInvite.rig.contacts().left?.inContact, true, 'leading hand reaches edge contact during invited reveal');
  withInvite.stage.stop();
  assert.deepEqual(withInvite.rig.contacts(), {}, 'grip clears on dismissal');
  withInvite.advance(1.0);
  assert.equal(withInvite.currentActivity?.name, chosen2, 'resumes interrupted activity after presentation ends');
  assert.ok(withInvite.currentActivity.offset > 2.9 && withInvite.currentActivity.offset < 3.2);

  // Run 3: Remove support during reach -> recovery counterbalance activates, reach grip releases cleanly, Stop discards pending return.
  const supportLoss = createSequenceHarness(t);
  supportLoss.perch({ x: 0, y: 300, width: 650, height: 300 });
  supportLoss.startActivity('read', 14);
  supportLoss.advance(2.0);
  supportLoss.beginWork();
  supportLoss.deliverResultWhileTyping('Listen → Think → Reply');
  supportLoss.advance(2.0);
  supportLoss.inviteWide();
  supportLoss.advance(0.4);
  assert.equal(supportLoss.rig.contacts().left?.inContact, true, 'in contact before support disappears');
  supportLoss.perch(null);
  const duringRecovery = supportLoss.advance(0.15);
  assert.equal(duringRecovery.recovering, true, 'recovery activates on support loss during reach');
  assert.ok(Math.abs(duringRecovery.lean) > 0.01, 'counterbalance lean engages during recovery');
  assert.deepEqual(duringRecovery.contacts, {}, 'reach grip releases during support-loss recovery');
  supportLoss.stop();
  assert.equal(supportLoss.memory.waiting, false, 'Stop discards pending return after support loss');
  supportLoss.advance(2.0);
  assert.equal(supportLoss.currentActivity, null);
});
