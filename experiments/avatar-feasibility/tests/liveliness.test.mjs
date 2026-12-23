import { test } from 'node:test';
import assert from 'node:assert/strict';
import { VRMExpression, VRMExpressionManager } from '@pixiv/three-vrm';
import { adoptSurprise, seededRandom, createBlinker, createSaccades, createExpressionMixer, classifyTouch, createIdleTracker, autonomousScaleTarget, createPanelInertia, createLookAround, autonomyEnergy, finishedRun, createMouth, createSpeechTrack, VISEMES } from '../src/liveliness.mjs';

const run=(seconds,step,fn)=>{for(let t=0;t<=seconds;t+=step)fn(t);};

test('blinks close fully at irregular 2-6 s intervals instead of a fixed rhythm', () => {
  const blinker=createBlinker(seededRandom(7));
  const starts=[];let previous=0;
  run(120,1/120,t=>{const v=blinker.sample(t);if(v>.5&&previous<=.5)starts.push(t);previous=v;});
  const gaps=starts.slice(1).map((t,i)=>t-starts[i]);
  assert.ok(starts.length>=18&&starts.length<=70,`blinks ${starts.length}`);
  const singles=gaps.filter(g=>g>1);
  assert.ok(singles.every(g=>g>=2&&g<=6.6),`gaps ${singles}`);
  assert.ok(Math.max(...singles)-Math.min(...singles)>1.5,'intervals vary');
  assert.ok(gaps.some(g=>g<.5),'some blinks are doubled');
});

test('eye darts stay small and hold between quick moves', () => {
  const darts=createSaccades(seededRandom(3));
  let changes=0,last;
  run(30,1/60,t=>{const d=darts.sample(t);assert.ok(Math.abs(d.yaw)<=7&&Math.abs(d.pitch)<=4);if(last&&Math.hypot(d.yaw-last.yaw,d.pitch-last.pitch)>.5)changes++;last=d;});
  assert.ok(changes>5&&changes<400,`changes ${changes}`);
});

test('mood follows the phase and touch reactions peak then return to rest', () => {
  const mixer=createExpressionMixer();
  let w;run(2,1/60,t=>{w=mixer.sample('error',t,1/60);});
  assert.ok(w.sad>.5&&w.happy<.05);
  run(2,1/60,t=>{w=mixer.sample('idle',2+t,1/60);});
  assert.ok(w.sad<.05&&w.relaxed>.1);
  mixer.react('pat',4);
  run(1,1/60,t=>{w=mixer.sample('idle',4+t,1/60);});
  assert.ok(w.happy>.9,`pat happy ${w.happy}`);
  run(3,1/60,t=>{w=mixer.sample('idle',5+t,1/60);});
  assert.ok(w.happy<.2,`settles ${w.happy}`);
  assert.throws(()=>mixer.react('dance',1),/Unsupported/);
});

test('a tap on the head is a pat, elsewhere a poke, and repeated pokes annoy', () => {
  const head={x:100,y:50,width:40,height:40};
  assert.equal(classifyTouch({x:120,y:60},head,[],10),'pat');
  assert.equal(classifyTouch({x:120,y:200},head,[],10),'poke');
  assert.equal(classifyTouch({x:120,y:200},head,[9,9.5,9.8],10),'pester');
  assert.equal(classifyTouch({x:120,y:200},head,[1,2,3],10),'poke');
  assert.equal(classifyTouch(null,undefined,[],10),'poke');
});

test('she sleeps only after a quiet idle period and wakes once on movement', () => {
  const idle=createIdleTracker(60);
  idle.observe({x:0,y:0},0);
  assert.equal(idle.update('idle',59).sleeping,false);
  assert.equal(idle.update('working',61).sleeping,false,'activity keeps her awake');
  assert.equal(idle.update('idle',122).sleeping,true);
  idle.observe({x:1,y:1},123);
  assert.equal(idle.update('idle',123).sleeping,true,'jitter does not wake');
  idle.observe({x:40,y:1},124);
  assert.deepEqual(idle.update('idle',124),{sleeping:false,woke:true});
  assert.deepEqual(idle.update('idle',125),{sleeping:false,woke:false});
});

test('autonomous scale leans in for decisions and settles while thinking', () => {
  assert.ok(autonomousScaleTarget('approval')>autonomousScaleTarget('idle',{attention:true}));
  assert.ok(autonomousScaleTarget('idle',{attention:true})>autonomousScaleTarget('idle'));
  assert.ok(autonomousScaleTarget('thinking')<1);
  for(const phase of ['idle','thinking','working','approval','error'])assert.ok(Math.abs(autonomousScaleTarget(phase)-1)<=.15);
});

test('panel motion swings hair opposite the movement, then settles; re-anchors are ignored', () => {
  const inertia=createPanelInertia();
  inertia.observe({x:0,y:0},0);inertia.observe({x:10,y:0},1/60);
  let push;run(.1,1/60,()=>{push=inertia.sample(1/60);});
  assert.ok(push.x<-.2,`push ${push.x}`);
  run(2,1/60,()=>{push=inertia.sample(1/60);});
  assert.ok(Math.abs(push.x)<.02);
  inertia.observe({x:2000,y:0},3);
  run(.1,1/60,()=>{push=inertia.sample(1/60);});
  assert.ok(Math.abs(push.x)<.02,'large jump is not motion');
});

test('she looks around now and then only when allowed', () => {
  const look=createLookAround(seededRandom(11));
  let turned=0;run(120,1/30,t=>{if(look.sample(t,true)!==0)turned++;});
  assert.ok(turned>0);
  run(30,1/30,t=>assert.equal(look.sample(200+t,false),0));
});

test('she roams most when idle, less while busy, and never while asleep, held or with reduced motion', () => {
  assert.ok(autonomyEnergy('idle')>autonomyEnergy('thinking'));
  assert.ok(autonomyEnergy('thinking')>autonomyEnergy('working'));
  for(const phase of ['approval','error'])assert.equal(autonomyEnergy(phase),0,'stays put when a decision or issue needs the person');
  for(const state of [{sleeping:true},{dragging:true},{reducedMotion:true}])assert.equal(autonomyEnergy('idle',state),0);
});

test('only a run that ends back at idle is celebrated', () => {
  assert.equal(finishedRun('working','idle'),true);
  assert.equal(finishedRun('thinking','idle'),true);
  assert.equal(finishedRun('working','error'),false);
  assert.equal(finishedRun('idle','idle'),false);
  assert.equal(finishedRun('approval','idle'),false);
});

test('speech loudness opens one vowel shape per syllable and closes in silence', () => {
  const mouth=createMouth(seededRandom(5));
  let shapes;
  for(let i=0;i<10;i++)shapes=mouth.sample(.9,1/60);
  const open=VISEMES.filter(v=>shapes[v]>.3);
  assert.equal(open.length,1,'one vowel at a time');
  for(let i=0;i<30;i++)shapes=mouth.sample(0,1/60);
  assert.ok(VISEMES.every(v=>shapes[v]<.02));
  const vowels=new Set();
  for(let syllable=0;syllable<40;syllable++){
    for(let i=0;i<6;i++)shapes=mouth.sample(.8,1/60);
    vowels.add(VISEMES.find(v=>shapes[v]>.3));
    for(let i=0;i<6;i++)mouth.sample(0,1/60);
  }
  assert.ok(vowels.size>=3,'syllables vary the vowel');
});

test('the speech track plays envelopes on its own clock, follows live levels, and stops on request', () => {
  const track=createSpeechTrack();
  track.cue({envelope:[0,1,1,0],rate:10},0);
  assert.equal(track.level(.05),0);
  assert.equal(track.level(.15),1);
  assert.equal(track.speaking(.2),true);
  assert.equal(track.level(.5),0,'envelope ended');
  assert.equal(track.speaking(2),false);
  track.cue({level:.7},3);
  assert.equal(track.level(3.1),.7);
  assert.equal(track.level(3.5),0,'a stale live level fades out');
  track.cue({envelope:[1,1,1,1,1,1],rate:1},4);
  track.cue({stop:true},4.5);
  assert.equal(track.level(5),0);
  for(const junk of [null,'x',{envelope:'no',rate:30},{level:NaN},{envelope:[1],rate:0}])track.cue(junk,6);
  assert.equal(track.level(6.01),0);
});

test('speaking keeps her put and leans her in', () => {
  assert.equal(autonomyEnergy('idle',{speaking:true}),0);
  assert.ok(autonomousScaleTarget('idle',{speaking:true})>autonomousScaleTarget('idle'));
});

test('a VRM 0 custom Surprised face answers to surprised, and a real preset is kept', () => {
  const manager=new VRMExpressionManager(),custom=new VRMExpression('Surprised');
  manager.registerExpression(custom);adoptSurprise(manager);
  manager.setValue('surprised',.7);
  assert.equal(custom.weight,.7);
  assert.equal(manager.expressions.length,1);

  const modern=new VRMExpressionManager(),preset=new VRMExpression('surprised');
  modern.registerExpression(preset);modern.registerExpression(new VRMExpression('Surprised'));adoptSurprise(modern);
  assert.equal(modern.getExpression('surprised'),preset);

  const plain=new VRMExpressionManager();adoptSurprise(plain);adoptSurprise(undefined);
  assert.equal(plain.getExpression('surprised'),null);
});
