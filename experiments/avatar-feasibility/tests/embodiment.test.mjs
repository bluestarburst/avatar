import test from 'node:test';
import assert from 'node:assert/strict';
import ts from 'typescript';
import {readFileSync} from 'node:fs';
import {seededRandom} from '../src/liveliness.mjs';
const source = readFileSync(new URL('../src/embodiment.ts',import.meta.url),'utf8');
const {createActivityMemory,createSupportTracker,fitBody,createBudget,createBodyDirector,trackAnchor,compose,ledgeContact} = await import(
  'data:text/javascript;base64,' + Buffer.from(ts.transpileModule(source,{
    compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}
  }).outputText).toString('base64'));

const style = {movementEnergy:1,gestureFrequency:1,expressiveness:1};
const frame = (now,patch={})=>({now,clockMs:now*1000,style,supported:true,blocked:false,
  busy:false,guide:false,card:false,...patch});

test('one decision allowance across clients, pressure sheds work and recovers slowly',()=>{
  const budget=createBudget();
  const a=createBodyDirector(()=>.4,budget), b=createBodyDirector(()=>.4,budget);
  a.step(frame(0));b.step(frame(0));
  assert.deepEqual(b.history(),[]);
  for(let i=1;i<=5;i++) budget.sample(50*i,50);
  assert.equal(budget.suspended,true);
  assert.deepEqual(a.step(frame(.3)).layers,[]);
  assert.deepEqual(a.step(frame(.4,{guide:true})).layers,['guide']);
  for(let i=0;i<48;i++) budget.sample(500+i*16,16);
  assert.equal(budget.constrained,false);
  b.step(frame(2));
  assert.equal(b.history().length,1);
});

test('seeded choices preserve restraint, bounded history and continuity',()=>{
  function replay(style){
    const body=createBodyDirector(seededRandom(9),createBudget());
    for(let i=0;i<60;i++)body.step(frame(i*6,{style}));
    const h=body.history();
    assert.equal(h.length,style.gestureFrequency ? 12 : 0);
    body.reset();
    assert.deepEqual(body.history(),[]);
    return h;
  }
  assert.deepEqual(replay(style),replay(style));
  assert.ok(new Set(replay(style)).size>1);
  assert.deepEqual(replay({...style,gestureFrequency:0}),[]);
});

test('hold a pose, yield occupied limbs and cancel a pending reaction',()=>{
  const d=createBodyDirector(()=>.4,createBudget());
  assert.equal(d.step(frame(0)).intent,'perch');
  assert.ok(d.step(frame(.3)).layers.includes('brace'));
  assert.deepEqual(d.step(frame(.4,{guide:true,card:true})).layers,['guide','perch','swing']);
  assert.ok(!d.step(frame(.45,{supported:false})).layers.includes('brace'));
  d.finish(.6);d.stop(.61);
  assert.equal(d.step(frame(.7)).celebrate,false);
  assert.deepEqual(d.step(frame(3,{blocked:true})).layers,[]);
  assert.deepEqual(compose(['brace','perch','lean'],[]),['lean']);
});

test('moving anchors clamp on the ledge and lose velocity across invalidations',()=>{
  const rect={x:10,y:50,width:40,height:20};
  assert.deepEqual(ledgeContact(rect,40,20),{x:50,y:50,fraction:1});
  const pin=ledgeContact(rect,20,0);
  assert.equal(ledgeContact({...rect,x:12,width:60},30,9,pin.fraction).x,27);
  assert.equal(ledgeContact(rect,60,20),null);
  const a=trackAnchor('ledge',{x:1,y:0,z:0},1,0);
  const b=trackAnchor('ledge',{x:2,y:0,z:0},1,.1,a);
  assert.equal(b.velocity.x,10);
  assert.equal(trackAnchor('card',b.position,1,.11,b).velocity.x,0);
  assert.equal(trackAnchor('ledge',{x:NaN,y:0,z:0},1,.1),undefined);
});

test('completion has a short lifetime and can be declined or deferred',()=>{
  for (const [draw,expected] of [[.01,'rest'],[.3,'notice'],[.99,'cheer']]) {
    const d=createBodyDirector(()=>draw,createBudget());
    d.finish(0);
    assert.equal(d.step(frame(.1,{busy:true,supported:false})).celebrate,false);
    const action=d.step(frame(.4,{supported:false}));
    assert.equal(action.intent,expected);
    assert.equal(action.celebrate,expected==='cheer');
    assert.equal(d.step(frame(.5,{supported:false})).celebrate,false);
  }
  const d=createBodyDirector(()=>.99,createBudget());
  d.finish(0);
  assert.equal(d.step(frame(2,{supported:false})).celebrate,false);
});

test('resume an interrupted activity once, preserving its exact sample and remaining time',()=>{
  const memory=createActivityMemory();
  memory.pause(5,{name:'read',until:15},3.1);
  memory.pause(9,null,0);
  assert.equal(memory.resume(9.4),undefined);
  assert.deepEqual(memory.resume(10),{name:'read',offset:3.1,until:20});
  assert.equal(memory.resume(11),undefined);
  memory.pause(12,{name:'sip',until:16},1);
  assert.equal(memory.resume(193),undefined);
  memory.pause(195,{name:'read',until:200},1);
  memory.reset();
  assert.equal(memory.resume(196),undefined);
});

test('moving support generates a brief counterbalance and releases when geometry disappears',()=>{
  const supports=createSupportTracker();
  const ledge={x:-200,y:120,width:400,height:100};
  supports.observe(ledge,0);
  supports.observe({...ledge,x:-170},.1);
  assert.ok(supports.lean(.1)<0);
  assert.equal(supports.observe({...ledge,x:NaN},1),null);
  assert.ok(supports.lean(1.12)>0);
  assert.ok(Math.abs(supports.lean(2))<.001);
  supports.reset();
  assert.equal(supports.lean(3),0);
});

test('scale converges on a narrow ledge and wide presentations stay within available headroom',()=>{
  const hit={x:150,y:100,width:120,height:400};
  const area={x:0,y:0,width:1000,height:650};
  const edge={...area,width:180};
  const scale=fitBody(1,1,hit,edge,area);
  assert.ok(scale>.55&&scale<1);
  assert.ok(Math.abs(fitBody(1,scale,{...hit,height:400*scale},edge,area)-scale)<.001);
  assert.equal(fitBody(1.5,1,hit,null,area),490/400);
  assert.equal(fitBody(1,1,hit,null,area),1);
});

test('single active surface owner claims the shared budget; dormant surface performs zero planning across profile switches', () => {
  const budget = createBudget();
  const surfaceA = Symbol('surface-a');
  const surfaceB = Symbol('surface-b');
  let drawsA = 0, drawsB = 0;
  const dirA = createBodyDirector(() => { drawsA++; return .4; }, budget, surfaceA);
  const dirB = createBodyDirector(() => { drawsB++; return .4; }, budget, surfaceB);

  // Activate surface A: surface B is dormant and must perform zero planning or budget claims.
  budget.activate(surfaceA);
  for (let i = 0; i < 10; i++) {
    const t = i * 5;
    budget.sample(t * 1000, 60, surfaceB); // dormant pressure must not poison active owner
    const resB = dirB.step(frame(t));
    assert.equal(resB.intent, 'rest');
    assert.deepEqual(resB.layers, []);
    const resA = dirA.step(frame(t));
    assert.ok(resA.intent !== undefined);
  }
  assert.equal(drawsB, 0, 'dormant surface must not draw randomness or plan');
  assert.deepEqual(dirB.history(), [], 'dormant surface must accumulate zero history');
  assert.ok(drawsA > 0 && dirA.history().length > 0, 'active owner plans normally');
  assert.equal(budget.constrained, false, 'dormant frame samples cannot constrain active owner');
  assert.equal(budget.claim(100000, surfaceB), false, 'dormant claim is denied');
  assert.ok(budget.stats().dormantDenied >= 1);

  // Repeated profile switches clear previous state and transfer ownership cleanly.
  for (let round = 0; round < 5; round++) {
    const nextToken = round % 2 === 0 ? surfaceB : surfaceA;
    const prevDir = round % 2 === 0 ? dirA : dirB;
    const nextDir = round % 2 === 0 ? dirB : dirA;
    prevDir.reset();
    assert.deepEqual(prevDir.history(), []);
    budget.activate(nextToken);
    const t = 100 + round * 10;
    const prevDrawsBefore = round % 2 === 0 ? drawsA : drawsB;
    prevDir.step(frame(t));
    const prevDrawsAfter = round % 2 === 0 ? drawsA : drawsB;
    assert.equal(prevDrawsAfter, prevDrawsBefore, 'deactivated surface stops planning immediately');
    nextDir.step(frame(t));
    assert.ok(nextDir.history().length >= 1, 'newly activated surface plans cleanly');
  }
  budget.deactivate(surfaceA);
  budget.deactivate(surfaceB);
  assert.equal(budget.stats().hasOwner, false);
});
