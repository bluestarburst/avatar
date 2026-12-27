import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {Window} from 'happy-dom';
import {act} from 'react';
import {createServer} from 'vite';
const loader=await createServer({configFile:false,optimizeDeps:{noDiscovery:true},root:new URL('..',import.meta.url).pathname,esbuild:{jsx:'automatic'},server:{middlewareMode:true,hmr:false},appType:'custom'});
let mountAvatarFrontend;
try{({mountAvatarFrontend}=await loader.ssrLoadModule(process.env.AVATAR_FRONTEND_TEST_SOURCE??new URL('../src/avatarFrontend.tsx',import.meta.url).pathname));}finally{await loader.close();}

async function setup(dispatch=async()=>{}){
  const window=new Window(),saved=new Map();
  for(const key of ['window','document','HTMLElement','Element','AbortController','ResizeObserver','MutationObserver','requestAnimationFrame','cancelAnimationFrame','innerWidth','innerHeight','IS_REACT_ACT_ENVIRONMENT']){
    saved.set(key,Object.getOwnPropertyDescriptor(globalThis,key));
    let value=key==='IS_REACT_ACT_ENVIRONMENT'?true:window[key];
    if(['requestAnimationFrame','cancelAnimationFrame'].includes(key))value=value.bind(window);
    Object.defineProperty(globalThis,key,{value,configurable:true,writable:true});
  }
  const host=window.document.createElement('div');host.id='app';window.document.body.append(host);
  const listeners=new Set(),geometryListeners=new Set(),commands=[],phases=[],scales=[],regions=[];const model={hit:{x:50,y:50,width:150,height:250},seatX:100,seatY:150,feetY:300};let releases=0,disposed=0,observerUpdates=0;
  const snapshot={contractVersion:1,workspace:{activeConversationId:'soul',projections:{soul:{messages:[],streaming:[],runs:[],approvals:[]}},outbox:[]},activity:{phase:'idle',conversationId:'soul',runId:null},capabilities:{cancelRun:false}};
  const presentation={getSnapshot:()=>snapshot,subscribe(listener){listeners.add(listener);return()=>listeners.delete(listener);},async dispatch(command){commands.push(command);await dispatch(command);}};
  const otherObserver=()=>observerUpdates++;listeners.add(otherObserver);
  const overlay={async acquire(){return {supported:true,nonactivating:true,async setRegions(value){regions.push(value);},async resize(){},async placement(){return 0;},async settingsMenu(){return[];},async release(){releases++;}};}};
  const createRenderer=node=>{node.innerHTML='<canvas></canvas>';return{observeGeometry(listener){geometryListeners.add(listener);return()=>geometryListeners.delete(listener);},distanceByWheel(delta){scales.push(delta);},update(phase){phases.push(phase);},wave(){},geometry:()=>model,async loadModel(){return true;},dispose(){disposed++;}};};
  let root;await act(async()=>{root=mountAvatarFrontend(host,{presentation,overlay,createRenderer,connected:true});});
  const find=s=>host.querySelector(s);
  find('.assistant-avatar-host').getBoundingClientRect=()=>({x:0,y:0,left:0,top:0,right:420,bottom:660,width:420,height:660});
  const click=async()=>{find('[data-stage]').dispatchEvent(new window.MouseEvent('click',{bubbles:true,clientX:100,clientY:100,detail:1}));await new Promise(resolve=>window.setTimeout(resolve,480));};
  return {window,host,root,find,click,presentation,snapshot,commands,phases,scales,regions,listeners,geometryListeners,model,geometryStep(){for(const listener of geometryListeners)listener();},get releases(){return releases;},get disposed(){return disposed;},get observerUpdates(){return observerUpdates;},notify(){for(const listener of listeners)listener();},async done(){await act(async()=>root.unmount());listeners.delete(otherObserver);for(const [key,descriptor]of saved){if(descriptor)Object.defineProperty(globalThis,key,descriptor);else delete globalThis[key];}await window.happyDOM.close();}};
}

test('independent frontend mounts no chatbot shell and keeps absent approvals hidden and unmount leaves another observer alive',async()=>{
  const f=await setup();try{
    assert.equal(f.window.document.body.dataset.avatarFrontend,'true');
    assert.equal(f.find('.safe-area-shell,[data-assistant-shell-open]'),null);
    assert.equal(f.find('[data-approval-review]')?.hidden,true);assert.equal(f.find('[data-approval-panel]')?.hidden,true);
    assert.equal(f.find('[data-prompt]').dataset.expanded,'false');
    const notice=f.window.document.createElement('aside');notice.dataset.overlayRegion='';f.window.document.body.append(notice);
    const rect={x:210,y:170,width:190,height:240};notice.getBoundingClientRect=()=>rect;notice.getClientRects=()=>[rect];
    await act(async()=>{await new Promise(resolve=>f.window.requestAnimationFrame(()=>f.window.requestAnimationFrame(resolve)));});
    assert.ok(f.regions.some(group=>group.some(region=>region.x===210&&region.y===170&&region.width===190&&region.height===240)),'Sibling setup notices must receive native hit regions');
    assert.equal(f.listeners.size,2);f.snapshot.activity.phase='working';f.notify();assert.equal(f.phases.at(-1),'working');
    await act(async()=>f.root.unmount());assert.equal(f.releases,1);assert.equal(f.disposed,1);assert.equal(f.listeners.size,1);
    const updates=f.observerUpdates;f.notify();assert.equal(f.observerUpdates,updates+1);
    assert.equal(f.window.document.body.dataset.avatarFrontend,undefined);
    f.root.unmount();assert.equal(f.releases,1);
  }finally{await f.done();}
});

test('click input dispatches to supplied stable facade; pending duplicate blocked and late ACK preserves a new draft',async()=>{
  let complete;const pending=new Promise(resolve=>complete=resolve);
  const f=await setup(()=>pending);try{
    await f.click();const input=f.find('#avatar-prompt');input.value='First prompt';
    const submit=()=>f.find('[data-prompt]').dispatchEvent(new f.window.Event('submit',{bubbles:true,cancelable:true}));
    submit();submit();assert.deepEqual(f.commands,[{kind:'submit_prompt',text:'First prompt',conversationId:'soul'}]);
    assert.equal(f.find('[data-send]').disabled,true);
    await f.click();await f.click();assert.equal(f.find('[data-prompt]').dataset.expanded,'true');
    input.value='Next prompt';complete();await new Promise(resolve=>setImmediate(resolve));
    assert.equal(input.value,'Next prompt');assert.equal(f.find('[data-send]').disabled,false);
    assert.equal(f.commands.length,1);
  }finally{await f.done();}
});

test('independent entry imports no baseline bootstrap/host/auth and explicitly clears all page backgrounds',()=>{
  const entry=readFileSync(new URL('../src/avatarFrontend.tsx',import.meta.url),'utf8');
  const imports=entry.split('\n').filter(line=>line.startsWith('import ')).join('\n');
  assert.doesNotMatch(imports,/desktopEntry|DesktopApp|AccountGate|assembly|auth|bootstrap/);
  const css=readFileSync(new URL('../src/avatarFrontend.css',import.meta.url),'utf8');
  assert.match(css,/html:has/);assert.match(css,/background:transparent!important/);assert.match(css,/background-image:none!important/);
});

 test('actual independent frontend reviews a worker permission while the companion stays idle and retains saved choices until applied',async()=>{
  let complete;const delivery=new Promise(resolve=>complete=resolve);const f=await setup(()=>delivery);try{
   const approval={permissionRequestId:'worker-permission',conversationId:'worker',runId:'worker-run',toolCallId:'focus',approvalSubjectDigest:'a'.repeat(64),title:'Computer control',description:'Focus the disposable fixture?',status:'pending',requestedAt:'2026-10-07T00:00:00Z',decidedAt:null,decidedByDeviceId:null,fabricAuditId:null};
   f.snapshot.workspace.projections.worker={messages:[],streaming:[],runs:[{runId:'worker-run',state:'running'}],approvals:[approval]};
   await act(async()=>f.notify());assert.equal(f.find('[data-approval-review]')?.hidden,false);assert.equal(f.snapshot.activity.phase,'idle');
   await act(async()=>f.find('[data-approval-review]').click());assert.equal(f.find('[data-approval-panel]').hidden,false);
   await act(async()=>{f.find('[data-approval-allow]').click();f.find('[data-approval-allow]').click();});
   assert.deepEqual(f.commands,[{kind:'decide_approval',permissionRequestId:'worker-permission',decision:'allow_once'}]);
   assert.equal(f.find('[data-approval-panel]').getAttribute('aria-busy'),'true');
   approval.status='allowed_once';await act(async()=>f.notify());
   await act(async()=>{f.find('[data-approval-dismiss]').click();f.find('[data-approval-review]').click();f.find('[data-approval-deny]').click();});
   assert.equal(f.commands.length,1);assert.equal(f.find('[data-approval-deny]').disabled,true);assert.match(f.find('[data-approval-feedback]').textContent,/Waiting for confirmation/);
   complete();await act(async()=>{await delivery;});assert.equal(f.find('[data-approval-panel]').hidden,false);
   approval.status='applied';await act(async()=>f.notify());assert.equal(f.find('[data-approval-review]').hidden,true);assert.equal(f.find('[data-approval-panel]').hidden,true);
   assert.equal(f.snapshot.workspace.activeConversationId,'soul');assert.equal(f.find('.safe-area-shell,[data-assistant-shell-open]'),null);
  }finally{complete();await f.done();}
 });


test('wheel bursts apply one display update per frame and save UI size after the gesture',async()=>{
 const f=await setup();try{
  const stage=f.find('[data-stage]'),form=f.find('[data-prompt]'),host=f.find('.assistant-avatar-host');
  const wheel=node=>{const event=new f.window.WheelEvent('wheel',{bubbles:true,cancelable:true,deltaY:-1});Object.defineProperty(event,'shiftKey',{value:true});return node.dispatchEvent(event);};
  await f.click();
  form.getClientRects=()=>[form.getBoundingClientRect()];
  const before=host.dataset.uiScale,saved=f.window.localStorage.getItem('assistant.avatar.ui-scale.v1');
  for(let i=0;i<20;i++){wheel(stage);wheel(form);}
  assert.equal(f.scales.length,0,'Wheel events must not synchronously repeat renderer work');
  await act(async()=>{await new Promise(resolve=>f.window.requestAnimationFrame(()=>f.window.requestAnimationFrame(resolve)));});
  assert.deepEqual(f.scales,[-20]);assert.equal(host.dataset.uiScale,before,'Committed line widths stay fixed during the gesture');assert.ok(Number(form.style.scale)>1,'The visible UI still scales immediately');
  assert.equal(f.window.localStorage.getItem('assistant.avatar.ui-scale.v1'),saved,'Storage stays off the wheel hot path');
  await act(async()=>{await new Promise(resolve=>f.window.setTimeout(resolve,210));});
  assert.notEqual(host.dataset.uiScale,before);assert.equal(form.style.scale,'');
  assert.equal(f.window.localStorage.getItem('assistant.avatar.ui-scale.v1'),host.dataset.uiScale);
 }finally{await f.done();}
});


test('native frame events reach UI before the slower placement poll',async()=>{
 const f=await setup();try{
  const host=f.find('.assistant-avatar-host');
  f.window.document.dispatchEvent(new f.window.CustomEvent('avatar-native-scene',{detail:{revision:1,panelPosition:{x:-460,y:180,dragging:true},visibleViewport:{x:460,y:80,width:820,height:580}}}));
  assert.equal(host.dataset.nativePanelX,'-460');assert.equal(host.dataset.nativeDragging,'true');
  const form=f.find('[data-prompt]');await f.click();
  assert.equal(host.dataset.nativePanelY,'180');
  f.window.document.dispatchEvent(new f.window.CustomEvent('avatar-native-scene',{detail:{revision:0,panelPosition:{x:0,y:0,dragging:false},visibleViewport:{x:0,y:0,width:420,height:660}}}));
  assert.equal(host.dataset.nativePanelX,'-460','Older geometry cannot undo the current drag');
 }finally{await f.done();}
});


test('input and transcript follow a changing pose head immediately and remain settled during idle head motion',async()=>{
 const f=await setup();try{
  // This DOM geometry check does not emulate Web Animations.
  f.window.Element.prototype.animate=undefined;
  const owner=f.find('.assistant-avatar-host'),scale=()=>Number(owner.dataset.uiScale);
  f.window.innerWidth=1400;f.window.innerHeight=1000;globalThis.innerWidth=1400;globalThis.innerHeight=1000;owner.getBoundingClientRect=()=>new f.window.DOMRect(0,0,1400,1000);
  const form=f.find('[data-prompt]'),speech=f.find('[data-speech]');
  const offset=(node,key)=>parseFloat(node.style.getPropertyValue('--avatar-ui-offset-'+key))||0;
  form.getBoundingClientRect=()=>{const w=parseFloat(form.style.getPropertyValue('--composer-width'))||396,h=parseFloat(form.style.getPropertyValue('--composer-height'))||56;return new f.window.DOMRect((parseFloat(form.style.getPropertyValue('--composer-x'))-w/2+offset(form,'x'))*scale(),(parseFloat(form.style.getPropertyValue('--composer-y'))+offset(form,'y'))*scale(),w*scale(),h*scale());};
  speech.getBoundingClientRect=()=>new f.window.DOMRect((parseFloat(speech.style.left)+offset(speech,'x'))*scale(),(parseFloat(speech.style.top)+offset(speech,'y'))*scale(),parseFloat(speech.style.width)*scale(),parseFloat(speech.style.height)*scale());
  f.model.head={x:520,y:300,width:80,height:80};f.model.headReady=true;f.model.supportReady=true;f.model.placement=0;
  f.window.document.dispatchEvent(new f.window.CustomEvent('avatar-native-scene',{detail:{revision:1,panelPosition:{x:0,y:0,dragging:false},visibleViewport:{x:0,y:0,width:1400,height:1000}}}));
  f.snapshot.workspace.projections.soul.runs=[{runId:'pose-run',state:'running'}];f.snapshot.workspace.projections.soul.approvals=[{permissionRequestId:'pose-permission',conversationId:'soul',runId:'pose-run',toolCallId:'test',approvalSubjectDigest:'a'.repeat(64),title:'Run command',description:'Disposable UI fixture',status:'pending',requestedAt:'2026-10-13T00:00:00Z',decidedAt:null,decidedByDeviceId:null,fabricAuditId:null}];
  f.snapshot.workspace.projections.soul.messages=[{messageId:'pose',conversationId:'soul',role:'assistant',status:'final',text:'Head-anchored reply'}];await act(async()=>f.notify());f.find('[data-stage]').click();f.geometryStep();
  const before=form.getBoundingClientRect(),messages=speech.getBoundingClientRect(),badge=f.find('[data-approval-review]');const badgeBefore={x:parseFloat(badge.style.left),y:parseFloat(badge.style.top)};
  f.model.head={...f.model.head,x:525,y:305};f.geometryStep();assert.equal(form.getBoundingClientRect().x,before.x);assert.equal(speech.getBoundingClientRect().y,messages.y,'Idle movement must not make chat drift');
  f.model.headReady=false;f.model.placement=3;f.model.head={x:600,y:500,width:80,height:80};f.model.hit={x:100,y:460,width:1000,height:150};f.geometryStep();
  const after=form.getBoundingClientRect(),next=speech.getBoundingClientRect();assert.equal(parseFloat(badge.style.left)-badgeBefore.x,80);assert.equal(parseFloat(badge.style.top)-badgeBefore.y,200);assert.equal(after.x-before.x,80);assert.equal(after.y-before.y,200);assert.equal(next.x-messages.x,80);assert.equal(next.bottom-messages.bottom,200,'The transcript anchor follows the current head during the blend');
  assert.ok(after.top>=580+48||after.right<=600-48||after.left>=680+48||after.bottom<=500-48);
  await act(async()=>f.root.unmount());assert.equal(f.geometryListeners.size,0,'Unmount removes the animation listener');
 }finally{await f.done();}
});
