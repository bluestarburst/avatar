import test from 'node:test';
import assert from 'node:assert/strict';
import {createSpeechVisibility,createAwayClose,speechLayout,scaleAfterWheel,createAvatarScalePreference,createAvatarUiScalePreference,createAvatarUiPositionPreference,createSettledSpeechLayout,createAvatarClickIntent} from '../src/chatState.mjs';

test('reclining messages anchor near the supplied head while body placement settles',()=>{
  const layout=createSettledSpeechLayout(()=>1000);
  const viewport={x:0,y:0,width:1600,height:1000};
  const body={x:0,y:760,width:650,height:220};
  const context={key:'reclining',ready:true,head:{x:18,y:790,width:64,height:64}};
  const first=layout(body,viewport,360,'right',context);
  assert.ok(first.x+28<=96,'visible message edge stays next to the head');
  assert.equal(first.y+first.maxHeight,854,'newest message ends at head height');
  assert.equal(first.width,450,'lying down does not squeeze message width');
  const pose=layout({...body,x:300,width:900},viewport,360,'right',{...context,key:'new pose',ready:false,head:{x:180,y:490,width:64,height:64}});
  assert.equal(pose.x,226);assert.equal(pose.y+pose.maxHeight,554,'The supplied head remains authoritative during body settling');
});

function fixture(){
  let now=0,next=0;const timers=new Map(),changes=[];
  const state=createSpeechVisibility({now:()=>now,schedule:(fn,delay)=>{const id=++next;timers.set(id,{fn,at:now+delay});return id;},cancel:id=>timers.delete(id),changed:value=>changes.push(value)});
  function advance(delta){const target=now+delta;while(true){const due=[...timers.entries()].filter(([,t])=>t.at<=target).sort((a,b)=>a[1].at-b[1].at)[0];if(!due)break;now=due[1].at;timers.delete(due[0]);due[1].fn();}now=target;}
  return {state,advance,changes,timers};
}

test('new reply resets 30s; hover never shortens remaining time and revives expired bubbles for 5s',()=>{
  const f=fixture();f.state.message();f.advance(20_000);f.state.hover();
  f.advance(9_999);assert.equal(f.state.visible,true);f.advance(1);assert.equal(f.state.visible,false);
  f.state.hover();assert.equal(f.state.visible,true);f.advance(4_999);assert.equal(f.state.visible,true);
  f.advance(1);assert.equal(f.state.visible,false);
  f.state.message();f.advance(29_000);f.state.message();f.advance(29_999);assert.equal(f.state.visible,true);
  f.advance(1);assert.equal(f.state.visible,false);f.state.dispose();assert.equal(f.timers.size,0);
});

test('hover close to expiry extends to max(current remainder,5s) and continuous hover stays visible',()=>{
  const f=fixture();f.state.message();f.advance(29_000);f.state.hover();f.advance(4_000);assert.equal(f.state.visible,true);
  f.state.hover();f.advance(4_999);assert.equal(f.state.visible,true);f.advance(1);assert.equal(f.state.visible,false);
  f.state.message();f.state.dispose();f.advance(60_000);assert.deepEqual(f.changes,[true,false,true]);
});

test('bubble flips at either visible screen edge and keeps long text within partial panel viewport',()=>{
  const viewport={x:40,y:120,width:340,height:200};
  const left=speechLayout({x:310,y:220,width:50,height:100},viewport,220,'right');
  assert.equal(left.side,'left');
  const right=speechLayout({x:45,y:220,width:50,height:100},viewport,220,'left');
  assert.equal(right.side,'right');
  for(const layout of [left,right]){assert.ok(layout.x>=viewport.x);assert.ok(layout.x+layout.width<=viewport.x+viewport.width);assert.ok(layout.y>=viewport.y);assert.ok(layout.y+Math.min(220,layout.maxHeight)<=viewport.y+viewport.height);}
});

test('away close waits 3s without restarting on repeated far samples; return, closing and disposal cancel',()=>{
  let timer,closed=0,cancelled=0;
  const state=createAwayClose({schedule:(fn,delay)=>{assert.equal(delay,3000);timer=fn;return 1;},cancel:()=>{timer=undefined;cancelled++;},close:()=>closed++});
  state.opened(true);state.far(true);const first=timer;state.far(true);assert.equal(timer,first);
  state.far(false);assert.equal(timer,undefined);assert.equal(cancelled,1);assert.equal(closed,0);
  state.far(true);timer();assert.equal(closed,1);
  state.opened(true);state.opened(false);assert.equal(timer,undefined);
  state.opened(true);state.dispose();assert.equal(timer,undefined);
});

test('scroll scaling is smooth, reversible and bounded',()=>{
  const larger=scaleAfterWheel(.3,-120);assert.ok(larger>.3);
  assert.ok(Math.abs(scaleAfterWheel(larger,120)-.3)<1e-12);
  assert.equal(scaleAfterWheel(.1,300),.1);assert.equal(scaleAfterWheel(3,-300),3);
  assert.ok(scaleAfterWheel(1,-300)>1);
  assert.equal(scaleAfterWheel(.3,NaN),.3);assert.equal(scaleAfterWheel(.3,0),.3);
});

test('avatar size survives recreation and ignores invalid or unavailable storage',()=>{
  const values=new Map();
  const storage=()=>({getItem:key=>values.get(key)??null,setItem:(key,value)=>values.set(key,value)});
  const first=createAvatarScalePreference(storage);assert.equal(first.current,.3);
  const resized=first.wheel(-120);assert.ok(resized>.3);
  assert.equal(createAvatarScalePreference(storage).current,resized);
  const restored=createAvatarScalePreference(storage);restored.wheel(3000);restored.wheel(3000);restored.wheel(3000);
  assert.equal(createAvatarScalePreference(storage).current,.1);
  for(const value of ['NaN','Infinity','0','-1','4','broken','']){
    const invalid=()=>({getItem:()=>value,setItem(){}});
    assert.equal(createAvatarScalePreference(invalid).current,.3);
  }
  const unavailable=createAvatarScalePreference(()=>{throw new Error('Storage denied');});
  assert.equal(unavailable.current,.3);assert.ok(unavailable.wheel(-120)>.3);
});

test('UI scale migrates once from the coupled size and then persists independently within readable bounds',()=>{
  const values=new Map([['assistant.avatar.model-scale.v1','2']]);
  const storage=()=>({getItem:key=>values.get(key)??null,setItem:(key,value)=>values.set(key,value)});
  const ui=createAvatarUiScalePreference(storage);assert.equal(ui.current,2);
  const model=createAvatarScalePreference(storage);const modelSize=model.wheel(300);
  assert.equal(createAvatarUiScalePreference(storage).current,2,'Changing the model cannot redo the UI migration');
  ui.wheel(3000);ui.wheel(3000);ui.wheel(3000);assert.equal(ui.current,.5);
  assert.equal(createAvatarScalePreference(storage).current,modelSize);
  assert.equal(createAvatarUiScalePreference(storage).current,.5);
  for(let i=0;i<4;i++)ui.wheel(-3000);assert.equal(ui.current,3);
  assert.equal(createAvatarUiScalePreference(storage).current,3);
  const unavailable=createAvatarUiScalePreference(()=>{throw new Error('Storage denied');});
  assert.equal(unavailable.current,1);assert.ok(unavailable.wheel(-120)>1);
});

test('UI positions survive recreation, reject corrupted storage, and still work without storage',()=>{
  const values=new Map(),storage=()=>({getItem:key=>values.get(key)??null,setItem:(key,value)=>values.set(key,value)});
  const first=createAvatarUiPositionPreference(storage);first.set('composer',{x:110,y:80});first.set('messages',{x:-40,y:60});first.save();
  const setupView=createAvatarUiPositionPreference(storage),chatView=createAvatarUiPositionPreference(storage);
  setupView.set('setup',{x:80,y:140});setupView.save();chatView.set('composer',{x:110,y:80});chatView.save();
  assert.deepEqual(createAvatarUiPositionPreference(storage).get('setup'),{x:80,y:140},'Another UI view cannot overwrite the saved setup position');
  const restored=createAvatarUiPositionPreference(storage);assert.deepEqual(restored.get('composer'),{x:110,y:80});assert.deepEqual(restored.get('messages'),{x:-40,y:60});
  for(const value of ['broken','null','{"composer":{"x":1e99,"y":0}}','{"messages":{"x":"10","y":3}}']){
    const invalid=createAvatarUiPositionPreference(()=>({getItem:()=>value,setItem(){}}));assert.deepEqual(invalid.get('composer'),{x:0,y:0});assert.deepEqual(invalid.get('messages'),{x:0,y:0});
  }
  const unavailable=createAvatarUiPositionPreference(()=>{throw new Error('Storage denied');});unavailable.set('composer',{x:20,y:30});unavailable.save();assert.deepEqual(unavailable.get('composer'),{x:20,y:30});
});

test('bubbles are wider when room permits, stay strictly beside the avatar for narrow sides, and remain screen clamped',()=>{
  const viewport={x:0,y:0,width:420,height:660};
  const centered=speechLayout({x:150,y:220,width:120,height:300},viewport,220,'right');
  assert.equal(centered.above,false);assert.equal(centered.width,158);
  // The visible message edge excludes its retained 28px blur gutter.
  assert.equal(centered.x+28-(150+120),10);
  const left=speechLayout({x:20,y:220,width:50,height:300},viewport,220,'right');
  const right=speechLayout({x:350,y:220,width:50,height:300},viewport,220,'right');
  assert.equal(left.above,false);assert.equal(left.side,'right');assert.equal(left.width,358);
  assert.equal(right.above,false);assert.equal(right.side,'left');assert.equal(right.width,358);
  for(const bounds of [viewport,{x:40,y:480,width:300,height:180},{x:0,y:0,width:96,height:140},{x:0,y:0,width:12,height:120}]){
    for(const hit of [{x:bounds.x,y:bounds.y,width:60,height:100},{x:bounds.x+bounds.width/2,y:bounds.y+50,width:120,height:100}]){
      const result=speechLayout(hit,bounds,220,'right');
      assert.ok(result.x>=bounds.x);assert.ok(result.x+result.width<=bounds.x+bounds.width);
      assert.ok(result.y>=bounds.y);assert.ok(result.y+Math.min(220,result.maxHeight)<=bounds.y+bounds.height);
      assert.ok(result.width<=450);assert.equal(result.above,false);
      if(result.width>0)assert.ok(result.x+result.width-28<=hit.x-10||result.x+28>=hit.x+hit.width+10);
    }
  }
});

test('settled position/width ignore idle animation; physical movement commits after ready and quiet interval',()=>{
  let now=0;const layout=createSettledSpeechLayout(()=>now);
  const viewport={x:0,y:0,width:1100,height:660};
  const first=layout({x:430,y:100,width:140,height:300},viewport,220,'right',{key:'window0',ready:true});
  assert.equal(first.width,450);
  for(let frame=0;frame<80;frame++){
    now+=16;const result=layout({x:430+Math.sin(frame)*20,y:100+Math.cos(frame)*10,width:140+Math.sin(frame)*15,height:300},viewport,220,first.side,{key:'window0',ready:true});
    assert.equal(result.x,first.x);assert.equal(result.y,first.y);assert.equal(result.width,first.width);assert.equal(result.settling,false);
  }
  const moved={x:200,y:180,width:140,height:300};
  const during=layout(moved,viewport,220,first.side,{key:'window1',ready:false});assert.equal(during.x,first.x);
  now+=100;assert.equal(layout(moved,viewport,220,first.side,{key:'window1',ready:true}).x,first.x);
  now+=150;const after=layout(moved,viewport,220,first.side,{key:'window1',ready:true});assert.notEqual(after.x,first.x);assert.equal(after.settling,false);
  now+=16;assert.equal(layout({...moved,x:210},viewport,220,after.side,{key:'window1',ready:true}).x,after.x);
});


test('side selection uses substantially wider available space symmetrically and expands a previously narrow anchor after movement',()=>{
  const viewport={x:0,y:0,width:900,height:660};
  const left=speechLayout({x:600,y:100,width:120,height:250},viewport,440,'right');assert.equal(left.side,'left');assert.equal(left.width,450);
  const right=speechLayout({x:180,y:100,width:120,height:250},viewport,440,'left');assert.equal(right.side,'right');assert.equal(right.width,450);
  let now=0;const layout=createSettledSpeechLayout(()=>now);const narrow=layout({x:300,y:100,width:300,height:250},viewport,440,'right',{key:'a',ready:true});assert.ok(narrow.width<450);
  layout({x:600,y:100,width:120,height:250},viewport,440,narrow.side,{key:'b',ready:true});now=230;
  const wider=layout({x:600,y:100,width:120,height:250},viewport,440,narrow.side,{key:'b',ready:true});assert.equal(wider.side,'left');assert.equal(wider.width,450);
});


test('single-click feedback is immediate; double restores it and confirmation/disposal discard rollback',()=>{
  let opened=false,doubles=0;
  const intent=createAvatarClickIntent({single:()=>{const before=opened;opened=!before;return()=>{opened=before;};},double:()=>doubles++});
  intent.single();assert.equal(opened,true);intent.double();assert.equal(opened,false);assert.equal(doubles,1);
  intent.single();intent.cancel();intent.double();assert.equal(opened,true);assert.equal(doubles,2);
  intent.single();intent.dispose();intent.double();intent.single();assert.equal(opened,false);assert.equal(doubles,2);
});
