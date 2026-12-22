import test from 'node:test';
import assert from 'node:assert/strict';
import { Window } from 'happy-dom';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { AvatarPresentation, mountAvatarDesktop } from '../dist-extension/desktopExtension.js';

test('derivative delegates one mount and forwards the live facade without starting a host',async()=>{
  const facade = {getSnapshot(){},subscribe(){},dispatch(){}};
  let mounts=0; const container={}; const root={unmount(){}};
  const result=await mountAvatarDesktop(container,async(node,options)=>{
    mounts++;assert.equal(node,container);
    const element=options.renderPresentation(facade);
    assert.equal(element.props.presentation,facade);
    return root;
  });
  assert.equal(result,root);assert.equal(mounts,1);
});

for (const minimal of [false,true]) test(`component resource ownership and canonical Stop work for ${minimal?'minimal interrupted native':'normal active'} presentation`,async()=>{
  const window=new Window();
  const saved=new Map();
  for (const key of ['window','document','HTMLElement','AbortController','ResizeObserver','MutationObserver','requestAnimationFrame','cancelAnimationFrame','innerWidth','innerHeight','IS_REACT_ACT_ENVIRONMENT']) {
    saved.set(key,Object.getOwnPropertyDescriptor(globalThis,key));
    const value=key==='IS_REACT_ACT_ENVIRONMENT'?true:['requestAnimationFrame','cancelAnimationFrame'].includes(key)?window[key].bind(window):window[key];Object.defineProperty(globalThis,key,{value,configurable:true,writable:true});
  }
  try {
    const host=window.document.createElement('div');window.document.body.append(host);
    const root=createRoot(host);let subscribed=0,unsubscribed=0,disposed=0;const commands=[];
    const run={runId:'r',state:minimal?'interrupted':'running',harnessKind:'hermes',errorCode:minimal?'native_human_outcome':null};
    const snapshot={contractVersion:1,activity:{phase:minimal?'error':'working',conversationId:'c',runId:'r'},capabilities:{cancelRun:true},workspace:{activeConversationId:'c',projections:{c:{runs:[run],messages:[],streaming:[],approvals:[]}}}};
    const presentation={getSnapshot:()=>snapshot,subscribe:()=>{subscribed++;return()=>unsubscribed++;},async dispatch(command){commands.push(command);}};
    const renderer=()=>({update(){},wave(){},async loadModel(){return true;},dispose(){disposed++;}});
    await act(async()=>root.render(React.createElement(AvatarPresentation,{presentation,createRenderer:renderer,minimal})));
    assert.equal(subscribed,1);
    const stop=host.querySelector('[data-cancel]');assert.equal(stop.hidden,false);
    if(minimal){
      assert.ok(stop.closest('.composer-expanded'));assert.equal(stop.getAttribute('aria-label'),'Stop response');
      host.querySelector('[data-stage]').dispatchEvent(new window.KeyboardEvent('keydown',{key:'Enter',bubbles:true}));
      assert.equal(host.querySelector('.composer-expanded').hidden,false);
    }
    await act(async()=>host.querySelector('[data-cancel]').click());
    assert.deepEqual(commands,[{kind:'cancel_run',conversationId:'c',runId:'r'}]);
    assert.equal(host.querySelector('[data-chat]').hidden,true);
    await act(async()=>root.unmount());
    assert.equal(unsubscribed,1);assert.equal(disposed,1);
  } finally {
    for (const [key,descriptor] of saved) {if(descriptor)Object.defineProperty(globalThis,key,descriptor);else delete globalThis[key];}
    await window.happyDOM.close();
  }
});

test('native presentation keeps failed attachment manual and unmounts without host stop',async()=>{
  const {NativeAvatarPresentation}=await import('../dist-extension/desktopExtension.js');
  const window=new Window();const saved=new Map();
  const keys=['window','document','HTMLElement','AbortController','ResizeObserver','MutationObserver','requestAnimationFrame','cancelAnimationFrame','innerWidth','innerHeight','IS_REACT_ACT_ENVIRONMENT'];
  for(const key of keys){saved.set(key,Object.getOwnPropertyDescriptor(globalThis,key));let value=key==='IS_REACT_ACT_ENVIRONMENT'?true:window[key];if(['requestAnimationFrame','cancelAnimationFrame'].includes(key))value=value.bind(window);Object.defineProperty(globalThis,key,{value,configurable:true,writable:true});}
  try{
    const host=window.document.createElement('div');window.document.body.append(host);const root=createRoot(host);
    let released=0,subscribed=0,unsubscribed=0,disposed=0;
    const presentation={getSnapshot:()=>({contractVersion:1,activity:{phase:'idle',conversationId:null,runId:null},capabilities:{cancelRun:false},workspace:{}}),subscribe:()=>{subscribed++;return()=>unsubscribed++;},async dispatch(){throw new Error('unexpected command');}};
    const overlay={async acquire(){return {supported:false,nonactivating:false,reason:'Permission denied; manual window positioning.',async release(){released++;}};}};
    const renderer=()=>({update(){},wave(){},async loadModel(){return true;},dispose(){disposed++;}});
    await act(async()=>root.render(React.createElement(NativeAvatarPresentation,{presentation,overlay,createRenderer:renderer})));
    assert.equal(window.document.body.dataset.avatarOverlay,'true');
    assert.match(host.querySelector('[data-send]').title,/Permission denied; manual window positioning/);
    assert.equal(host.querySelector('.avatar-native-tools'),null);
    assert.equal(subscribed,1);assert.equal(released,0);
    await act(async()=>root.unmount());assert.equal(released,1);assert.equal(unsubscribed,1);assert.equal(disposed,1);
  }finally{for(const [key,descriptor]of saved){if(descriptor)Object.defineProperty(globalThis,key,descriptor);else delete globalThis[key];}await window.happyDOM.close();}
});


test('avatar click toggles only text input/send, preserves draft and refuses disconnected dispatch',async()=>{
  const window=new Window();const saved=new Map();
  for(const key of ['window','document','HTMLElement','AbortController','IS_REACT_ACT_ENVIRONMENT']){saved.set(key,Object.getOwnPropertyDescriptor(globalThis,key));Object.defineProperty(globalThis,key,{value:key==='IS_REACT_ACT_ENVIRONMENT'?true:window[key],configurable:true,writable:true});}
  try{
    const host=window.document.createElement('div');window.document.body.append(host);const root=createRoot(host);let commands=0;
    const presentation={getSnapshot:()=>({contractVersion:1,activity:{phase:'idle',conversationId:null,runId:null},capabilities:{cancelRun:false},workspace:{}}),subscribe:()=>()=>{},async dispatch(){commands++;}};
    const scales=[];
    const renderer=()=>({geometry:()=>({hit:{x:50,y:50,width:150,height:250}}),scaleByWheel:delta=>scales.push(delta),update(){},wave(){},async loadModel(){return true;},dispose(){}});
    await act(async()=>root.render(React.createElement(AvatarPresentation,{presentation,createRenderer:renderer,minimal:true,canSend:false})));
    const visible=node=>!node.closest('[hidden]');
    assert.equal([...host.querySelectorAll('button')].filter(visible).length,0);
    assert.equal([...host.querySelectorAll('input,textarea')].filter(visible).length,0);
    const click=async()=>{host.querySelector('[data-stage]').dispatchEvent(new window.MouseEvent('click',{bubbles:true,clientX:100,clientY:100,detail:1}));await new Promise(resolve=>window.setTimeout(resolve,480));};
    await click();
    assert.equal(host.querySelector('[data-prompt]').dataset.expanded,'true');
    assert.deepEqual([...host.querySelectorAll('button')].filter(visible).map(node=>node.getAttribute('aria-label')),['Send message']);
    assert.equal([...host.querySelectorAll('input,textarea')].filter(visible).length,1);
    const input=host.querySelector('#avatar-prompt');input.value='Hello';
    host.querySelector('[data-prompt]').dispatchEvent(new window.Event('submit',{bubbles:true,cancelable:true}));
    assert.equal(commands,0);assert.equal(host.querySelector('[data-send]').disabled,true);assert.match(host.querySelector('[data-send]').title,/No agent connected/);
    assert.equal(input.value,'Hello');await click();
    assert.equal(host.querySelector('[data-prompt]').dataset.expanded,'false');
    assert.equal(input.value,'Hello');assert.equal([...host.querySelectorAll('button')].filter(visible).length,0);
    assert.equal(host.querySelector('[data-compose],[data-collapse],[data-voice]'),null);
    const normalWheel=new window.WheelEvent('wheel',{bubbles:true,cancelable:true,deltaY:120});host.querySelector("[data-stage]").dispatchEvent(normalWheel);assert.equal(normalWheel.defaultPrevented,false);assert.deepEqual(scales,[]);
    const shiftWheel=new window.WheelEvent('wheel',{bubbles:true,cancelable:true,shiftKey:true,deltaX:-100,deltaY:0});Object.defineProperty(shiftWheel,'shiftKey',{value:true});host.querySelector("[data-stage]").dispatchEvent(shiftWheel);assert.equal(shiftWheel.defaultPrevented,true);await new Promise(resolve=>window.requestAnimationFrame(resolve));assert.deepEqual(scales,[-100]);
    await act(async()=>root.unmount());
  }finally{for(const[key,descriptor]of saved){if(descriptor)Object.defineProperty(globalThis,key,descriptor);else delete globalThis[key];}await window.happyDOM.close();}
});

test('shift wheel separates model and all overlay UI scales, and restores both after remount',async()=>{
  const window=new Window();const saved=new Map();
  for(const key of ['window','document','HTMLElement','AbortController','IS_REACT_ACT_ENVIRONMENT']){
    saved.set(key,Object.getOwnPropertyDescriptor(globalThis,key));Object.defineProperty(globalThis,key,{value:key==='IS_REACT_ACT_ENVIRONMENT'?true:window[key],configurable:true,writable:true});
  }
  let root;
  try{
    const {createAvatarScalePreference}=await import('../src/chatState.mjs');
    window.document.body.dataset.avatarOverlay='true';
    const host=window.document.createElement('div');window.document.body.append(host);
    const sibling=window.document.createElement('button');sibling.dataset.overlayRegion='';window.document.body.append(sibling);
    const presentation={getSnapshot:()=>({contractVersion:1,activity:{phase:'idle'},capabilities:{cancelRun:false},workspace:{}}),subscribe:()=>()=>{},async dispatch(){}};
    const modelWheels=[];
    const renderer=node=>{
      const preference=createAvatarScalePreference(()=>window.localStorage);node.dataset.modelScale=String(preference.current);
      return{update(){},wave(){},async loadModel(){return true;},dispose(){},scaleByWheel(delta){modelWheels.push(delta);node.dataset.modelScale=String(preference.wheel(delta));}};
    };
    const mount=async()=>{root=createRoot(host);await act(async()=>root.render(React.createElement(AvatarPresentation,{presentation,createRenderer:renderer,minimal:true})));};
    const wheel=(node,shift=true,delta=-120,deltaMode=0)=>{
      const event=new window.WheelEvent('wheel',{bubbles:true,cancelable:true,deltaX:delta,deltaY:0,deltaMode});
      Object.defineProperty(event,'shiftKey',{value:shift});node.dispatchEvent(event);return event;
    };
    await mount();
    const ui=host.querySelector('.assistant-avatar-host');const stage=host.querySelector('[data-stage]');
    assert.equal(ui.style.getPropertyValue('--avatar-ui-scale'),'1');
    wheel(stage);await new Promise(resolve=>window.requestAnimationFrame(resolve));const modelSize=stage.dataset.modelScale;
    assert.equal(modelWheels.length,1);assert.notEqual(modelSize,'0.3');
    assert.equal(ui.style.getPropertyValue('--avatar-ui-scale'),'1','Resizing the avatar must not resize text');
    assert.equal(wheel(host.querySelector('#avatar-prompt')).defaultPrevented,true);
    // UI scale previews commit after the wheel burst finishes.
    await new Promise(resolve=>window.setTimeout(resolve,220));
    const textSize=ui.style.getPropertyValue('--avatar-ui-scale');assert.ok(Number(textSize)>1);
    assert.equal(stage.dataset.modelScale,modelSize);assert.equal(modelWheels.length,1,'Resizing text must not resize the avatar');
    for(const selector of ['[data-speech]','[data-send]'])wheel(host.querySelector(selector));
    wheel(sibling,true,-2,1);
    await new Promise(resolve=>window.setTimeout(resolve,220));
    const finalTextSize=ui.style.getPropertyValue('--avatar-ui-scale');assert.ok(Number(finalTextSize)>Number(textSize));
    assert.equal(window.document.body.style.getPropertyValue('--avatar-ui-scale'),finalTextSize);
    assert.equal(modelWheels.length,1,'Sibling controls and message children share only the UI scale');
    assert.equal(wheel(host.querySelector('#avatar-prompt'),false).defaultPrevented,false);
    assert.equal(wheel(host,false).defaultPrevented,false);
    await act(async()=>root.unmount());root=null;
    await mount();
    assert.equal(host.querySelector('[data-stage]').dataset.modelScale,modelSize);
    assert.equal(host.querySelector('.assistant-avatar-host').style.getPropertyValue('--avatar-ui-scale'),finalTextSize);
  }finally{
    if(root)await act(async()=>root.unmount());
    for(const[key,descriptor]of saved){if(descriptor)Object.defineProperty(globalThis,key,descriptor);else delete globalThis[key];}await window.happyDOM.close();
  }
});

test('native hit-region recovery clears only its own warning and preserves the send hint',async()=>{
  const {NativeAvatarPresentation}=await import('../dist-extension/desktopExtension.js');
  const window=new Window();const saved=new Map();
  const keys=['window','document','HTMLElement','Element','AbortController','ResizeObserver','MutationObserver','requestAnimationFrame','cancelAnimationFrame','innerWidth','innerHeight','IS_REACT_ACT_ENVIRONMENT'];
  for(const key of keys){saved.set(key,Object.getOwnPropertyDescriptor(globalThis,key));let value=key==='IS_REACT_ACT_ENVIRONMENT'?true:window[key];if(['requestAnimationFrame','cancelAnimationFrame'].includes(key))value=value.bind(window);Object.defineProperty(globalThis,key,{value,configurable:true,writable:true});}
  let root;
  try{
    const host=window.document.createElement('div');window.document.body.append(host);root=createRoot(host);
    let fail=true,calls=0;
    const presentation={getSnapshot:()=>({contractVersion:1,activity:{phase:'idle',conversationId:null,runId:null},capabilities:{cancelRun:false},workspace:{}}),subscribe:()=>()=>{},async dispatch(){throw new Error('Layout recovery must not dispatch an agent command');}};
    const overlay={async acquire(){return{supported:true,nonactivating:true,async resize(){},async setRegions(){calls++;if(fail)throw new Error('Native viewport or hit-region validation failed.');},async placement(){return 0;},async settingsMenu(){throw new Error('Native settings unavailable.');},async release(){}};}};
    const renderer=node=>{node.innerHTML='<canvas></canvas>';return{update(){},wave(){},geometry:()=>({seatX:100,seatY:150,feetY:300,hit:{x:50,y:50,width:150,height:250}}),async loadModel(){return true;},dispose(){}};};
    const frame=()=>new Promise(resolve=>window.setTimeout(resolve,50));
    await act(async()=>{root.render(React.createElement(NativeAvatarPresentation,{presentation,overlay,createRenderer:renderer}));await frame();});
    // The acquisition schedules layout after mounting; wait for that actual publish.
    await act(frame);
    const panel=host.querySelector('.avatar-extension'),send=host.querySelector('[data-send]');
    assert.ok(calls>0);assert.match(panel.dataset.overlayError,/Overlay positioning unavailable/);
    assert.match(send.title,/Overlay positioning unavailable/);
    fail=false;
    await act(async()=>{window.dispatchEvent(new window.Event('resize'));await frame();});
    assert.equal(panel.dataset.overlayError,undefined);
    assert.equal(send.title,'Send message');
    // A successful geometry publication cannot erase a newer settings failure.
    await act(async()=>host.querySelector('canvas').dispatchEvent(new window.MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:100,clientY:100})));
    assert.match(panel.dataset.overlayError,/Avatar settings unavailable/);
    await act(async()=>{window.dispatchEvent(new window.Event('resize'));await frame();});
    assert.equal(panel.dataset.overlayError,'Avatar settings unavailable. Use the tray menu.');
    assert.equal(send.title,'Avatar settings unavailable. Use the tray menu.');
  }finally{
    if(root)await act(async()=>root.unmount());
    for(const[key,descriptor]of saved){if(descriptor)Object.defineProperty(globalThis,key,descriptor);else delete globalThis[key];}
    await window.happyDOM.close();
  }
});

test('avatar pointer drag sends screen deltas through existing overlay without restarting host',async()=>{
  const {NativeAvatarPresentation}=await import('../dist-extension/desktopExtension.js');
  const window=new Window();const saved=new Map();
  const keys=['window','document','HTMLElement','AbortController','ResizeObserver','MutationObserver','requestAnimationFrame','cancelAnimationFrame','innerWidth','innerHeight','IS_REACT_ACT_ENVIRONMENT'];
  for(const key of keys){saved.set(key,Object.getOwnPropertyDescriptor(globalThis,key));let value=key==='IS_REACT_ACT_ENVIRONMENT'?true:window[key];if(['requestAnimationFrame','cancelAnimationFrame'].includes(key))value=value.bind(window);Object.defineProperty(globalThis,key,{value,configurable:true,writable:true});}
  try{
    const host=window.document.createElement('div');window.document.body.append(host);const root=createRoot(host);const moves=[];let releases=0;
    const presentation={getSnapshot:()=>({contractVersion:1,activity:{phase:'idle',conversationId:null,runId:null},capabilities:{cancelRun:false},workspace:{}}),subscribe:()=>()=>{},async dispatch(){throw new Error('Drag must never dispatch an agent command');}};
    const overlay={async acquire(){return {supported:true,async resize(){},nonactivating:true,async setRegions(){},async moveBy(x,y){moves.push({x,y});},async placement(){return 0;},async release(){releases++;}};}};
    const geometry={seatX:100,seatY:150,feetY:300,hit:{x:50,y:50,width:150,height:250}};
    const renderer=node=>{node.innerHTML='<canvas></canvas>';return {update(){},wave(){},geometry:()=>geometry,setSeated(){},async loadModel(){return true;},dispose(){}};};
    await act(async()=>root.render(React.createElement(NativeAvatarPresentation,{presentation,overlay,createRenderer:renderer})));
    const canvas=host.querySelector('canvas');let captured=false;canvas.setPointerCapture=()=>captured=true;canvas.hasPointerCapture=()=>captured;canvas.releasePointerCapture=()=>captured=false;
    const pointer=(type,x,y)=>canvas.dispatchEvent(new window.PointerEvent(type,{bubbles:true,pointerId:1,button:0,clientX:100,clientY:100,screenX:x,screenY:y}));
    await act(async()=>{pointer('pointerdown',500,400);pointer('pointermove',520,415);pointer('pointermove',530,420);pointer('pointerup',530,420);await new Promise(resolve=>setTimeout(resolve,50));});
    assert.equal(captured,false);assert.equal(moves.reduce((n,m)=>n+m.x,0),30);assert.equal(moves.reduce((n,m)=>n+m.y,0),20);assert.equal(releases,0);
    await act(async()=>root.unmount());assert.equal(releases,1);
  }finally{for(const [key,descriptor]of saved){if(descriptor)Object.defineProperty(globalThis,key,descriptor);else delete globalThis[key];}await window.happyDOM.close();}
});

test('speech bubbles include canonical user/assistant roles and streaming, excluding system and markup execution',async()=>{
  const window=new Window();const saved=new Map();
  // Inspect expiry without a separate asynchronous Web Animations timeline.
  window.Element.prototype.animate=undefined;
  for(const key of ['window','document','HTMLElement','AbortController','IS_REACT_ACT_ENVIRONMENT']){saved.set(key,Object.getOwnPropertyDescriptor(globalThis,key));Object.defineProperty(globalThis,key,{value:key==='IS_REACT_ACT_ENVIRONMENT'?true:window[key],configurable:true,writable:true});}
  try{
    const host=window.document.createElement('div');window.document.body.append(host);const root=createRoot(host);let notify;
    const projection={runs:[],messages:[{messageId:'u',conversationId:'c',role:'user',text:'User prompt',status:'final'},{messageId:'s',conversationId:'c',role:'system',text:'Internal system prompt',status:'final'},{messageId:'a',conversationId:'c',role:'assistant',text:'<img src=x onerror=alert(1)>',status:'streaming'}],streaming:[{messageId:'a',conversationId:'c',text:'Hello from the agent'}]};
    const snapshot={contractVersion:1,activity:{phase:'thinking',conversationId:'c',runId:'r'},capabilities:{cancelRun:false},workspace:{activeConversationId:'c',projections:{c:projection}}};
    const presentation={getSnapshot:()=>snapshot,subscribe:listener=>{notify=listener;return()=>{};},async dispatch(){throw new Error('View must not send');}};
    const renderer=()=>({geometry:()=>({hit:{x:190,y:220,width:40,height:110}}),update(){},wave(){},async loadModel(){return true;},dispose(){}});
    await act(async()=>root.render(React.createElement(AvatarPresentation,{presentation,createRenderer:renderer,minimal:true})));
    const speech=host.querySelector('[data-speech]');speech.dispatchEvent(new window.PointerEvent('pointerenter'));assert.equal(speech.hidden,false);assert.equal(speech.textContent,'User promptHello from the agent');assert.deepEqual([...speech.querySelectorAll('.avatar-message')].map(n=>n.dataset.role),['user','assistant']);
    projection.messages[2]={messageId:'a',conversationId:'c',role:'assistant',text:'<img src=x onerror=alert(1)>',status:'final'};
    await act(async()=>notify());assert.equal(speech.querySelectorAll('.avatar-message').length,2);assert.equal(speech.textContent,'User prompt<img src=x onerror=alert(1)>');assert.equal(speech.querySelector('img'),null);
    snapshot.workspace.activeConversationId='other';snapshot.activity.conversationId='other';await act(async()=>notify());assert.equal(speech.hidden,true);assert.equal(speech.textContent,'');
    await act(async()=>root.unmount());
  }finally{for(const[key,descriptor]of saved){if(descriptor)Object.defineProperty(globalThis,key,descriptor);else delete globalThis[key];}await window.happyDOM.close();}
});

test('avatar right-click opens live tray settings, pages submenus and dismisses without agent dispatch',async()=>{
  const {NativeAvatarPresentation}=await import('../dist-extension/desktopExtension.js');
  const window=new Window();const saved=new Map();
  const keys=['window','document','HTMLElement','Element','AbortController','ResizeObserver','MutationObserver','requestAnimationFrame','cancelAnimationFrame','innerWidth','innerHeight','IS_REACT_ACT_ENVIRONMENT'];
  for(const key of keys){saved.set(key,Object.getOwnPropertyDescriptor(globalThis,key));let value=key==='IS_REACT_ACT_ENVIRONMENT'?true:window[key];if(['requestAnimationFrame','cancelAnimationFrame'].includes(key))value=value.bind(window);Object.defineProperty(globalThis,key,{value,configurable:true,writable:true});}
  try{
    const host=window.document.createElement('div');window.document.body.append(host);const root=createRoot(host);const actions=[];let reads=0,releases=0;
    const presentation={getSnapshot:()=>({contractVersion:1,activity:{phase:'idle',conversationId:null,runId:null},capabilities:{cancelRun:false},workspace:{}}),subscribe:()=>()=>{},async dispatch(){throw new Error('Settings must never dispatch an agent command');}};
    let verified=false, acknowledgements=0, resolveMove, pose=null, ready=false;
    const menu=[{id:'position',label:'Position',enabled:true,items:[{id:'avatar-place-bottom',label:'Sit at display bottom',enabled:true}]},{id:'avatar-debug',label:'Show window outlines',enabled:true}];
    const overlay={async acquire(){return {supported:true,async resize(){},nonactivating:true,async setRegions(){},async placement(){return 0;},async settingsMenu(){reads++;return menu;},async settingsAction(id){actions.push(id);return id.startsWith('finish-layout-')?true:verified;},async release(){releases++;}};}};
    const geometry={seatX:100,seatY:150,feetY:300,hit:{x:50,y:50,width:150,height:250}};
    const renderer=node=>{node.innerHTML='<canvas></canvas>';return {update(){},wave(){},sceneAction(action){pose=action;return true;},sceneActive(){return Boolean(pose);},pullReady(){return ready;},acknowledgeLayout(){acknowledgements++;},geometry:()=>geometry,setSeated(){},async loadModel(){return true;},dispose(){}};};
    await act(async()=>root.render(React.createElement(NativeAvatarPresentation,{presentation,overlay,createRenderer:renderer})));
    const extension=host.querySelector('.avatar-extension');extension.getBoundingClientRect=()=>({left:0,top:0,right:420,bottom:660});
    const canvas=host.querySelector('canvas'),popup=host.querySelector('.avatar-settings');
    const rightClick=(x,y)=>{const event=new window.MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:x,clientY:y,button:2});canvas.dispatchEvent(event);return event;};
    await act(async()=>assert.equal(rightClick(10,10).defaultPrevented,false));assert.equal(reads,0);
    await act(async()=>assert.equal(rightClick(100,100).defaultPrevented,true));assert.equal(reads,1);assert.equal(popup.hidden,false);
    popup.querySelector('[data-settings-id="position"]').click();assert.equal(popup.querySelector('[data-settings-id="avatar-debug"]'),null);assert.match(popup.querySelector('.settings-back').textContent,/Position/);
    popup.querySelector('[data-settings-id="avatar-place-bottom"]').click();await Promise.resolve();assert.deepEqual(actions,['avatar-place-bottom']);assert.equal(popup.hidden,true);
    menu[1].label='Hide window outlines';await act(async()=>rightClick(100,100));assert.match(popup.textContent,/Hide window outlines/);
    popup.dispatchEvent(new window.KeyboardEvent('keydown',{bubbles:true,key:'Escape'}));assert.equal(popup.hidden,true);
    await act(async()=>rightClick(100,100));window.dispatchEvent(new window.PointerEvent('pointerdown',{bubbles:true}));assert.equal(popup.hidden,true);
    await act(async()=>rightClick(100,100));popup.getBoundingClientRect=()=>({x:8,y:100,width:236,height:258});
    window.dispatchEvent(new window.PointerEvent('pointermove',{bubbles:true,clientX:120,clientY:160}));assert.equal(popup.hidden,false);
    window.dispatchEvent(new window.PointerEvent('pointermove',{bubbles:true,clientX:900,clientY:700}));assert.equal(popup.hidden,true);
    const snapshot=presentation.getSnapshot();
    const message={role:'assistant',conversationId:'c',status:'final',messageId:'m',text:'First → Second'};
    snapshot.workspace={activeConversationId:'c',projections:{c:{messages:[message]}}};
    presentation.getSnapshot=()=>snapshot;
    await act(async()=>rightClick(100,100));
    popup.querySelector('[data-settings-id="stage"]').click();
    await act(async()=>popup.querySelector('[data-settings-id="stage-wide"]').click());
    assert.equal(host.querySelector('.avatar-performance').hidden,false);
    assert.equal(host.querySelectorAll('[data-diagram=true] span').length,2);
    await act(async()=>host.querySelector('[data-end]').click());
    assert.equal(host.querySelector('.avatar-performance').hidden,true);
    assert.ok(actions.every(id=>!id.startsWith('stage')));
    menu.push({id:'layout-confirm-7',label:'Center',enabled:true});
    for(const result of [false,true]){
      verified=result;
      await act(async()=>rightClick(100,100));
      await act(async()=>popup.querySelector('[data-settings-id="layout-confirm-7"]').click());
      assert.equal(acknowledgements,result?1:0);
    }
    verified='armed';
    const selectMove=async()=>{
      await act(async()=>rightClick(100,100));
      await act(async()=>popup.querySelector('[data-settings-id="layout-confirm-7"]').click());
      assert.equal(pose,'pull');
    };
    await selectMove();
    window.dispatchEvent(new window.KeyboardEvent('keydown',{key:'Escape'}));
    await new Promise(resolve=>setTimeout(resolve,85));
    assert.equal(actions.includes('finish-layout-layout-confirm-7'),false);
    await selectMove();
    ready=true;
    await new Promise(resolve=>setTimeout(resolve,85));
    assert.equal(actions.filter(id=>id==='finish-layout-layout-confirm-7').length,1);
    assert.equal(acknowledgements,2);
    verified=new Promise(resolve=>{resolveMove=resolve;});
    await act(async()=>rightClick(100,100));
    await act(async()=>popup.querySelector('[data-settings-id="layout-confirm-7"]').click());
    snapshot.workspace.activeConversationId='other';
    await act(async()=>resolveMove(true));
    assert.equal(acknowledgements,2,'late result must not animate another conversation');
    await act(async()=>root.unmount());assert.equal(releases,1);assert.equal(host.querySelector('.avatar-settings'),null);
  }finally{for(const[key,descriptor]of saved){if(descriptor)Object.defineProperty(globalThis,key,descriptor);else delete globalThis[key];}await window.happyDOM.close();}
});


test('sign-in and readiness changes preserve the loaded native avatar and draft while gating submissions',async()=>{
 const {NativeAvatarPresentation}=await import('../dist-extension/desktopExtension.js');
 const window=new Window(),saved=new Map();
 const keys=['window','document','HTMLElement','AbortController','ResizeObserver','MutationObserver','requestAnimationFrame','cancelAnimationFrame','innerWidth','innerHeight','IS_REACT_ACT_ENVIRONMENT'];
 for(const key of keys){saved.set(key,Object.getOwnPropertyDescriptor(globalThis,key));let value=key==='IS_REACT_ACT_ENVIRONMENT'?true:window[key];if(['requestAnimationFrame','cancelAnimationFrame'].includes(key))value=value.bind(window);Object.defineProperty(globalThis,key,{value,configurable:true,writable:true});}
 let root;
 try{
  const host=window.document.createElement('div');window.document.body.append(host);root=createRoot(host);
  let mounts=0,disposes=0,loads=0,leases=0;const commands=[];
  const presentation={getSnapshot:()=>({contractVersion:1,activity:{phase:'idle',conversationId:null,runId:null},capabilities:{cancelRun:false},workspace:{}}),subscribe:()=>()=>{},async dispatch(command){commands.push(command);}};
  const overlay={async acquire(){leases++;return{supported:false,reason:'Manual positioning',async release(){}};},async readSelectedModel(){return new Uint8Array([1,2,3]);},async readSelectedAnimation(){throw new Error('No selected animation');}};
  const subscribeToMenu=async()=>()=>{};
  const renderer=stage=>{mounts++;const canvas=window.document.createElement('canvas');stage.append(canvas);return{geometry:()=>({hit:{x:50,y:50,width:150,height:250}}),update(){},wave(){},async loadModel(){loads++;canvas.dataset.loaded='true';return true;},dispose(){disposes++;canvas.remove();}};};
  const render=connected=>root.render(React.createElement(NativeAvatarPresentation,{presentation,overlay,subscribeToMenu,createRenderer:renderer,connected}));
  await act(async()=>render(false));assert.equal(loads,1);
  const stage=host.querySelector('[data-stage]'),canvas=stage.querySelector('canvas'),input=host.querySelector('#avatar-prompt');
  stage.click();input.value='Keep my draft';
  const submit=()=>host.querySelector('[data-prompt]').dispatchEvent(new window.Event('submit',{bubbles:true,cancelable:true}));
  submit();assert.equal(commands.length,0);
  await act(async()=>render(true));
  assert.equal(mounts,1,'Connection readiness must not replace the renderer containing the selected VRM');
  assert.equal(disposes,0);assert.equal(loads,1);assert.equal(leases,1);
  assert.equal(host.querySelector('[data-stage] canvas'),canvas);assert.equal(canvas.dataset.loaded,'true');
  assert.equal(host.querySelector('#avatar-prompt'),input);assert.equal(input.value,'Keep my draft');assert.equal(host.querySelector('[data-prompt]').dataset.expanded,'true');
  assert.equal(host.querySelector('[data-send]').disabled,false);
  await act(async()=>submit());assert.deepEqual(commands,[{kind:'submit_prompt',text:'Keep my draft',conversationId:undefined}]);assert.equal(input.value,'');
  input.value='Wait for reconnection';await act(async()=>render(false));submit();
  assert.equal(commands.length,1);assert.equal(host.querySelector('[data-send]').disabled,true);assert.equal(input.value,'Wait for reconnection');
  assert.equal(mounts,1);assert.equal(disposes,0);assert.equal(canvas.dataset.loaded,'true');
 }finally{if(root)await act(async()=>root.unmount());for(const[key,descriptor]of saved){if(descriptor)Object.defineProperty(globalThis,key,descriptor);else delete globalThis[key];}await window.happyDOM.close();}
});

test('native replies retire across surface replacement and project only current pointing targets',async()=>{
 const {NativeAvatarPresentation}=await import('../dist-extension/desktopExtension.js');
 const window=new Window(),saved=new Map();
 const keys=['window','document','HTMLElement','AbortController','ResizeObserver','MutationObserver','requestAnimationFrame','cancelAnimationFrame','innerWidth','innerHeight','IS_REACT_ACT_ENVIRONMENT'];
 for(const key of keys){saved.set(key,Object.getOwnPropertyDescriptor(globalThis,key));let value=key==='IS_REACT_ACT_ENVIRONMENT'?true:window[key];if(['requestAnimationFrame','cancelAnimationFrame'].includes(key))value=value.bind(window);Object.defineProperty(globalThis,key,{value,configurable:true,writable:true});}
 try{
  window.__assistantAvatarClickTrace={version:1,enabled:true,sequence:0,records:[]};
  const host=window.document.createElement('div');window.document.body.append(host);const root=createRoot(host),replies=[],pointing=[];let mounts=0,disposes=0;
  const presentation={getSnapshot:()=>({contractVersion:1,activity:{phase:'idle',conversationId:null,runId:null},capabilities:{cancelRun:false},workspace:{}}),subscribe:()=>()=>{},async dispatch(){throw new Error('Diagnostics must not send');}};
  const overlay={async acquire(){return{supported:true,async resize(){},async setRegions(){},placement(){return new Promise(resolve=>replies.push(resolve));},async release(){}};}};
  const renderer=()=>{mounts++;return{setPointingTarget:target=>pointing.push(target),geometry:()=>({hit:{x:50,y:50,width:150,height:250}}),update(){},wave(){},setSeated(){},async loadModel(){return true;},dispose(){disposes++;}};};
  const render=createRenderer=>root.render(React.createElement(NativeAvatarPresentation,{presentation,overlay,createRenderer,connected:true}));
  await act(async()=>{render(renderer);});await new Promise(resolve=>setTimeout(resolve,40));assert.ok(replies.length>0);
  const stage=host.querySelector('[data-stage]');stage.click();const input=host.querySelector('#avatar-prompt');input.value='Private draft never in trace';assert.equal(host.querySelector('[data-prompt]').dataset.expanded,'true');
  await act(async()=>render(()=>renderer()));assert.equal(mounts,2);assert.equal(disposes,1);assert.notEqual(host.querySelector('[data-stage]'),stage);
  assert.equal(host.querySelector('[data-prompt]').dataset.expanded,'false');assert.equal(host.querySelector('#avatar-prompt').value,'');
  replies[0]({kind:0,cursor:{x:100,y:100},avatarClicks:1,avatarDoubleClicks:0,avatarSingleClicks:1,guidance:{status:'active',point:{x:900,y:100}}});await Promise.resolve();
  assert.deepEqual(pointing,[], 'A late reply must not point the replacement model at an old target');
  const records=window.__assistantAvatarClickTrace.records;
  assert.equal(records.filter(r=>r.event==='surface.mount').length,2);
  const reply=records.find(r=>r.event==='placement.reply');assert.equal(reply.fields.sameSurface,false);assert.notEqual(reply.fields.surface,reply.fields.currentSurface);
  assert.equal(records.find(r=>r.event==='native.counters'),undefined);
  window.dispatchEvent(new window.Event('resize'));await new Promise(resolve=>setTimeout(resolve,40));assert.ok(replies.length>1);
  replies.at(-1)({kind:0,cursor:null,guidance:{schemaVersion:1,runID:'r',ownerEpoch:'local',status:'active',point:{x:300,y:150}}});await Promise.resolve();
  assert.deepEqual(pointing,[{x:300,y:150}], 'Current native logical points pass to the renderer without scaling');
  replies[0]({kind:0,cursor:null,guidance:{status:'active',point:{x:900,y:100}}});await Promise.resolve();
  assert.deepEqual(pointing,[{x:300,y:150}]);
  window.dispatchEvent(new window.Event('resize'));await new Promise(resolve=>setTimeout(resolve,40));
  replies.at(-1)({kind:0,cursor:null,guidance:{status:'reobserve_required'}});await Promise.resolve();
  assert.equal(pointing.at(-1),null, 'Invalidated targets clear the pointing layer');
  assert.equal(host.querySelector('[data-prompt]').dataset.expanded,'false');assert.ok(!JSON.stringify(records).includes('Private draft'));
  await act(async()=>root.unmount());
 }finally{for(const[key,descriptor]of saved){if(descriptor)Object.defineProperty(globalThis,key,descriptor);else delete globalThis[key];}await window.happyDOM.close();}
});

test('native guidance Stop addresses the presented worker and ignores late acknowledgement after ownership changes',async()=>{
  const {NativeAvatarPresentation,createNativeOverlay}=await import('../dist-extension/desktopExtension.js');
  const window=new Window();const saved=new Map();
  const keys=['window','document','HTMLElement','AbortController','ResizeObserver','MutationObserver','requestAnimationFrame','cancelAnimationFrame','innerWidth','innerHeight','IS_REACT_ACT_ENVIRONMENT'];
  for(const key of keys){saved.set(key,Object.getOwnPropertyDescriptor(globalThis,key));let value=key==='IS_REACT_ACT_ENVIRONMENT'?true:window[key];if(['requestAnimationFrame','cancelAnimationFrame'].includes(key))value=value.bind(window);Object.defineProperty(globalThis,key,{value,configurable:true,writable:true});}
  let root;
  try{
    const host=window.document.createElement('div');window.document.body.append(host);root=createRoot(host);
    const commands=[];let finishStop,retired=false,goalEnabled=false,goalState='active',unavailableReads=0;const goalCalls=[],pointing=[];
    let guidance={schemaVersion:1,ownerEpoch:'panel-epoch',runID:'actual-worker-one',commandID:'step-one',instruction:'Choose Export; I will wait for you.',status:'active',markerDrawn:true};
    const overlay=createNativeOverlay(async(name,args)=>{
      if(name.endsWith('|attach'))return {supported:true,nonactivating:true};
      if(name.endsWith('|settings_menu'))return [];
      if(name.endsWith('|placement'))return {kind:0,guidance,visibleViewport:{x:0,y:0,width:900,height:700},cursor:null};
      if(name.endsWith('|stop_guidance')){commands.push(args);return new Promise(resolve=>finishStop=resolve);}
      if(name.endsWith('|desktop_control'))return {schemaVersion:1,supported:true,holder:'agent',owned:false,epoch:0};
      if(name.endsWith('|guidance_goal')){
        if(args.operation==='read'&&unavailableReads>0){unavailableReads--;throw Error('Native Hermes owner is still starting');}
        if(args.operation==='select'&&args.runId==='unrelated-worker')throw Error('Another goal remains selected');
        if(!goalEnabled)return {schemaVersion:1,supported:false};
        goalCalls.push(args);
        if(args.operation==='pause'){goalState='paused';guidance={schemaVersion:1,ownerEpoch:'panel-epoch',status:'idle',markerDrawn:false};}
        if(args.operation==='resume')goalState='active';
        if(args.operation==='stop')goalState='stopped';
        return {schemaVersion:1,supported:true,goalID:'goal:observed-goal',status:'ok',state:goalState};
      }
      if(name.endsWith('|dispose'))retired=true;
    });
    const presentation={getSnapshot:()=>({contractVersion:1,activity:{phase:'idle',conversationId:'companion',runId:null},capabilities:{cancelRun:true},workspace:{}}),subscribe:()=>()=>{},async dispatch(){throw new Error('Worker control must not cancel the idle companion');}};
    const renderer=()=>({geometry:()=>({hit:{x:200,y:220,width:100,height:250},seatX:250,seatY:300,feetY:470}),setPointingTarget:value=>pointing.push(value),update(){},wave(){},async loadModel(){return true;},dispose(){}});
    const renderGuidanceControls=({onStop,pending,feedback,instruction,onPause,onResume,canPause,canResume,goalPending,canTakeover,onTakeover})=>React.createElement('div',null,React.createElement('button',{onClick:onStop,disabled:pending},'Stop'),canPause&&React.createElement('button',{onClick:onPause,disabled:goalPending},'Pause'),canResume&&React.createElement('button',{onClick:onResume,disabled:goalPending},'Resume'),canTakeover&&React.createElement('button',{onClick:onTakeover},'Take over'),React.createElement('p',{'data-instruction':''},instruction),React.createElement('p',{role:'status'},feedback));
    const tick=()=>new Promise(resolve=>setTimeout(resolve,320));
    await act(async()=>{root.render(React.createElement(NativeAvatarPresentation,{presentation,overlay,createRenderer:renderer,renderGuidanceControls}));await tick();});
    await act(tick);
    const control=()=>host.querySelector('.avatar-guidance-controls');
    assert.ok(control(),'Active operational guidance exposes control even while the companion is idle');
    assert.ok(control().hasAttribute('data-overlay-region'),'Native hit regions include the controls');
    assert.equal(control().querySelector('button').disabled,false);
    assert.equal(control().querySelector('[data-instruction]').textContent,'Choose Export; I will wait for you.');
    guidance={...guidance,status:'reobserve_required'};
    await act(tick);
    assert.equal(control().querySelector('[data-instruction]').textContent,'The target changed. Waiting for a fresh observation.','A stale target must not keep an actionable instruction');
    guidance={...guidance,status:'active',commandID:'step-two',instruction:'Read <img src=x> as text.'};
    await act(tick);
    assert.equal(control().querySelector('[data-instruction]').textContent,'Read <img src=x> as text.','New instruction updates within the same actual worker');
    assert.equal(control().querySelector('img'),null,'Guidance text is not executable markup');
    await act(async()=>{control().querySelector('button').click();await Promise.resolve();});
    assert.deepEqual(commands,[{runId:'actual-worker-one',ownerEpoch:'panel-epoch'}]);
    assert.equal(control().querySelector('button').disabled,true);
    guidance={...guidance,runID:'actual-worker-two'};
    await act(tick);
    assert.equal(control().querySelector('button').disabled,false,'Pending cancellation cannot block fresh ownership observations');
    finishStop({schemaVersion:1,runID:'actual-worker-one',status:'cancellation_requested'});
    await act(tick);await act(tick);
    assert.equal(control().querySelector('button').disabled,false,'Old receipt does not disable a different worker');
    assert.equal(control().querySelector('[role="status"]').textContent,'','Old receipt is not a cancellation claim about the new worker');
    guidance={schemaVersion:1,ownerEpoch:'new-panel',status:'idle',markerDrawn:false};
    await act(tick);
    assert.equal(control(),null,'Retired guidance has no stale Stop target');
    // This owns UI lifetime and routing, not native goal mutation. The IPC
    // transport supplies canonical snapshots; the UI must retain only the goal
    // controls after the live marker/run disappears, and never send a new chat.
    goalEnabled=true;
    guidance={schemaVersion:1,ownerEpoch:'panel-epoch',runID:'actual-worker-three',status:'active',markerDrawn:true,instruction:'Read the current step.'};
    await act(tick);await act(tick);
    const button=label=>Array.from(control()?.querySelectorAll('button')??[]).find(node=>node.textContent===label);
    assert.ok(button('Pause'),'The presented managed goal exposes Pause');
    await act(async()=>{button('Pause').click();await tick();});
    await act(tick);
    assert.ok(button('Resume'),'Worker retirement must not remove the paused goal controls');
    assert.equal(control().querySelector('[data-instruction]').textContent,'Work is paused. Resume when you’re ready.');
    // Transport restoration is distinct from native bookmark persistence.
    // Remount with no marker/worker, let the first read fail during startup,
    // and verify a later read recovers only the original paused goal controls.
    await act(async()=>root.unmount());root=createRoot(host);unavailableReads=1;
    const beforeRestoreMutations=goalCalls.filter(call=>['pause','resume','stop'].includes(call.operation)).length;
    await act(async()=>{root.render(React.createElement(NativeAvatarPresentation,{presentation,overlay,createRenderer:renderer,renderGuidanceControls}));await tick();});
    await act(async()=>{await new Promise(resolve=>setTimeout(resolve,2200));});
    assert.ok(button('Resume'),'A failed startup read must not strand the saved paused goal');
    assert.equal(button('Take over'),undefined,'Restoration does not restore an input lease');
    assert.equal(goalCalls.filter(call=>['pause','resume','stop'].includes(call.operation)).length,beforeRestoreMutations,'Startup must not repeat a goal mutation');
    guidance={schemaVersion:1,ownerEpoch:'panel-epoch',runID:'unrelated-worker',status:'active',markerDrawn:true,instruction:'Type into an unrelated task.',point:{x:800,y:300}};
    await act(tick);
    assert.equal(button('Take over'),undefined,'Paused goal controls cannot take over a different task');
    assert.equal(pointing.at(-1),null);
    await act(async()=>{button('Resume').click();await tick();});
    await act(tick);
    assert.equal(control().querySelector('[data-instruction]').textContent,'Waiting for the next observed step.','A resumed goal cannot show instructions from another task');
    assert.equal(button('Take over'),undefined);
    assert.equal(pointing.at(-1),null,'A saved goal cannot point at another task’s target');
    assert.ok(button('Pause'),'Resume returns to the same goal without resurrecting its old marker');
    const mutationCalls=goalCalls.filter(call=>['pause','resume'].includes(call.operation));
    assert.deepEqual(mutationCalls,[{operation:'pause',goalId:'goal:observed-goal'},{operation:'resume',goalId:'goal:observed-goal'}]);
    guidance={schemaVersion:1,ownerEpoch:'panel-epoch',status:'idle',markerDrawn:false};
    await act(async()=>{button('Stop').click();await tick();});
    assert.equal(control(),null,'Terminal goal state retires retained controls');
    await act(async()=>root.unmount());root=undefined;assert.equal(retired,true);
  }finally{if(root)await act(async()=>root.unmount());for(const[key,descriptor]of saved){if(descriptor)Object.defineProperty(globalThis,key,descriptor);else delete globalThis[key];}await window.happyDOM.close();}
});

test('desktop takeover ignores late reads and Hand back survives guidance retirement and remount',async()=>{
 const {NativeAvatarPresentation,createNativeOverlay}=await import('../dist-extension/desktopExtension.js');
 const window=new Window(),saved=new Map();
 const keys=['window','document','HTMLElement','AbortController','ResizeObserver','MutationObserver','requestAnimationFrame','cancelAnimationFrame','innerWidth','innerHeight','IS_REACT_ACT_ENVIRONMENT'];
 for(const key of keys){saved.set(key,Object.getOwnPropertyDescriptor(globalThis,key));let value=key==='IS_REACT_ACT_ENVIRONMENT'?true:window[key];if(['requestAnimationFrame','cancelAnimationFrame'].includes(key))value=value.bind(window);Object.defineProperty(globalThis,key,{value,configurable:true,writable:true});}
 let root;
 try{
  const host=window.document.createElement('div');window.document.body.append(host);root=createRoot(host);
  let guidance={schemaVersion:1,ownerEpoch:'panel-one',runID:'worker-one',status:'active',markerDrawn:true,instruction:'Choose Export.',point:{x:300,y:200}};
  let readCount=0,lateRead,finishTakeover;const mutations=[],pointing=[];
  let receipt={schemaVersion:1,supported:true,holder:'agent',owned:false,epoch:0};
  const overlay=createNativeOverlay(async(name,args)=>{
   if(name.endsWith('|attach'))return{supported:true,nonactivating:true};
   if(name.endsWith('|settings_menu'))return[];
   if(name.endsWith('|placement'))return{kind:0,guidance,cursor:null};
   if(name.endsWith('|desktop_control')){
    if(args.operation==='read'){if(++readCount===2)return new Promise(resolve=>lateRead=resolve);return receipt;}
    mutations.push(args);
    if(args.operation==='takeover')return new Promise(resolve=>finishTakeover=resolve);
    return{schemaVersion:1,supported:true,holder:'agent',owned:false,epoch:2};
   }
  });
  const presentation={getSnapshot:()=>({contractVersion:1,activity:{phase:'idle',conversationId:'companion',runId:null},capabilities:{cancelRun:false},workspace:{}}),subscribe:()=>()=>{},async dispatch(){throw Error('Desktop control cannot prompt or replay an agent');}};
  const renderer=()=>({geometry:()=>({hit:{x:200,y:220,width:100,height:250},seatX:250,seatY:300,feetY:470}),setPointingTarget:value=>pointing.push(value),update(){},wave(){},async loadModel(){return true;},dispose(){}});
  const renderGuidanceControls=props=>React.createElement('div',null,
   props.desktopSupported&&React.createElement('button',{'data-desktop':'',onClick:props.humanControl?props.onHandback:props.onTakeover,disabled:props.controlPending||props.humanControl&&!props.ownsControl},props.humanControl?'Hand back':'Take over'),
   props.canStop&&React.createElement('button',{'data-stop':'',onClick:props.onStop},'Stop'),React.createElement('p',{'data-instruction':''},props.instruction));
  const render=()=>root.render(React.createElement(NativeAvatarPresentation,{presentation,overlay,createRenderer:renderer,renderGuidanceControls}));
  const tick=()=>new Promise(resolve=>setTimeout(resolve,320));
  await act(async()=>{render();await tick();});await act(tick);
  const button=()=>host.querySelector('[data-desktop]');
  assert.equal(button().textContent,'Take over');
  await act(async()=>new Promise(resolve=>setTimeout(resolve,2100)));
  assert.ok(lateRead,'An actual presentation refresh is pending before takeover');
  await act(async()=>{button().click();await Promise.resolve();});
  assert.deepEqual(mutations,[{operation:'takeover',runId:'worker-one',ownerEpoch:'panel-one'}]);
  assert.equal(button().disabled,true);
  assert.equal(pointing.at(-1),null,'Pending takeover retires pointing without claiming a lease receipt');
  receipt={schemaVersion:1,supported:true,holder:'human',owned:true,epoch:1};
  await act(async()=>{finishTakeover(receipt);await Promise.resolve();});
  assert.equal(button().textContent,'Hand back');
  guidance={schemaVersion:1,ownerEpoch:'panel-one',status:'idle',markerDrawn:false};
  await act(tick);
  assert.equal(host.querySelector('[data-stop]'),null,'An ended worker is no longer a Stop target');
  assert.ok(button(),'Ending the task cannot strand the persisted desktop lease');
  assert.equal(button().textContent,'Hand back','Ending the task cannot strand the persisted desktop lease');
  await act(async()=>{lateRead({schemaVersion:1,supported:true,holder:'agent',owned:false,epoch:0});await Promise.resolve();});
  assert.equal(button().textContent,'Hand back','An old read cannot overwrite the newer takeover receipt');
  assert.match(host.querySelector('[data-instruction]').textContent,/You have desktop control/);
  await act(async()=>root.unmount());root=createRoot(host);
  assert.equal(mutations.length,1,'Unmount must not implicitly return a credential-entry screen to Hermes');
  await act(async()=>{render();await tick();});await act(tick);
  assert.equal(button().textContent,'Hand back','A remount reads Hermes authority even without active guidance');
  await act(async()=>{button().click();await Promise.resolve();});
  assert.deepEqual(mutations.at(-1),{operation:'handback'});
  assert.equal(host.querySelector('.avatar-guidance-controls'),null,'A confirmed return retires idle controls');
  await act(async()=>root.unmount());root=undefined;
 }finally{if(root)await act(async()=>root.unmount());for(const[key,value]of saved){if(value)Object.defineProperty(globalThis,key,value);else delete globalThis[key];}await window.happyDOM.close();}
});

test('confirmed window pull requires observed two-hand contact on a current frame, fails closed on missing hand, unreachable pin, stale frame, Escape or timeout, and preserves quiet path',async()=>{
 const {NativeAvatarPresentation}=await import('../dist-extension/desktopExtension.js');
 const THREE=await import('three');
 const ts=await import('typescript');
 const fs=await import('node:fs');
 const pointingFile=new URL('./.pointing-ext-'+process.pid+'.mjs',import.meta.url);
 fs.writeFileSync(pointingFile,ts.transpileModule(fs.readFileSync(new URL('../src/pointingPose.ts',import.meta.url),'utf8'),{compilerOptions:{module:ts.ModuleKind.ESNext,target:ts.ScriptTarget.ES2022}}).outputText);
 const {createPointingRig}=await import(pointingFile.href);fs.unlinkSync(pointingFile);
 function makeRig(missing=[]){
  const root=new THREE.Group(),nodes=new Map();
  const bone=(name,parent,pos)=>{if(missing.includes(name))return null;const b=new THREE.Bone();b.name=name;b.position.set(...pos);parent.add(b);nodes.set(name,b);return b;};
  const hips=bone('hips',root,[0,1,0]),chest=bone('chest',hips,[0,.4,0]);bone('head',chest,[0,.3,0]);
  for(const [side,sign] of [['left',1],['right',-1]]){
   const u=bone(side+'UpperArm',chest,[sign*.2,.05,0]),l=u&&bone(side+'LowerArm',u,[sign*.3,0,0]);
   l&&bone(side+'Hand',l,[sign*.27,0,0]);
  }
  root.updateMatrixWorld(true);
  return createPointingRig(n=>nodes.get(n)??null);
 }
 const window=new Window(),saved=new Map();
 const keys=['window','document','HTMLElement','Element','AbortController','ResizeObserver','MutationObserver','requestAnimationFrame','cancelAnimationFrame','innerWidth','innerHeight','IS_REACT_ACT_ENVIRONMENT'];
 for(const key of keys){saved.set(key,Object.getOwnPropertyDescriptor(globalThis,key));let value=key==='IS_REACT_ACT_ENVIRONMENT'?true:window[key];if(['requestAnimationFrame','cancelAnimationFrame'].includes(key))value=value.bind(window);Object.defineProperty(globalThis,key,{value,configurable:true,writable:true});}
 let root;
 try{
  const host=window.document.createElement('div');window.document.body.append(host);root=createRoot(host);
  const actions=[];let finishResult=true,acknowledgements=0,pose=null,sceneToken=0,frameId=0,contact=null,activeRig=makeRig();
  let targetPins={left:new THREE.Vector3(.26,1.72,.24),right:new THREE.Vector3(-.28,1.68,.21)};
  let staleOffsetMs=0,autoPose=true;
  const poseFrame=()=>{
   frameId++;
   if(pose==='pull'){
    activeRig.restore();
    activeRig.grip(targetPins,1/60,1);
    const c=activeRig.contacts();
    contact={sceneToken,frameId,atMs:performance.now()-staleOffsetMs,left:c.left,right:c.right};
   }else{contact=null;}
  };
  let timer=null;
  const startPoseLoop=()=>{clearInterval(timer);timer=setInterval(()=>{if(autoPose&&pose==='pull')poseFrame();},10);};
  const menu=[{id:'layout-confirm-1',label:'Center active window…',enabled:true}];
  const presentation={getSnapshot:()=>({contractVersion:1,activity:{phase:'idle',conversationId:'c',runId:null},capabilities:{cancelRun:false},workspace:{activeConversationId:'c'}}),subscribe:()=>()=>{},async dispatch(){throw new Error('Unexpected dispatch');}};
  const overlay={async acquire(){return{supported:true,async resize(){},nonactivating:true,async setRegions(){},async placement(){return 0;},async settingsMenu(){return menu;},async settingsAction(id){actions.push(id);if(id.startsWith('finish-layout-')){if(finishResult instanceof Error)throw finishResult;return finishResult;}return 'armed';},async release(){}};}};
  const renderer=node=>{node.innerHTML='<canvas></canvas>';return{
   update(){},wave(){},setQuiet(){},
   sceneAction(action){sceneToken++;contact=null;activeRig.reset();pose=action;return true;},
   sceneActive(){return pose!==null;},
   pullReady(){
    if(pose!=='pull'||!contact||contact.sceneToken!==sceneToken||contact.frameId!==frameId)return false;
    if(performance.now()-contact.atMs>120)return false;
    return Boolean(contact.left?.inContact&&contact.right?.inContact);
   },
   acknowledgeLayout(){acknowledgements++;},
   geometry:()=>({seatX:100,seatY:150,feetY:300,hit:{x:50,y:50,width:150,height:250}}),
   setSeated(){},async loadModel(){return true;},dispose(){clearInterval(timer);},
  };};
  await act(async()=>{root.render(React.createElement(NativeAvatarPresentation,{presentation,overlay,createRenderer:renderer}));});
  const ext=host.querySelector('.avatar-extension');ext.getBoundingClientRect=()=>({left:0,top:0,right:420,bottom:660});
  const canvas=host.querySelector('canvas'),popup=host.querySelector('.avatar-settings');
  const triggerMove=async()=>{
   await act(async()=>canvas.dispatchEvent(new window.MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:100,clientY:100,button:2})));
   await act(async()=>popup.querySelector('[data-settings-id="layout-confirm-1"]').click());
  };
  startPoseLoop();
  // 1. Missing hand -> times out with zero finish calls.
  activeRig=makeRig(['leftHand']);
  await triggerMove();await new Promise(r=>setTimeout(r,1550));
  assert.equal(actions.filter(a=>a.startsWith('finish-layout-')).length,0,'missing hand must never call finish');
  assert.equal(acknowledgements,0);
  // 2. Unreachable pin -> times out with zero finish calls.
  activeRig=makeRig();targetPins={left:new THREE.Vector3(.26,1.72,.24),right:new THREE.Vector3(-2.5,1.68,.21)};
  await triggerMove();await new Promise(r=>setTimeout(r,1550));
  assert.equal(actions.filter(a=>a.startsWith('finish-layout-')).length,0,'unreachable pin must never call finish');
  // 3. Stale frame -> zero finish calls.
  targetPins={left:new THREE.Vector3(.26,1.72,.24),right:new THREE.Vector3(-.28,1.68,.21)};staleOffsetMs=250;
  await triggerMove();await new Promise(r=>setTimeout(r,1550));
  assert.equal(actions.filter(a=>a.startsWith('finish-layout-')).length,0,'stale frame must never call finish');
  staleOffsetMs=0;
  // 4. Escape during reach -> zero finish calls.
  autoPose=false;
  await triggerMove();
  window.dispatchEvent(new window.KeyboardEvent('keydown',{key:'Escape'}));
  await new Promise(r=>setTimeout(r,90));
  assert.equal(actions.filter(a=>a.startsWith('finish-layout-')).length,0,'Escape must cancel before finish');
  autoPose=true;
  // 5. Confirmed reachable pull -> exactly one finish call and one nod.
  await triggerMove();await new Promise(r=>setTimeout(r,450));
  assert.equal(actions.filter(a=>a.startsWith('finish-layout-')).length,1,'confirmed reachable pull executes once');
  assert.equal(acknowledgements,1);
  // 6. Native failure -> no nod and scene cleared.
  finishResult=new Error('Window changed.');
  await triggerMove();await new Promise(r=>setTimeout(r,450));
  assert.equal(acknowledgements,1,'native failure must not nod');
  assert.equal(pose,null,'native failure clears the pull scene');
  finishResult=false;
  await triggerMove();await new Promise(r=>setTimeout(r,450));
  assert.equal(acknowledgements,1,'unverified false result must not nod');
  // 7. Quiet path -> confirmed move runs immediately without pull animation or nod.
  finishResult=true;autoPose=false;
  await act(async()=>canvas.dispatchEvent(new window.MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:100,clientY:100,button:2})));
  await act(async()=>popup.querySelector('[data-settings-id="stage-quiet"]').click());
  const beforeQuiet=actions.filter(a=>a.startsWith('finish-layout-')).length;
  await triggerMove();await new Promise(r=>setTimeout(r,80));
  assert.equal(actions.filter(a=>a.startsWith('finish-layout-')).length,beforeQuiet+1,'quiet path still runs confirmed move without animation');
  assert.equal(pose,null,'quiet path starts no pull animation');
  assert.equal(acknowledgements,1,'quiet path does not nod');
  clearInterval(timer);
  await act(async()=>root.unmount());root=undefined;
 }finally{if(root)await act(async()=>root.unmount());for(const[key,value]of saved){if(value)Object.defineProperty(globalThis,key,value);else delete globalThis[key];}await window.happyDOM.close();}
});
