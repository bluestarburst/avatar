import test from 'node:test';
import assert from 'node:assert/strict';
import {createMessageHistory} from '../src/messageHistory.mjs';
function fixture(){
  let now=0,next=0;const timers=new Map();
  const state=createMessageHistory({now:()=>now,schedule:(fn,delay)=>{const id=++next;timers.set(id,{fn,at:now+delay});return id;},cancel:id=>timers.delete(id),changed(){}});
  function advance(delta){const end=now+delta;while(true){const due=[...timers.entries()].filter(([,timer])=>timer.at<=end).sort((a,b)=>a[1].at-b[1].at)[0];if(!due)break;now=due[1].at;timers.delete(due[0]);due[1].fn();}now=end;}
  const message=id=>({id,text:id,role:'assistant'});
  return{state,advance,message,timers,ids:()=>state.messages.map(message=>message.id)};
}

test('hydration shows latest only; each arriving message expires independently at 30s',()=>{
  const f=fixture(),messages=Array.from({length:20},(_,i)=>f.message('old'+i));
  f.state.update(messages,'soul');assert.deepEqual(f.ids(),['old19']);f.advance(30_000);assert.deepEqual(f.ids(),[]);
  messages.push(f.message('new1'));f.state.update(messages,'soul');assert.deepEqual(f.ids(),['new1']);
  f.advance(10_000);messages.push(f.message('new2'));f.state.update(messages,'soul');assert.deepEqual(f.ids(),['new1','new2']);
  f.advance(20_000);assert.deepEqual(f.ids(),['new2']);f.advance(10_000);assert.deepEqual(f.ids(),[]);
  f.state.dispose();assert.equal(f.timers.size,0);
});

test('hover exposes all history; leaving returns smoothly then only recent unexpired messages, capped at three',()=>{
  const f=fixture(),messages=[f.message('old')];f.state.update(messages,'soul');f.advance(30_000);
  for(let i=0;i<5;i++){messages.push(f.message('n'+i));f.state.update([...messages],'soul');}
  assert.deepEqual(f.ids(),['n2','n3','n4']);f.state.read(true);assert.equal(f.state.reading,true);assert.equal(f.ids().length,6);
  f.state.read(false);assert.equal(f.state.returning,true);assert.equal(f.ids().length,6);
  f.advance(350);assert.equal(f.state.returning,false);assert.deepEqual(f.ids(),['n2','n3','n4']);
  f.state.read(true);f.advance(60_000);assert.equal(f.ids().length,6);f.state.read(false);f.state.finishReturn();assert.deepEqual(f.ids(),[]);f.state.dispose();
});

test('stream changes extend only that message; identical finalization and prepended history do not revive old messages',()=>{
  const f=fixture(),messages=[f.message('a')];f.state.update(messages,'soul');f.advance(20_000);
  messages.push(f.message('b'));f.state.update([...messages],'soul');f.advance(9_000);
  messages[1]={...messages[1],text:'Streaming more'};f.state.update([...messages],'soul');
  f.advance(1_000);assert.deepEqual(f.ids(),['b']);
  f.state.update([f.message('older'),...messages],'soul');f.advance(29_000);assert.deepEqual(f.ids(),[]);
  f.state.avatarHover();assert.deepEqual(f.ids(),['older','a','b']);f.advance(5_000);assert.deepEqual(f.ids(),[]);f.state.dispose();
});

test('conversation replacement resets display deadlines and disposal cancels return/expiry timers',()=>{
  const f=fixture();f.state.update([f.message('a')],'soul');f.state.update([f.message('worker-old'),f.message('worker-new')],'other');assert.deepEqual(f.ids(),['worker-new']);
  f.state.read(true);f.state.read(false);assert.ok(f.timers.size>0);f.state.dispose();assert.equal(f.timers.size,0);f.advance(60_000);assert.deepEqual(f.ids(),[]);
});


test('a new reply outside hover immediately replaces an unfinished history return with recent bubbles',()=>{
  const f=fixture(),messages=Array.from({length:12},(_,i)=>f.message('old'+i));f.state.update(messages,'soul');f.advance(30_000);
  f.state.read(true);f.state.read(false);assert.equal(f.state.returning,true);
  messages.push(f.message('fresh'));f.state.update(messages,'soul');assert.equal(f.state.returning,false);assert.deepEqual(f.ids(),['fresh']);f.state.dispose();
});


test('history toggle never truncates or extends a fresh 30s deadline, even under container hover',()=>{
  const f=fixture();f.state.update([f.message('fresh')],'soul');f.advance(10_000);f.state.enabled(false);f.state.read(true);f.state.avatarHover();
  assert.deepEqual(f.ids(),['fresh']);f.advance(10_000);f.state.enabled(true);f.state.enabled(false);f.state.read(true);
  f.advance(9_999);assert.deepEqual(f.ids(),['fresh']);f.advance(1);assert.deepEqual(f.ids(),[]);
  f.state.avatarHover();f.state.read(true);assert.deepEqual(f.ids(),[]);f.state.dispose();
});

test('disabled history still shows and allows reading new messages but never exposes expired history',()=>{
  const f=fixture(),messages=Array.from({length:5},(_,i)=>f.message('old'+i));f.state.update(messages,'soul');f.advance(30_000);f.state.enabled(false);
  messages.push(f.message('fresh'));f.state.update(messages,'soul');assert.deepEqual(f.ids(),['fresh']);f.state.read(true);assert.deepEqual(f.ids(),['fresh']);assert.equal(f.state.reading,true);
  f.advance(30_000);assert.deepEqual(f.ids(),[]);
  f.state.enabled(true);f.state.avatarHover();assert.deepEqual(f.ids(),['old3','old4','fresh']);f.state.read(true);assert.equal(f.ids().length,6);f.state.enabled(false);assert.deepEqual(f.ids(),[]);f.state.dispose();
});
