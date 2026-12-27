import {test} from 'node:test';
import assert from 'node:assert/strict';
import {loadTs} from './load-ts.mjs';
// A roomy display, and a window that ends up where it is.
const work={x:-2000,y:-2000,width:6000,height:6000};
const {ACT_SECONDS,WINDOW_ACTS,createWindowPlay,performLayout,slideLayout,contact}=await loadTs('windowGesture');

for(const kind of ['drag','carry','resize','undo'])test('native window follows '+kind+' only after hand contact',async t=>{
  let clock=10,playing=0,start=0,errand,step=0;
  t.mock.method(performance,'now',()=>clock);
  globalThis.requestAnimationFrame=fn=>{clock+=16;fn(clock)};
  t.after(()=>delete globalThis.requestAnimationFrame);
  const carry=kind==='carry',box={x:480,y:240,width:450,height:300};
  const lease={
    async layoutFrame(id,advance){
      if(advance){
        assert.ok(playing&&clock-playing>=1300);
        if(!start)start=clock;
        step++;
        box.x+=2;
      }
      return {...box,to:{...box},work,done:step===80};
    },
    async moveBy(x,y){box.x-=x;box.y-=y;}
  };
  const actor={
    geometry:()=>({centreX:300,centreY:240,tall:300,nearness:1}),
    setErrand:r=>errand=r,setPlacement(){},
    playMotion(){playing=clock},motionTime:()=>playing?(clock-playing)/1000:0,
    handContact(side){
      if(!errand)return null;
      return {x:errand.x+1+(carry?(side==='left'?40:-40):0),y:errand.y+1};
    }
  };
  await performLayout(lease,actor,'window-'+kind+'-1',()=>true);
  assert.equal(step,80);
  assert.equal(errand,null);
  assert.ok(start>playing);
  assert.equal(contact({...box,to:box,work},kind,300).y,box.y+(carry?300:kind==='resize'?4:16));
});

test('missing contact never starts a native change',async t=>{
  let now=10;
  t.mock.method(performance,'now',()=>now);
  globalThis.requestAnimationFrame=fn=>{now+=20;fn(now)};
  t.after(()=>delete globalThis.requestAnimationFrame);
  const lease={layoutFrame:async(_,advance)=>{assert.equal(advance,false);return {x:0,y:0,width:200,height:200,to:{x:0,y:0,width:200,height:200},work}},moveBy:async()=>{}};
  const actor={geometry:()=>({centreX:100,centreY:353,tall:300,nearness:1}),handContact:()=>null,setPlacement(){},playMotion(){},motionTime:()=>0,setErrand(){}};
  await assert.rejects(performLayout(lease,actor,'window-carry-1',()=>true),/interrupted/);
});

test('quiet mode completes the change without her, and stops when it no longer applies',async t=>{
  globalThis.requestAnimationFrame=fn=>fn(0);
  t.after(()=>delete globalThis.requestAnimationFrame);
  let steps=0;
  const lease={layoutFrame:async(_,advance)=>({done:advance&&++steps===5})};
  await slideLayout(lease,'window-undo-1',()=>true);
  assert.equal(steps,5);
  steps=0;
  await assert.rejects(slideLayout(lease,'window-undo-1',()=>steps<2),/interrupted/);
  assert.equal(steps,2);
});

test('resize follows the moving platform corner',()=>{
  const box={x:100,y:80,width:530,height:320},r={...box,to:box,work};
  assert.deepEqual(contact({...r,corner:'bottom-right'},'resize',300),{x:626,y:396});
  assert.deepEqual(contact(r,'resize',300),{x:104,y:84});
});

test('she holds a title bar where she stays on the display all the way',()=>{
  const display={x:0,y:0,width:1920,height:1032},tall=300;
  const at=(x,to)=>contact({x,y:40,width:800,height:500,to:{x:to,y:40,width:800,height:500},work:display},'drag',tall).x-x;
  // The same part of the window throughout, and clear of the edge at both ends.
  assert.ok(Math.abs(at(700,0)-at(0,700))<1e-9);
  assert.ok(at(0,700)-.26*tall-.3*tall>=-1e-9);
  assert.equal(at(700,600),100);
});

test('playing with windows is seldom, tries other things when one has no room, and is put back',()=>{
  const lively={energy:.9,valence:.5,boredom:0},low={energy:.3,valence:-.5,boredom:0};
  const play=createWindowPlay(()=>.5);
  let now=0;
  const wait=(feel,most=7200)=>{for(const end=now+most;now<end;now+=5){const kinds=play.step(now,feel);if(kinds.length)return kinds;}return [];};
  assert.deepEqual(play.step(0,lively),[]);
  assert.deepEqual(wait(lively).toSorted(),['carry','drag','resize']);
  assert.ok(now>=300&&now<=1200,'first after '+now);
  // Nothing had room: she looks again in a minute or two.
  play.did(null,now);let at=now;now+=5;
  assert.equal(wait(lively).length,3);assert.ok(now-at>=90&&now-at<=160);
  // What she moved for fun goes back within a minute, and she keeps trying while the person is in the way.
  play.did('carry',now);at=now;now+=5;
  assert.deepEqual(wait(lively),['undo']);assert.ok(now-at>=15&&now-at<=60);
  now+=5;at=now;assert.deepEqual(wait(lively),['undo']);assert.ok(now-at<=20);
  play.did('undo',now);now+=5;assert.equal(wait(lively).length,3);
  // Asked for, it stays where the person had it put.
  play.did('drag',now);play.asked();now+=5;assert.notDeepEqual(wait(lively),['undo']);
  assert.deepEqual(wait(low),[]);
  assert.deepEqual(wait(null),[]);
  assert.deepEqual(wait({...lively,energy:0}),[]);
});

test('an agent can ask for the same window actions by name',async()=>{
  const {readFile}=await import('node:fs/promises');
  const native=await readFile(new URL('../../../apps/desktop/src-tauri/src/avatar_motion.rs',import.meta.url),'utf8');
  const named=[...native.match(/WINDOW_ACTS: &\[&str\] = &\[(.*?)\]/s)[1].matchAll(/"([^"]+)"/g)].map(m=>m[1]);
  assert.deepEqual(named,Object.keys(WINDOW_ACTS));
  // The desktop waits ten seconds for an answer.
  assert.ok(ACT_SECONDS<10);
});
