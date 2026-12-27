import test from 'node:test';
import assert from 'node:assert/strict';
import {createHistoryViewportMotion} from '../src/historyViewportMotion.mjs';
function setup(){let now=0,serial=0;const frames=new Map(),values=[];const motion=createHistoryViewportMotion({now:()=>now,schedule:fn=>{frames.set(++serial,fn);return serial;},cancel:id=>frames.delete(id),changed:value=>values.push({...value})});return{motion,values,frames,step(time){now=time;const pending=[...frames.values()];frames.clear();pending.forEach(fn=>fn());}};}
test('height and top move together so a fixed lower edge stays fixed',()=>{
 const f=setup();f.motion.set({top:300,height:60},false);f.motion.set({top:60,height:300},true);
 assert.deepEqual(f.values.at(-1),{top:300,height:60});f.step(80);assert.ok(f.values.at(-1).height>60);assert.equal(f.values.at(-1).top+f.values.at(-1).height,360);
 f.step(220);assert.deepEqual(f.values.at(-1),{top:60,height:300});assert.equal(f.frames.size,0);
});
test('interrupted reversal starts exactly at the rendered frame and repeated targets do not restart motion',()=>{
 const f=setup();f.motion.set({top:300,height:60},false);f.motion.set({top:60,height:300},true);f.step(64);const rendered=f.values.at(-1);
 f.motion.set({top:300,height:60},true);assert.deepEqual(f.values.at(-1),rendered);assert.equal(f.frames.size,1);f.step(100);
 f.motion.set({top:300,height:60},true);f.step(284);assert.deepEqual(f.values.at(-1),{top:300,height:60});assert.equal(f.frames.size,0);
});
test('immediate targets and disposal cancel pending animation frames',()=>{
 const f=setup();f.motion.set({top:300,height:60},false);f.motion.set({top:60,height:300},true);assert.equal(f.frames.size,1);
 f.motion.set({top:60,height:300},false);assert.equal(f.frames.size,0);assert.deepEqual(f.values.at(-1),{top:60,height:300});
 f.motion.set({top:300,height:60},true);f.motion.dispose();assert.equal(f.frames.size,0);const count=f.values.length;f.motion.set({top:1,height:1},false);assert.equal(f.values.length,count);
});
