import test from 'node:test';import assert from 'node:assert/strict';import {Window} from 'happy-dom';import React,{act} from 'react';import {createRoot} from 'react-dom/client';import {AvatarPresentation,NativeAvatarPresentation} from '../dist-extension/desktopExtension.js';
const approval=(id='p',runId='r',conversationId='c')=>({permissionRequestId:id,conversationId,runId,toolCallId:'tool-'+id,approvalSubjectDigest:'a'.repeat(64),title:'Run command',description:'Run a local command once?',status:'pending',requestedAt:'2026-10-03T00:00:00Z',decidedAt:null,decidedByDeviceId:null,fabricAuditId:null});
const deferred=()=>{let resolve,reject;const promise=new Promise((yes,no)=>{resolve=yes;reject=no;});return {promise,resolve,reject};};
async function setup(options={}){
 const window=new Window(),saved=new Map();const keys=['window','document','HTMLElement','Element','AbortController','ResizeObserver','MutationObserver','requestAnimationFrame','cancelAnimationFrame','innerWidth','innerHeight','IS_REACT_ACT_ENVIRONMENT'];
 for(const key of keys){saved.set(key,Object.getOwnPropertyDescriptor(globalThis,key));let value=key==='IS_REACT_ACT_ENVIRONMENT'?true:window[key];if(['requestAnimationFrame','cancelAnimationFrame'].includes(key))value=value.bind(window);Object.defineProperty(globalThis,key,{value,configurable:true,writable:true});}
 const host=window.document.createElement('div');window.document.body.append(host);const root=createRoot(host);let listener;const commands=[];const initial=approval();const projection={messages:[],streaming:[],runs:[{runId:'r',state:'running'}],approvals:[initial]};const snapshot={contractVersion:1,workspace:{activeConversationId:'c',projections:{c:projection},outbox:[]},activity:{phase:'approval',conversationId:'c',runId:'r'},capabilities:{cancelRun:false}};
 const presentation={getSnapshot:()=>snapshot,subscribe:fn=>{listener=fn;return()=>{listener=undefined;};},async dispatch(command){commands.push(command);return options.dispatch?.(command);}};
 const renderer=node=>{node.innerHTML='<canvas></canvas>';return{update(){},wave(){},geometry:()=>({hit:{x:50,y:60,width:100,height:250},seatX:100,seatY:200,feetY:320}),async loadModel(){return true;},dispose(){}};};
 const overlay={async acquire(){return{supported:true,nonactivating:true,async resize(){},async setRegions(){},async placement(){return 0;},async settingsMenu(){return[];},async release(){}};}};
 let mountedSurface;const Component=options.native?NativeAvatarPresentation:AvatarPresentation;await act(async()=>root.render(React.createElement(Component,{presentation,overlay,createRenderer:renderer,minimal:true,canSend:options.connected!==false,connected:options.connected!==false,navigation:options.navigation,onSurface:value=>{mountedSurface=value;}})));
 const surface=host.querySelector('.assistant-avatar-host');surface.getBoundingClientRect=()=>({x:0,y:0,left:0,top:0,right:420,bottom:660,width:420,height:660});
 const find=selector=>host.querySelector(selector);const click=async selector=>act(async()=>find(selector).click());
 return{window,host,root,commands,snapshot,projection,initial,find,click,get surface(){return mountedSurface;},async notify(){await act(async()=>listener?.());},async done(){await act(async()=>root.unmount());for(const[key,descriptor]of saved){if(descriptor)Object.defineProperty(globalThis,key,descriptor);else delete globalThis[key];}await window.happyDOM.close();}};
}

test('approval-required shows review without dispatch, renders request text safely and dismiss never denies',async()=>{
 const f=await setup();try{assert.equal(f.find('[data-approval-review]').hidden,false);assert.equal(f.find('[data-approval-panel]').hidden,true);assert.equal(f.commands.length,0);f.initial.title='<img src=x onerror=alert(1)>';f.initial.description='<script>unsafe()</script>';await f.notify();await f.click('[data-approval-review]');assert.equal(f.find('[data-approval-panel]').hidden,false);assert.equal(f.find('[data-approval-title]').textContent,f.initial.title);assert.equal(f.find('[data-approval-panel] img'),null);assert.equal(f.find('[data-approval-panel] script'),null);assert.equal(f.commands.length,0);
 await f.click('[data-approval-dismiss]');assert.equal(f.find('[data-approval-panel]').hidden,true);assert.equal(f.find('[data-approval-review]').hidden,false);assert.equal(f.initial.status,'pending');assert.equal(f.commands.length,0);await f.click('[data-approval-review]');f.find('[data-approval-panel]').dispatchEvent(new f.window.KeyboardEvent('keydown',{bubbles:true,key:'Escape'}));assert.equal(f.find('[data-approval-panel]').hidden,true);await f.click('[data-approval-review]');f.window.dispatchEvent(new f.window.PointerEvent('pointerdown',{bubbles:true}));assert.equal(f.find('[data-approval-panel]').hidden,true);assert.equal(f.commands.length,0);
 }finally{await f.done();}
});
test('saved one-use choice permits explicit delivery retry and stays read-only until canonical confirmation',async()=>{
 const pending=deferred(),retry=deferred();let attempts=0;const f=await setup({dispatch:()=>++attempts===1?pending.promise:retry.promise});try{await f.click('[data-approval-review]');await f.click('[data-approval-allow]');assert.deepEqual(f.commands,[{kind:'decide_approval',permissionRequestId:'p',decision:'allow_once'}]);assert.equal(f.find('[data-approval-allow]').disabled,true);assert.equal(f.find('[data-approval-deny]').disabled,true);
 f.initial.status='allowed_once';f.snapshot.activity.phase='working';await f.notify();
 assert.equal(f.find('[data-approval-panel]').hidden,false);assert.equal(f.find('[data-approval-review]').hidden,false);assert.match(f.find('[data-approval-feedback]').textContent,/saved.*confirmation/i);
 await act(async()=>pending.reject(new Error('Native decision delivery unavailable')));assert.equal(f.find('[data-approval-panel]').hidden,false);assert.match(f.find('[data-approval-feedback]').textContent,/not been confirmed/);assert.equal(f.find('[data-approval-allow]').disabled,true);assert.equal(f.find('[data-approval-deny]').disabled,true);
 f.find('[data-approval-deny]').dispatchEvent(new f.window.MouseEvent('click',{bubbles:true}));assert.equal(f.commands.length,1);
 await f.click('[data-approval-dismiss]');await f.click('[data-approval-review]');assert.equal(f.find('[data-approval-panel]').hidden,false);assert.equal(f.find('[data-approval-allow]').disabled,true);assert.equal(f.commands.length,1);
 assert.ok(f.find('[data-approval-retry]'),'Saved choice needs an explicit recovery action');
 assert.equal(f.find('[data-approval-retry]').hidden,false);assert.equal(f.find('[data-approval-retry]').disabled,false);
 await f.click('[data-approval-retry]');assert.deepEqual(f.commands[1],f.commands[0]);assert.equal(f.find('[data-approval-retry]').disabled,true);
 f.find('[data-approval-retry]').dispatchEvent(new f.window.MouseEvent('click',{bubbles:true}));assert.equal(f.commands.length,2);
 await act(async()=>retry.resolve());assert.match(f.find('[data-approval-feedback]').textContent,/confirmation/i);
 f.initial.status='applied';await f.notify();assert.equal(f.find('[data-approval-panel]').hidden,true);assert.equal(f.find('[data-approval-review]').hidden,true);
 }finally{await f.done();}
});
test('explicit Deny once is never automatic; submission failure permits a new user choice only',async()=>{
 const f=await setup({dispatch:()=>Promise.reject(new Error('Offline'))});try{await f.click('[data-approval-review]');assert.equal(f.commands.length,0);await f.click('[data-approval-deny]');assert.deepEqual(f.commands,[{kind:'decide_approval',permissionRequestId:'p',decision:'deny_once'}]);assert.match(f.find('[data-approval-feedback]').textContent,/not been confirmed/);assert.doesNotMatch(f.find('[data-approval-feedback]').textContent,/Offline/);assert.equal(f.find('[data-approval-deny]').disabled,false);await f.notify();assert.equal(f.commands.length,1);await f.click('[data-approval-deny]');assert.equal(f.commands.length,2);
 }finally{await f.done();}
});
test('dismiss during submission and completion of an older request cannot reopen or affect a new review',async()=>{
 const pending=deferred(),f=await setup({dispatch:()=>pending.promise});try{await f.click('[data-approval-review]');await f.click('[data-approval-allow]');await f.click('[data-approval-dismiss]');assert.equal(f.find('[data-approval-panel]').hidden,true);f.projection.approvals=[approval('new','r2')];f.projection.runs=[{runId:'r2',state:'running'}];f.snapshot.activity.runId='r2';await f.notify();assert.equal(f.find('[data-approval-panel]').hidden,true);await f.click('[data-approval-review]');assert.equal(f.find('[data-approval-feedback]').textContent,'');await act(async()=>pending.reject(new Error('Old request failed')));assert.equal(f.find('[data-approval-panel]').hidden,false);assert.equal(f.find('[data-approval-feedback]').textContent,'');assert.equal(f.find('[data-approval-allow]').disabled,false);assert.equal(f.commands.length,1);assert.equal(f.projection.approvals[0].status,'pending');
 }finally{await f.done();}
});
test('click rechecks canonical cancellation/conversation selection even without a notification',async()=>{
 const f=await setup();try{await f.click('[data-approval-review]');f.initial.status='cancelled';await f.click('[data-approval-allow]');assert.equal(f.commands.length,0);assert.equal(f.find('[data-approval-panel]').hidden,true);f.initial.status='pending';await f.notify();await f.click('[data-approval-review]');f.snapshot.workspace.activeConversationId='other';await f.click('[data-approval-deny]');assert.equal(f.commands.length,0);assert.equal(f.find('[data-approval-review]').hidden,true);
 }finally{await f.done();}
});
test('existing canonical outbox disables duplicate choices; navigation forwards through native wrapper',async()=>{
 let navigations=0;const f=await setup({native:true,navigation:{openApproval:()=>navigations++}});try{f.snapshot.workspace.outbox=[{state:'pending',envelope:{payload:{kind:'decide_approval',conversationId:'c',runId:'r',permissionRequestId:'p'}}}];await f.notify();await f.click('[data-approval-review]');assert.equal(f.find('[data-approval-allow]').disabled,true);assert.match(f.find('[data-approval-feedback]').textContent,/waiting for confirmation/);f.snapshot.workspace.outbox[0].state='failed';await f.notify();assert.match(f.find('[data-approval-feedback]').textContent,/delivery needs attention/);await f.click('[data-approval-full]');assert.equal(navigations,1);assert.equal(f.commands.length,0);assert.equal(f.find('[data-approval-panel]').hidden,true);
 }finally{await f.done();}
});
test('disconnected review stays read-only, and nonactive-run requests are not offered',async()=>{
 const f=await setup({connected:false});try{await f.click('[data-approval-review]');assert.equal(f.find('[data-approval-allow]').disabled,true);f.find('[data-approval-deny]').dispatchEvent(new f.window.MouseEvent('click',{bubbles:true}));assert.equal(f.commands.length,0);assert.match(f.find('[data-approval-feedback]').textContent,/No agent connected/);f.surface.setCanSend(true);assert.equal(f.find('[data-approval-panel]').hidden,false);assert.equal(f.find('[data-approval-allow]').disabled,false);assert.equal(f.find('[data-approval-feedback]').textContent,'');f.surface.setCanSend(false);f.find('[data-approval-allow]').dispatchEvent(new f.window.MouseEvent('click',{bubbles:true}));assert.equal(f.commands.length,0);assert.equal(f.find('[data-approval-allow]').disabled,true);f.projection.approvals[0].runId='old';await f.notify();assert.equal(f.find('[data-approval-review]').hidden,true);
 }finally{await f.done();}
});
test('queued second request requires fresh review; panel fits a clipped viewport',async()=>{
 const f=await setup();try{f.projection.approvals.push(approval('second'));await f.notify();assert.match(f.find('[data-approval-review]').textContent,/2/);await f.click('[data-approval-review]');assert.equal(f.find('[data-approval-panel]').hidden,false);f.initial.status='expired';await f.notify();assert.equal(f.find('[data-approval-panel]').hidden,true);assert.equal(f.commands.length,0);await f.click('[data-approval-review]');assert.equal(f.find('[data-approval-title]').textContent,'Run command');
 f.surface.setViewport({x:40,y:480,width:300,height:180});const panel=f.find('[data-approval-panel]');assert.ok(parseFloat(panel.style.left)>=40);assert.ok(parseFloat(panel.style.left)+parseFloat(panel.style.width)<=340);assert.ok(parseFloat(panel.style.top)>=480);assert.ok(parseFloat(panel.style.top)+parseFloat(panel.style.maxHeight)<=660);
 }finally{await f.done();}
});

test('idle companion offers a running worker permission without revealing its messages',async()=>{
 const f=await setup();try{
  f.snapshot.activity={phase:'idle',conversationId:'c',runId:null};
  f.projection.approvals=[];f.projection.runs=[];
  f.snapshot.workspace.projections.worker={messages:[],streaming:[],runs:[{runId:'worker-run',state:'running'}],approvals:[approval('worker-permission','worker-run','worker')]};
  await f.notify();assert.equal(f.find('[data-approval-review]').hidden,false);
  await f.click('[data-approval-review]');await f.click('[data-approval-allow]');
  assert.deepEqual(f.commands,[{kind:'decide_approval',permissionRequestId:'worker-permission',decision:'allow_once'}]);
  assert.equal(f.snapshot.workspace.activeConversationId,'c');
  f.snapshot.workspace.projections.worker.runs[0].state='cancelled';await f.notify();
  assert.equal(f.find('[data-approval-review]').hidden,true);
 }finally{await f.done();}
});

test('only offered session and always choices appear, and a saved session choice retries as itself',async()=>{
 const f=await setup({dispatch:()=>Promise.reject(new Error('Offline'))});try{f.initial.allowSession=true;f.initial.allowAlways=false;await f.notify();await f.click('[data-approval-review]');assert.equal(f.find('[data-approval-session]').hidden,false);assert.equal(f.find('[data-approval-always]').hidden,true);
 await f.click('[data-approval-session]');assert.deepEqual(f.commands,[{kind:'decide_approval',permissionRequestId:'p',decision:'allow_session'}]);
 f.initial.status='allowed_session';await f.notify();await f.click('[data-approval-retry]');assert.deepEqual(f.commands[1],f.commands[0]);
 }finally{await f.done();}
});
