import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import ts from 'typescript';
import {Window} from 'happy-dom';

// Transpile this view module only for DOM tests; no frontend/native build or launch.
const sourceURL=process.env.AVATAR_CHAT_TEST_SOURCE?pathToFileURL(process.env.AVATAR_CHAT_TEST_SOURCE):new URL('../src/avatarChat.ts',import.meta.url);
const source=readFileSync(sourceURL,'utf8');
const traceEmitted=ts.transpileModule(readFileSync(new URL('./avatarClickTrace.ts',sourceURL),'utf8'),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText;
const traceURL='data:text/javascript;base64,'+Buffer.from(traceEmitted).toString('base64');
const scaleEmitted=ts.transpileModule(readFileSync(new URL('./avatarUiScale.ts',sourceURL),'utf8'),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText;
const scaleURL='data:text/javascript;base64,'+Buffer.from(scaleEmitted.replace("'./chatState.mjs'",JSON.stringify(new URL('./chatState.mjs',sourceURL).href))).toString('base64');
const emitted=ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText.replace("'./avatarUiScale.js'",JSON.stringify(scaleURL)).replace("'./avatarClickTrace.js'",JSON.stringify(traceURL)).replace("'./historyViewportMotion.mjs'",JSON.stringify(new URL('./historyViewportMotion.mjs',sourceURL).href)).replace("'./chatState.mjs'",JSON.stringify(new URL('./chatState.mjs',sourceURL).href)).replace("'./messageHistory.mjs'",JSON.stringify(new URL('./messageHistory.mjs',sourceURL).href));
const {mountAvatarChat,avatarComposerMarkup,avatarSpeech}=await import('data:text/javascript;base64,'+Buffer.from(emitted).toString('base64'));

function setup({fakeTime=false,measuredMessages=false,reducedMotion=false,renderReports}={}){
  const window=new Window(),old=globalThis.AbortController;globalThis.AbortController=window.AbortController;
  // This geometry/expiry fixture has no animation clock; native motion is qualified separately.
  window.Element.prototype.animate=undefined;
  let now=0,timerSerial=0;const timers=new Map();const priorNow=window.performance.now;
  window.matchMedia=()=>({matches:reducedMotion});
  if(fakeTime){window.performance.now=()=>now;window.setTimeout=(fn,delay)=>{const id=++timerSerial;timers.set(id,{fn,at:now+delay});return id;};window.clearTimeout=id=>timers.delete(id);}
  function advance(delta){const end=now+delta;while(true){const next=[...timers.entries()].filter(([,t])=>t.at<=end).sort((a,b)=>a[1].at-b[1].at)[0];if(!next)break;now=next[1].at;timers.delete(next[0]);next[1].fn();}now=end;}
  const root=window.document.createElement('div');root.className='assistant-avatar-host avatar-minimal';
  root.innerHTML='<div data-stage></div>'+avatarComposerMarkup;window.document.body.append(root);
  root.getBoundingClientRect=()=>({x:0,y:0,left:0,top:0,right:420,bottom:660,width:420,height:660});
  const speech=root.querySelector('[data-speech]');let contentHeight=960,visibleHeight=660,scrollTop=0;
  const heights=new Map();
  const messageHeight=node=>heights.get(node.dataset.messageId)??44;
  const intrinsicHeight=()=>measuredMessages?14+[...speech.children].reduce((sum,node)=>sum+messageHeight(node),0)+Math.max(0,speech.children.length-1)*6:contentHeight;
  Object.defineProperties(speech,{
    scrollHeight:{get:()=>speech.hidden?0:intrinsicHeight()},
    clientHeight:{get:()=>speech.hidden?0:Math.min(visibleHeight,parseFloat(speech.style.maxHeight)||visibleHeight,parseFloat(speech.style.height)||Infinity,measuredMessages&&!Number.isFinite(parseFloat(speech.style.height))?intrinsicHeight():Infinity)},
    scrollTop:{get:()=>scrollTop,set:value=>{scrollTop=Math.max(0,Math.min(value,intrinsicHeight()-speech.clientHeight));}},
  });
  const scrollCalls=[];speech.scrollTo=options=>{scrollCalls.push(options);speech.scrollTop=options.top;speech.dispatchEvent(new window.Event('scroll'));};
  const offset=(node,axis)=>parseFloat(node.style.getPropertyValue('--avatar-ui-offset-'+axis))||0;
  speech.getBoundingClientRect=()=>{const left=(parseFloat(speech.style.left)||0)+offset(speech,'x'),top=(parseFloat(speech.style.top)||0)+offset(speech,'y'),width=parseFloat(speech.style.width)||0,height=speech.clientHeight;return{x:left,y:top,left,top,width,height,right:left+width,bottom:top+height};};
  const form=root.querySelector('[data-prompt]');
  form.getBoundingClientRect=()=>{const width=parseFloat(form.style.getPropertyValue('--composer-width'))||0,height=parseFloat(form.style.getPropertyValue('--composer-height'))||56,left=(parseFloat(form.style.getPropertyValue('--composer-x'))||0)-width/2+offset(form,'x'),top=(parseFloat(form.style.getPropertyValue('--composer-y'))||0)+offset(form,'y');return{x:left,y:top,left,top,width,height,right:left+width,bottom:top+height};};
  if(measuredMessages){
    const original=window.HTMLElement.prototype.getBoundingClientRect;
    window.HTMLElement.prototype.getBoundingClientRect=function(){
      if(!this.classList.contains('avatar-message'))return original.call(this);
      const box=speech.getBoundingClientRect(),index=[...speech.children].indexOf(this);
      const offset=[...speech.children].slice(0,index).reduce((sum,node)=>sum+messageHeight(node)+6,6)+Math.max(0,speech.clientHeight-intrinsicHeight());
      const top=box.top+offset-speech.scrollTop,height=messageHeight(this);
      return{x:box.left+8,y:top,left:box.left+8,top,right:box.right-8,bottom:top+height,width:box.width-16,height};
    };
  }
  let serial=0;const frames=new Map();
  window.requestAnimationFrame=callback=>{frames.set(++serial,callback);return serial;};window.cancelAnimationFrame=id=>frames.delete(id);
  let model={hit:{x:50,y:50,width:150,height:250}};
  const chat=mountAvatarChat(root,()=>model,true,renderReports);
  const snapshot={contractVersion:1,activity:{phase:'idle',conversationId:'soul',runId:null},workspace:{activeConversationId:'soul',projections:{soul:{messages:[],streaming:[]},worker:{messages:[],streaming:[]}}}};
  const message=(id,text='Older reply '.repeat(80))=>({messageId:id,conversationId:'soul',role:'assistant',status:'final',text});
  return{window,root,speech,chat,snapshot,message,frames,advance,timers,scrollCalls,
    enter(){speech.dispatchEvent(new window.PointerEvent('pointerenter'));},leave(){speech.dispatchEvent(new window.PointerEvent('pointerleave'));},
    geometry(value){model=value;},
    height(value){contentHeight=value;},messageHeight(id,height){heights.set(id,height);},viewportHeight(value){visibleHeight=value;},
    flush(){const callbacks=[...frames.values()];frames.clear();for(const fn of callbacks)fn(0);},
    motion(delta=240){for(let left=delta;left>0;left-=16){advance(Math.min(left,16));this.flush();}},
    userScroll(value){speech.dispatchEvent(new window.WheelEvent('wheel',{deltaY:value-speech.scrollTop}));speech.scrollTop=value;speech.dispatchEvent(new window.Event('scroll'));},
    get bottom(){return Math.max(0,intrinsicHeight()-speech.clientHeight);},
    async done(){chat.dispose();if(fakeTime)window.performance.now=priorNow;globalThis.AbortController=old;await window.happyDOM.close();},
  };
}

test('Shift drag moves each container independently, follows the avatar, respects safe bounds and preserves reading',async()=>{
  const f=setup({fakeTime:true});try{
    const bounds={x:0,y:32,width:900,height:600},model={hit:{x:240,y:280,width:100,height:300},supportReady:true};
    f.geometry(model);f.chat.viewport(bounds);
    f.snapshot.workspace.projections.soul.messages=Array.from({length:20},(_,i)=>f.message('drag-'+i));f.chat.update(f.snapshot);f.motion();
    const form=f.root.querySelector('[data-prompt]'),stage=f.root.querySelector('[data-stage]');stage.click();f.enter();f.motion();
    f.userScroll(240);const scroll=f.speech.scrollTop;
    const pointer=(node,type,x,y,shift=true)=>{
      const event=new f.window.PointerEvent(type,{bubbles:true,cancelable:true,pointerId:17,button:0,clientX:x,clientY:y});Object.defineProperty(event,'shiftKey',{value:shift});node.dispatchEvent(event);return event;
    };
    const before=form.getBoundingClientRect(),messages=f.speech.getBoundingClientRect();
    pointer(form,'pointerdown',before.x+40,before.y+20,false);pointer(form,'pointermove',before.x+140,before.y+120,false);pointer(form,'pointerup',before.x+140,before.y+120,false);
    assert.equal(form.getBoundingClientRect().x,before.x,'Normal text selection must not move UI');
    pointer(form,'pointerdown',before.x+40,before.y+20);pointer(form,'pointermove',before.x+140,before.y+120);pointer(form,'pointerup',before.x+140,before.y+120);
    assert.equal(form.getBoundingClientRect().x,before.x+100);assert.equal(form.getBoundingClientRect().y,before.y+100);
    assert.equal(f.speech.getBoundingClientRect().x,messages.x);assert.equal(f.speech.getBoundingClientRect().y,messages.y);
    const reader=f.speech.getBoundingClientRect();
    pointer(f.speech,'pointerdown',reader.x+40,reader.y+20);pointer(f.speech,'pointermove',reader.x-40,reader.y+60);pointer(f.speech,'pointerup',reader.x-40,reader.y+60);
    assert.equal(f.speech.getBoundingClientRect().x,reader.x-80);assert.equal(f.speech.getBoundingClientRect().y,reader.y+40);
    assert.equal(f.speech.scrollTop,scroll,'Dragging history must not scroll it');
    assert.equal(form.getBoundingClientRect().x,before.x+100,'Dragging messages must not move the input');
    const prior=form.getBoundingClientRect();
    pointer(form,'pointerdown',prior.x+30,prior.y+20);pointer(form,'pointermove',prior.x+90,prior.y+60);
    form.dispatchEvent(new f.window.KeyboardEvent('keydown',{bubbles:true,cancelable:true,key:'Escape'}));
    assert.equal(form.getBoundingClientRect().x,prior.x);assert.equal(form.getBoundingClientRect().y,prior.y);assert.equal(form.dataset.expanded,'true');
    const saved=JSON.parse(f.window.localStorage.getItem('assistant.avatar.ui-position.v1'));
    assert.equal(saved.composer.x,100);assert.equal(saved.messages.x,-80);
    model.hit={...model.hit,x:model.hit.x+40,y:model.hit.y+20};f.chat.panelPosition({x:40,y:20,dragging:false});f.motion();
    assert.equal(form.getBoundingClientRect().x,prior.x+40,'The saved offset must follow the avatar');
    f.chat.viewport({x:100,y:120,width:420,height:400});f.motion();
    for(const node of [form,f.speech]){const r=node.getBoundingClientRect();assert.ok(r.x>=110&&r.y>=130);assert.ok(r.right<=510&&r.bottom<=510);}
    assert.equal(f.speech.scrollTop,scroll);
  }finally{await f.done();}
});

test('hydration shows only latest; hovering reveals canonical history and newest stays visible',async()=>{
  const f=setup();try{
    f.snapshot.workspace.projections.soul.messages=Array.from({length:40},(_,i)=>f.message('m'+i));
    f.snapshot.workspace.projections.soul.messages.push(f.message('newest','AVATAR_CORE_OK_20261003'));
    f.chat.update(f.snapshot);f.flush();
    assert.deepEqual([...f.speech.children].map(n=>n.dataset.messageId),['newest']);
    assert.equal(f.speech.lastElementChild.textContent,'AVATAR_CORE_OK_20261003');
    assert.equal(f.speech.scrollTop,f.bottom);assert.equal(f.speech.hidden,false);
    assert.ok(parseFloat(f.speech.style.maxHeight)<=440);
    assert.ok(parseFloat(f.speech.style.top)+parseFloat(f.speech.style.maxHeight)<=300);
    f.enter();assert.equal(f.speech.children.length,41);assert.equal(f.speech.scrollTop,f.bottom);
  }finally{await f.done();}
});

test('streaming newest follows growth, preserves manual reading and reuses final bubble',async()=>{
  const f=setup();try{
    const projection=f.snapshot.workspace.projections.soul;
    projection.messages=[f.message('old1'),f.message('old2')];f.chat.update(f.snapshot);
    projection.streaming=[{messageId:'live',conversationId:'soul',text:'New live answer'}];f.height(1020);f.chat.update(f.snapshot);f.flush();
    const node=f.speech.lastElementChild;assert.equal(node.dataset.messageId,'live');assert.equal(f.speech.scrollTop,f.bottom);
    projection.streaming[0].text+=' with additional text';f.height(1080);f.chat.update(f.snapshot);f.flush();
    assert.equal(f.speech.lastElementChild,node);assert.equal(f.speech.scrollTop,f.bottom);
    f.enter();f.userScroll(120);projection.streaming[0].text+=' while reading earlier text';f.height(1140);f.chat.update(f.snapshot);f.chat.cursor({x:230,y:150});f.flush();
    assert.equal(f.speech.scrollTop,120);assert.equal(f.speech.lastElementChild,node);
    f.userScroll(f.bottom);projection.streaming[0].text+=' more';f.height(1200);f.chat.update(f.snapshot);f.flush();assert.equal(f.speech.scrollTop,f.bottom);
    projection.messages.push(f.message('live',projection.streaming[0].text));projection.streaming=[];f.chat.update(f.snapshot);f.flush();
    assert.equal(f.speech.lastElementChild,node);assert.equal(f.speech.querySelectorAll('[data-message-id="live"]').length,1);
  }finally{await f.done();}
});

test('composer close/reopen and clipped viewport preserve latest position without changing draft',async()=>{
  const f=setup();try{
    f.snapshot.workspace.projections.soul.messages=[f.message('old'),f.message('latest','A new reply')];f.chat.update(f.snapshot);
    const draft='Unsent draft\nwith another paragraph';
    f.root.querySelector('#avatar-prompt').value=draft;
    assert.equal(f.root.querySelector('#avatar-prompt').value,draft,'paragraph breaks survive editing');
    f.chat.avatarClicks(0,0,0);f.chat.avatarClicks(1,0,1);f.viewportHeight(160);f.chat.viewport({x:40,y:100,width:300,height:180});f.flush();
    assert.equal(f.speech.scrollTop,f.bottom);assert.ok(parseFloat(f.speech.style.top)+parseFloat(f.speech.style.maxHeight)<=660);
    f.chat.avatarClicks(2,0,2);f.chat.avatarClicks(3,0,3);f.flush();
    assert.equal(f.root.querySelector('[data-prompt]').dataset.expanded,'true');assert.equal(f.root.querySelector('#avatar-prompt').value,draft);assert.equal(f.speech.scrollTop,f.bottom);
    f.enter();f.userScroll(90);f.chat.avatarClicks(4,0,4);f.chat.avatarClicks(5,0,5);f.flush();assert.equal(f.speech.scrollTop,90);
  }finally{await f.done();}
});

test('worker history/selection notifications do not replace canonical persona speech or scroll reading',async()=>{
  const f=setup();try{
    f.snapshot.workspace.projections.soul.messages=[f.message('soul-old'),f.message('soul-new','Canonical persona reply')];f.chat.update(f.snapshot);f.enter();f.userScroll(100);
    const newest=f.speech.lastElementChild;
    // The owner-provided facade stays pinned to soul while main selects a worker.
    f.snapshot.workspace.projections.worker.messages=Array.from({length:100},(_,i)=>f.message('worker'+i,'Worker private output'));
    f.chat.update(f.snapshot);f.flush();
    assert.equal(f.speech.lastElementChild,newest);assert.equal(f.speech.scrollTop,100);
    assert.deepEqual(avatarSpeech(f.snapshot).map(m=>m.id),['soul-old','soul-new']);assert.doesNotMatch(f.speech.textContent,/Worker private/);
    f.chat.dispose();assert.equal(f.frames.size,0);
  }finally{await f.done();}
});

test('user/assistant roles are canonical, escaped, inversely styled; system/foreign worker messages excluded',async()=>{
  const f=setup();try{
    const style=f.window.document.createElement('style');style.textContent=readFileSync(new URL('../src/nativeSurface.css',import.meta.url),'utf8');f.window.document.head.append(style);
    f.snapshot.workspace.projections.soul.messages=[
      {...f.message('system','Hidden system text'),role:'system'},
      {...f.message('foreign','Other worker text'),conversationId:'worker',role:'user'},
      {...f.message('u','<img src=x onerror=alert(1)>'),role:'user'},
      f.message('a','Canonical answer'),
    ];
    f.chat.update(f.snapshot);f.flush();
    f.enter();const bubbles=[...f.speech.children];assert.deepEqual(bubbles.map(n=>n.dataset.role),['user','assistant']);
    assert.deepEqual(bubbles.map(n=>n.getAttribute('aria-label')),['User message','Assistant message']);
    assert.equal(bubbles[0].textContent,'<img src=x onerror=alert(1)>');assert.equal(f.speech.querySelector('img'),null);
    const userStyle=f.window.getComputedStyle(bubbles[0]);assert.ok(['#ffffffd9','rgba(255, 255, 255, 0.851)'].includes(userStyle.backgroundColor));assert.ok(['#000','#000000','rgb(0, 0, 0)'].includes(userStyle.color));
    assert.doesNotMatch(f.speech.textContent,/Hidden system|Other worker/);assert.equal(f.speech.scrollTop,f.bottom);
  }finally{await f.done();}
});

test('user prompt survives streaming/finalization without duplicates or role switches',async()=>{
  const f=setup();try{
    const projection=f.snapshot.workspace.projections.soul;
    projection.messages=[{...f.message('u','User request'),role:'user'}, {...f.message('a','Partial'),status:'streaming'}];
    projection.streaming=[{conversationId:'soul',messageId:'a',text:'Streaming answer'},{conversationId:'worker',messageId:'worker',text:'Other worker stream'},{conversationId:'soul',messageId:'u',text:'Must not change user role'}];
    f.chat.update(f.snapshot);f.enter();f.flush();const user=f.speech.firstElementChild,assistant=f.speech.lastElementChild;
    assert.deepEqual([...f.speech.children].map(n=>[n.dataset.messageId,n.dataset.role,n.textContent]),[['u','user','User request'],['a','assistant','Streaming answer']]);
    projection.messages[1]={...f.message('a','Streaming answer'),status:'final'};f.chat.update(f.snapshot);f.flush();
    assert.equal(f.speech.firstElementChild,user);assert.equal(f.speech.lastElementChild,assistant);assert.equal(f.speech.children.length,2);
    projection.messages.push({...f.message('u2','Follow-up'),role:'user'});f.chat.update(f.snapshot);f.flush();
    assert.deepEqual([...f.speech.children].map(n=>n.dataset.messageId),['u','a','u2']);assert.equal(f.speech.scrollTop,f.bottom);
  }finally{await f.done();}
});

test('no lateral room hides speech instead of covering avatar; widening viewport restores it beside the avatar',async()=>{
  const f=setup();try{
    f.snapshot.workspace.projections.soul.messages=[f.message('latest','Visible beside agent')];
    f.chat.viewport({x:50,y:0,width:150,height:660});f.chat.update(f.snapshot);f.flush();
    assert.equal(f.speech.hidden,true);assert.equal(f.speech.style.width,'0px');assert.equal(f.speech.dataset.above,'false');
    f.chat.viewport({x:0,y:0,width:720,height:660});await new Promise(resolve=>f.window.setTimeout(resolve,260));f.chat.layout();f.flush();
    assert.equal(f.speech.hidden,false);assert.equal(f.speech.style.width,'450px');
    assert.equal(parseFloat(f.speech.style.left)+28-(50+150),10);assert.equal(f.speech.scrollTop,f.bottom);
  }finally{await f.done();}
});

test('display trims edge whitespace, preserves paragraphs and uses smaller tight message styling',async()=>{
  const f=setup();try{
    const style=f.window.document.createElement('style');style.textContent=readFileSync(new URL('../src/nativeSurface.css',import.meta.url),'utf8');f.window.document.head.append(style);
    const original=' \n\nFirst paragraph.\n\nSecond paragraph.\n\n ';
    f.snapshot.workspace.projections.soul.messages=[f.message('a',original)];f.chat.update(f.snapshot);f.flush();
    assert.equal(f.speech.textContent,'First paragraph.\n\nSecond paragraph.');
    assert.equal(f.snapshot.workspace.projections.soul.messages[0].text,original);
    const computed=f.window.getComputedStyle(f.speech.lastElementChild);assert.equal(computed.fontSize,'12px');assert.equal(computed.paddingTop,'8px');assert.equal(computed.paddingLeft,'10px');
  }finally{await f.done();}
});

test('overflow fade/blur applies only to hidden content edges and remains pointer transparent',async()=>{
  const f=setup({measuredMessages:true});try{
    f.messageHeight('long',1200);
    f.snapshot.workspace.projections.soul.messages=[f.message('long'),f.message('a')];f.chat.update(f.snapshot);f.enter();f.flush();
    const overlay=f.root.querySelector('[data-speech-overflow]');
    assert.equal(f.speech.dataset.overflowTop,'true');assert.equal(f.speech.dataset.overflowBottom,'false');assert.equal(overlay.hidden,false);assert.equal(overlay.getAttribute('aria-hidden'),'true');
    // Remaining scroll space can be bottom padding rather than clipped text.
    f.userScroll(f.bottom-4);assert.equal(overlay.dataset.overflowBottom,'false');
    f.userScroll(200);assert.equal(overlay.dataset.overflowTop,'true');assert.equal(overlay.dataset.overflowBottom,'true');
    // An older bubble spanning both edges must still have sharp text in the
    // middle of the viewport. Edge decoration cannot filter the whole bubble.
    assert.ok(['','none'].includes(f.window.getComputedStyle(f.speech.firstElementChild).filter));
    f.userScroll(0);assert.equal(overlay.dataset.overflowTop,'false');assert.equal(overlay.dataset.overflowBottom,'true');
    f.userScroll(2);assert.equal(overlay.dataset.overflowTop,'false');
    f.messageHeight('long',20);f.chat.layout();f.flush();assert.equal(overlay.hidden,true);
    const style=f.window.document.createElement('style');style.textContent=readFileSync(new URL('../src/nativeSurface.css',import.meta.url),'utf8');f.window.document.head.append(style);
    assert.equal(f.window.getComputedStyle(overlay).pointerEvents,'none');
  }finally{await f.done();}
});


test('container hover uses the reduced 495px height while keeping its bottom anchored and clamping short scenes',async()=>{
  const f=setup({fakeTime:true});try{
    f.viewportHeight(1200);f.geometry({hit:{x:50,y:550,width:150,height:600},supportReady:true});
    f.chat.viewport({x:0,y:0,width:720,height:1200});
    f.snapshot.workspace.projections.soul.messages=Array.from({length:12},(_,i)=>f.message('m'+i));f.chat.update(f.snapshot);f.flush();
    const compact=f.speech.getBoundingClientRect();
    assert.equal(compact.height,440);assert.equal(f.speech.children.length,1);assert.equal(f.speech.firstElementChild.dataset.messageId,'m11');
    f.enter();f.motion();const hovered=f.speech.getBoundingClientRect();
    assert.equal(hovered.height,495);assert.equal(hovered.bottom,compact.bottom);
    assert.equal(f.speech.children.length,12);assert.equal(f.speech.scrollTop,f.bottom);
    f.leave();f.motion(600);assert.equal(f.speech.getBoundingClientRect().height,compact.height);assert.equal(f.speech.getBoundingClientRect().bottom,compact.bottom);
    f.enter();f.motion();assert.equal(f.speech.getBoundingClientRect().height,495);
    f.chat.viewport({x:0,y:480,width:720,height:180});f.chat.layout();f.flush();assert.ok(parseFloat(f.speech.style.maxHeight)<=160);assert.ok(parseFloat(f.speech.style.top)+parseFloat(f.speech.style.maxHeight)<=660);
  }finally{await f.done();}
});

test('native lying pose can use the expanded history above its display-bottom contact',async()=>{
  const f=setup({fakeTime:true,measuredMessages:true});try{
    // Lying bounds were y=210..330 in the 660px panel. Its visible area ended
    // at the contact, limiting history to 320px despite a 660px CSS maximum.
    // The taller panel offsets the unchanged stage by 440px, exposing that room.
    f.viewportHeight(1100);f.geometry({hit:{x:50,y:650,width:300,height:120},placement:3,supportReady:true});
    f.chat.viewport({x:0,y:0,width:1000,height:770});
    f.snapshot.workspace.projections.soul.messages=Array.from({length:24},(_,i)=>f.message('lying'+i,'Message '+i));
    f.chat.update(f.snapshot);f.motion();const latest=f.speech.lastElementChild,bottom=latest.getBoundingClientRect().bottom;
    f.enter();f.motion();const box=f.speech.getBoundingClientRect();
    assert.equal(box.height,495);assert.equal(latest.getBoundingClientRect().bottom,bottom);
    assert.ok(box.top>=10);assert.ok(box.bottom<=760);assert.equal(f.speech.scrollTop,f.bottom);
    f.leave();f.motion(600);assert.equal(latest.getBoundingClientRect().bottom,bottom);
  }finally{await f.done();}
});

test('compact speech has a 150px minimum for sitting and lying, including avatar hover, with short-screen clamping',async()=>{
  for(const placement of [1,3]){
    const f=setup({fakeTime:true,measuredMessages:true});try{
      f.viewportHeight(1100);f.geometry({hit:{x:50,y:650,width:300,height:120},placement,supportReady:true});
      f.chat.viewport({x:0,y:0,width:1000,height:770});
      f.snapshot.workspace.projections.soul.messages=[f.message('short','Hello!')];f.chat.update(f.snapshot);f.motion();
      const box=f.speech.getBoundingClientRect();assert.equal(box.height,150);assert.equal(box.bottom,760);
      f.chat.cursor({x:100,y:690});f.motion();assert.equal(f.speech.dataset.history,'false');assert.equal(f.speech.clientHeight,150);
      f.enter();f.motion();assert.equal(f.speech.clientHeight,150);
      f.chat.viewport({x:0,y:720,width:1000,height:50});f.chat.layout();f.motion();
      const clipped=f.speech.getBoundingClientRect();assert.ok(clipped.height<=30);assert.ok(clipped.top>=730);assert.ok(clipped.bottom<=760);
    }finally{await f.done();}
  }
});

test('browser double click toggles hover history without leaving input toggled; replies still appear',async()=>{
  const f=setup({fakeTime:true});try{
    f.snapshot.workspace.projections.soul.messages=[f.message('m')];f.chat.update(f.snapshot);f.advance(30_000);
    const stage=f.root.querySelector('[data-stage]'),form=f.root.querySelector('[data-prompt]');
    stage.dispatchEvent(new f.window.MouseEvent('click',{clientX:100,clientY:100,detail:1}));assert.equal(form.dataset.expanded,'true');
    stage.dispatchEvent(new f.window.MouseEvent('click',{clientX:100,clientY:100,detail:2}));assert.equal(form.dataset.expanded,'false');assert.equal(f.root.dataset.hoverHistory,'false');assert.equal(f.speech.hidden,true);
    f.chat.cursor({x:100,y:100});assert.equal(f.speech.hidden,true);f.speech.dispatchEvent(new f.window.PointerEvent('pointermove'));assert.equal(f.speech.hidden,true);
    f.snapshot.workspace.projections.soul.messages.push(f.message('new','New reply'));f.chat.update(f.snapshot);assert.equal(f.speech.hidden,false);
    stage.dispatchEvent(new f.window.MouseEvent('click',{clientX:100,clientY:100,detail:1}));stage.dispatchEvent(new f.window.MouseEvent('click',{clientX:100,clientY:100,detail:2}));assert.equal(f.root.dataset.hoverHistory,'true');assert.equal(form.dataset.expanded,'false');
  }finally{await f.done();}
});

test('passing under the pointer on her way does not open the chat; pointing at her does',async()=>{
  const f=setup({fakeTime:true});try{
    f.snapshot.workspace.projections.soul.messages=[f.message('m')];f.chat.update(f.snapshot);f.advance(30_000);
    const at={hit:{x:45,y:42,width:260,height:330},placement:0,supportReady:true};
    for(const away of [{passing:true},{through:true}]){f.geometry({...at,...away});f.chat.cursor({x:100,y:100});assert.equal(f.speech.hidden,true);}
    f.geometry(at);f.chat.cursor({x:100,y:100});assert.equal(f.speech.hidden,false);
  }finally{await f.done();}
});

test('native AppKit double-click revisions toggle hover once, including coalesced polling and duplicate samples',async()=>{
  const f=setup({fakeTime:true});try{
    f.snapshot.workspace.projections.soul.messages=[f.message('m')];f.chat.update(f.snapshot);f.advance(30_000);
    const form=f.root.querySelector('[data-prompt]');f.chat.avatarClicks(0,0,0);f.chat.avatarClicks(1,0,0);assert.equal(form.dataset.expanded,'true');
    f.chat.avatarClicks(2,1,0);assert.equal(form.dataset.expanded,'false');assert.equal(f.root.dataset.hoverHistory,'false');assert.equal(f.speech.hidden,true);
    f.chat.avatarClicks(2,1,0);f.chat.cursor({x:100,y:100});assert.equal(f.root.dataset.hoverHistory,'false');assert.equal(f.speech.hidden,true);
    f.chat.avatarClicks(4,2,0);assert.equal(form.dataset.expanded,'false');assert.equal(f.root.dataset.hoverHistory,'true');assert.equal(f.speech.hidden,false);
    // Browser events consumed by native monitor must not toggle again.
    f.root.querySelector('[data-stage]').dispatchEvent(new f.window.MouseEvent('click',{clientX:100,clientY:100,detail:2}));assert.equal(f.root.dataset.hoverHistory,'true');
  }finally{await f.done();}
});

test('both screen edges get the same full bubble width after native movement settles',async()=>{
  const f=setup({fakeTime:true});try{
    f.geometry({hit:{x:500,y:100,width:150,height:250},placement:0,supportReady:true});f.chat.viewport({x:400,y:0,width:940,height:660});f.chat.panelPosition({x:-400,y:0,dragging:false});
    f.snapshot.workspace.projections.soul.messages=[f.message('m')];f.chat.update(f.snapshot);f.flush();assert.equal(f.speech.dataset.side,'right');assert.equal(f.speech.style.width,'450px');
    f.geometry({hit:{x:690,y:100,width:150,height:250},placement:0,supportReady:true});f.chat.panelPosition({x:400,y:0,dragging:true});f.chat.viewport({x:0,y:0,width:940,height:660});f.chat.panelPosition({x:400,y:0,dragging:false});
    f.advance(260);f.chat.layout();f.motion();assert.equal(f.speech.dataset.side,'left');assert.equal(f.speech.style.width,'450px');assert.ok(690-(parseFloat(f.speech.style.left)+450-28)>=10);
    // Observe idle rig movement without also starting the avatar-hover history animation.
    const held=[f.speech.style.left,f.speech.style.top,f.speech.style.width];f.geometry({hit:{x:660,y:108,width:180,height:250},placement:0,supportReady:true});f.chat.cursor({x:900,y:600});f.motion();assert.deepEqual([f.speech.style.left,f.speech.style.top,f.speech.style.width],held);
  }finally{await f.done();}
});


test('browser single feedback opens immediately; double restores prior state and preserves draft',async()=>{
  const f=setup();try{
    const stage=f.root.querySelector('[data-stage]'),form=f.root.querySelector('[data-prompt]'),input=f.root.querySelector('#avatar-prompt');let focusCount=0;input.addEventListener('focus',()=>focusCount++);
    stage.dispatchEvent(new f.window.MouseEvent('click',{clientX:100,clientY:100,detail:1}));assert.equal(form.dataset.expanded,'true');assert.equal(focusCount,1);
    stage.dispatchEvent(new f.window.MouseEvent('click',{clientX:100,clientY:100,detail:2}));assert.equal(form.dataset.expanded,'false');assert.equal(focusCount,1);
    await new Promise(resolve=>f.window.setTimeout(resolve,480));assert.equal(form.dataset.expanded,'false');assert.equal(focusCount,1);
    stage.dispatchEvent(new f.window.KeyboardEvent('keydown',{key:'Enter'}));assert.equal(form.dataset.expanded,'true');input.value='Draft preserved';
    stage.dispatchEvent(new f.window.MouseEvent('click',{clientX:100,clientY:100,detail:1}));stage.dispatchEvent(new f.window.MouseEvent('click',{clientX:100,clientY:100,detail:2}));assert.equal(form.dataset.expanded,'true');assert.equal(input.value,'Draft preserved');
  }finally{await f.done();}
});

test('native single opens immediately, confirmation never retoggles, and slow double restores draft/state',async()=>{
  const f=setup({fakeTime:true});try{
    const form=f.root.querySelector('[data-prompt]'),input=f.root.querySelector('#avatar-prompt');
    input.value='Draft preserved';f.chat.avatarClicks(0,0,0);f.chat.avatarClicks(1,0,0);
    assert.equal(form.dataset.expanded,'true');assert.equal(f.window.document.activeElement,input);
    f.advance(600);f.chat.avatarClicks(2,1,0);assert.equal(form.dataset.expanded,'false');assert.equal(input.value,'Draft preserved');
    f.chat.avatarClicks(3,1,0);assert.equal(form.dataset.expanded,'true');f.chat.avatarClicks(3,1,1);assert.equal(form.dataset.expanded,'true');
    f.chat.avatarClicks(4,1,1);assert.equal(form.dataset.expanded,'false');f.chat.avatarClicks(5,2,1);assert.equal(form.dataset.expanded,'true');assert.equal(input.value,'Draft preserved');
    f.chat.avatarClicks(5,2,1);assert.equal(form.dataset.expanded,'true');f.chat.avatarClicks(6,2,1);assert.equal(form.dataset.expanded,'false');f.chat.avatarClicks(6,2,2);assert.equal(form.dataset.expanded,'false');
  }finally{await f.done();}
});

test('a prior single confirmation coalesced with a new release keeps the new double rollback',async()=>{
  const f=setup({fakeTime:true});try{
    const form=f.root.querySelector('[data-prompt]');
    f.chat.avatarClicks(0,0,0);f.chat.avatarClicks(1,0,0);assert.equal(form.dataset.expanded,'true');
    f.chat.avatarClicks(2,0,1);assert.equal(form.dataset.expanded,'false');
    f.chat.avatarClicks(3,1,1);assert.equal(form.dataset.expanded,'true');assert.equal(f.root.dataset.hoverHistory,'false');
  }finally{await f.done();}
});

test('container hover exposes full history; leaving preserves a reader and only returns when following latest',async()=>{
  const f=setup({fakeTime:true});try{
    const projection=f.snapshot.workspace.projections.soul;
    projection.messages=Array.from({length:30},(_,i)=>f.message('old'+i));f.chat.update(f.snapshot);assert.deepEqual([...f.speech.children].map(n=>n.dataset.messageId),['old29']);
    f.advance(30_000);assert.equal(f.speech.hidden,true);
    projection.messages.push(f.message('new1'));f.chat.update(f.snapshot);assert.equal(f.speech.children.length,1);assert.equal(f.speech.lastElementChild.dataset.messageId,'new1');
    f.advance(10_000);projection.messages.push(f.message('new2'));f.chat.update(f.snapshot);assert.equal(f.speech.children.length,2);
    f.advance(20_000);assert.deepEqual([...f.speech.children].map(n=>n.dataset.messageId),['new2']);
    const blocked=new f.window.WheelEvent('wheel',{cancelable:true,deltaY:-100});f.speech.dispatchEvent(blocked);assert.equal(blocked.defaultPrevented,true);
    f.enter();assert.equal(f.speech.children.length,32);
    const allowed=new f.window.WheelEvent('wheel',{cancelable:true,deltaY:-100});f.speech.dispatchEvent(allowed);assert.equal(allowed.defaultPrevented,false);
    f.userScroll(0);projection.messages.at(-1).text+=' streamed';f.chat.update(f.snapshot);f.chat.layout();assert.equal(f.speech.scrollTop,0);
    f.leave();f.advance(350);assert.equal(f.speech.children.length,32);assert.equal(f.speech.scrollTop,0);
    f.userScroll(f.bottom);f.leave();assert.equal(f.speech.scrollTop,f.bottom);
    f.advance(350);assert.deepEqual([...f.speech.children].map(n=>n.dataset.messageId),['new2']);
    f.enter();f.advance(60_000);assert.equal(f.speech.children.length,32);assert.equal(f.speech.hidden,false);f.leave();f.advance(350);assert.equal(f.speech.hidden,true);
  }finally{await f.done();}
});

test('speech raises its quarter-height anchor by 30% and cannot extend below standing or lying avatar',async()=>{
  const f=setup({fakeTime:true});try{
    f.geometry({hit:{x:50,y:100,width:150,height:400},placement:0,supportReady:true});f.chat.update({...f.snapshot,workspace:{...f.snapshot.workspace,projections:{soul:{messages:[f.message('m')],streaming:[]}}}});f.flush();
    assert.equal(f.speech.style.top,'80px');assert.equal(f.speech.style.maxHeight,'420px');assert.ok(parseFloat(f.speech.style.top)+parseFloat(f.speech.style.maxHeight)<=500);
    f.geometry({hit:{x:50,y:450,width:260,height:120},placement:3,supportReady:true});f.chat.panelPosition({x:0,y:-100,dragging:false});f.advance(260);f.chat.layout();f.flush();
    assert.equal(f.speech.style.top,'420px');assert.equal(f.speech.style.maxHeight,'150px');assert.ok(parseFloat(f.speech.style.top)+parseFloat(f.speech.style.maxHeight)<=570);
    const anchor=[f.speech.style.top,f.speech.style.maxHeight];f.geometry({hit:{x:45,y:442,width:260,height:130},placement:3,supportReady:true});f.chat.cursor({x:100,y:500});assert.deepEqual([f.speech.style.top,f.speech.style.maxHeight],anchor);
  }finally{await f.done();}
});


test('visible composer layers above history and its overflow blur without changing the history anchor',async()=>{
  const f=setup();try{
    // Native cursor coordinates stay relative to the window when its centered
    // avatar host has an offset within the reserved rendering area.
    f.root.getBoundingClientRect=()=>({x:600,y:240,left:600,top:240,right:1020,bottom:900,width:420,height:660});
    f.geometry({hit:{x:700,y:500,width:150,height:400},placement:0,supportReady:true});
    f.chat.viewport({x:0,y:0,width:1400,height:1100});
    const style=f.window.document.createElement('style');style.textContent=readFileSync(new URL('../src/nativeSurface.css',import.meta.url),'utf8');f.window.document.head.append(style);
    f.snapshot.workspace.projections.soul.messages=[f.message('m')];f.chat.update(f.snapshot);f.enter();
    const readingBox=f.speech.getBoundingClientRect();f.chat.cursor({x:readingBox.left+8,y:readingBox.top+8});assert.equal(f.speech.dataset.history,'true');
    const before=[f.speech.style.left,f.speech.style.top,f.speech.style.width],form=f.root.querySelector('[data-prompt]'),overlay=f.root.querySelector('[data-speech-overflow]');
    f.root.querySelector('[data-stage]').dispatchEvent(new f.window.KeyboardEvent('keydown',{key:'Enter'}));
    const z=node=>Number(f.window.getComputedStyle(node).zIndex);
    assert.equal(form.dataset.expanded,'true');assert.ok(z(form)>z(f.speech));assert.ok(z(form)>z(overlay));assert.deepEqual([f.speech.style.left,f.speech.style.top,f.speech.style.width],before);
    assert.equal(f.window.getComputedStyle(overlay).pointerEvents,'none');
    // Native cursor samples respect the topmost input's hit area too.
    form.getBoundingClientRect=()=>f.speech.getBoundingClientRect();
    const box=f.speech.getBoundingClientRect();f.chat.cursor({x:box.left+8,y:box.top+8});assert.equal(f.speech.dataset.history,'false');
  }finally{await f.done();}
});


test('double-click history off preserves automatic fresh messages for 30s and blocks expired history on hover',async()=>{
  const f=setup({fakeTime:true});try{
    const projection=f.snapshot.workspace.projections.soul;projection.messages=Array.from({length:4},(_,i)=>f.message('old'+i));f.chat.update(f.snapshot);f.advance(30_000);
    f.chat.avatarClicks(0,0,0);f.chat.avatarClicks(2,1,0);assert.equal(f.root.dataset.hoverHistory,'false');assert.equal(f.speech.hidden,true);
    projection.messages.push(f.message('fresh'));f.chat.update(f.snapshot);assert.equal(f.speech.hidden,false);assert.deepEqual([...f.speech.children].map(n=>n.dataset.messageId),['fresh']);
    f.enter();assert.equal(f.speech.children.length,1); // fresh message remains readable; old history stays hidden
    f.advance(29_999);assert.equal(f.speech.hidden,false);f.advance(1);assert.equal(f.speech.hidden,true);
    f.chat.cursor({x:100,y:100});f.speech.dispatchEvent(new f.window.PointerEvent('pointerenter'));assert.equal(f.speech.hidden,true);
    f.chat.avatarClicks(4,2,0);assert.equal(f.root.dataset.hoverHistory,'true');assert.equal(f.speech.hidden,false);assert.equal(f.speech.children.length,3);
    f.enter();assert.equal(f.speech.children.length,5);f.advance(60_000);assert.equal(f.speech.hidden,false);
    f.chat.avatarClicks(6,3,0);assert.equal(f.root.dataset.hoverHistory,'false');assert.equal(f.speech.hidden,true);assert.equal(f.root.querySelector('[data-prompt]').dataset.expanded,'false');
  }finally{await f.done();}
});

test('legacy native counters give immediate feedback and restore on double without a timer',async()=>{
  const f=setup({fakeTime:true});try{
    const form=f.root.querySelector('[data-prompt]');f.chat.avatarClicks(0,0);f.chat.avatarClicks(1,0);assert.equal(form.dataset.expanded,'true');
    f.advance(600);f.chat.avatarClicks(2,1);assert.equal(form.dataset.expanded,'false');assert.equal(f.root.dataset.hoverHistory,'false');
    f.chat.avatarClicks(3,1);assert.equal(form.dataset.expanded,'true');
    f.chat.avatarClicks(4,1);assert.equal(form.dataset.expanded,'false');f.chat.avatarClicks(5,2);assert.equal(form.dataset.expanded,'true');
  }finally{await f.done();}
});

test('shared spoken persona view replaces wire text without exposing foreign messages or editing canonical evidence',async()=>{
 const f=setup();try{
  const raw=f.message('a','{"name":"memory","arguments":{}}');f.snapshot.workspace.projections.soul.messages=[raw];
  f.snapshot.spokenMessages=[{id:'a',role:'assistant',text:' I don’t have a clear answer yet. '},{id:'foreign',role:'assistant',text:'Unrelated worker data'}];
  assert.deepEqual(avatarSpeech(f.snapshot),[{id:'a',role:'assistant',text:'I don’t have a clear answer yet.'}]);
  assert.equal(raw.text,'{"name":"memory","arguments":{}}');
  f.snapshot.spokenMessages=[];assert.deepEqual(avatarSpeech(f.snapshot),[]);
 }finally{await f.done();}
});

test('report actions follow canonical receipts alongside the spoken summary and release removed views',async()=>{
 const received=[],released=[];
 const report={assetId:'a'.repeat(64),byteLength:42,title:'findings.md'};
 const f=setup({renderReports:(host,reports)=>{received.push(reports);host.textContent='Open report';return()=>released.push(reports);}});
 try{
  const row={...f.message('a','A generated [link](file:///outside.md).'),parts:[{kind:'text',text:'Summary',resultReports:[report]}]};
  f.snapshot.workspace.projections.soul.messages=[row];
  f.snapshot.spokenMessages=[{id:'a',role:'assistant',text:'The verified findings are ready.'},{id:'foreign',role:'assistant',text:'Private worker output'}];
  f.chat.update(f.snapshot);
  assert.deepEqual(received,[[report]]);assert.match(f.speech.textContent,/verified findings/);
  assert.doesNotMatch(f.speech.textContent,/outside|Private worker/);assert.equal(f.speech.querySelectorAll('[data-report-actions]').length,1);
  f.chat.update(f.snapshot);assert.equal(received.length,1);
  f.snapshot.workspace.projections.soul.messages=[];f.snapshot.spokenMessages=[];f.chat.update(f.snapshot);
  assert.deepEqual(released,[[report]]);
 }finally{await f.done();}
});

test('coordinate-free stage activation opens input after native tracking without changing history preference',async()=>{
  const f=setup({fakeTime:true});try{
    const stage=f.root.querySelector('[data-stage]'),form=f.root.querySelector('[data-prompt]'),input=f.root.querySelector('#avatar-prompt');
    f.chat.avatarClicks(0,0,0);assert.equal(f.root.dataset.nativeAvatarClicks,'true');stage.click();
    assert.equal(form.dataset.expanded,'true');assert.equal(f.window.document.activeElement,input);assert.equal(f.root.dataset.hoverHistory,'true');
    input.value='Preserved draft';stage.click();assert.equal(form.dataset.expanded,'false');assert.equal(input.value,'Preserved draft');
    // Real DOM mouse events remain ignored when native tracking owns the release.
    stage.dispatchEvent(new f.window.MouseEvent('click',{clientX:100,clientY:100,detail:1}));assert.equal(form.dataset.expanded,'false');
    f.chat.avatarClicks(1,0,0);f.chat.avatarClicks(2,1,0);f.advance(1000);assert.equal(form.dataset.expanded,'false');assert.equal(f.root.dataset.hoverHistory,'false');
    // Accessible activation is semantic, even if the platform supplies center coordinates.
    stage.dispatchEvent(new f.window.MouseEvent('click',{clientX:100,clientY:100,detail:0}));assert.equal(form.dataset.expanded,'true');assert.equal(f.root.dataset.hoverHistory,'false');
    stage.dispatchEvent(new f.window.KeyboardEvent('keydown',{key:'Enter'}));assert.equal(form.dataset.expanded,'false');
  }finally{await f.done();}
});

test('keyboard editing survives an away cursor; focus loss and Escape still close the composer',async()=>{
 const f=setup({fakeTime:true});try{
  const stage=f.root.querySelector('[data-stage]'),form=f.root.querySelector('[data-prompt]'),input=f.root.querySelector('#avatar-prompt');
  stage.click();input.value='Unsent keyboard draft';
  assert.equal(f.window.document.activeElement,input);assert.equal(f.window.document.hasFocus(),true);
  f.chat.cursor({x:2000,y:2000});assert.equal(f.window.document.activeElement,input);f.advance(4000);
  assert.equal(form.dataset.expanded,'true');assert.equal(f.window.document.activeElement,input);assert.equal(input.value,'Unsent keyboard draft');
  input.blur();f.chat.cursor({x:2000,y:2000});f.advance(2999);assert.equal(form.dataset.expanded,'true');
  // Refocusing an already armed close must cancel it, even before another cursor sample.
  input.focus();f.advance(1);assert.equal(form.dataset.expanded,'true');
  input.blur();f.chat.cursor({x:2000,y:2000});f.advance(3000);assert.equal(form.dataset.expanded,'false');assert.equal(input.value,'Unsent keyboard draft');
  stage.click();input.dispatchEvent(new f.window.KeyboardEvent('keydown',{key:'Escape',bubbles:true}));assert.equal(form.dataset.expanded,'false');assert.equal(f.window.document.activeElement,stage);
 }finally{await f.done();}
});

test('WK accessible canvas activation toggles composer while pointer clicks remain native-owned',async()=>{
 const f=setup({fakeTime:true});try{
  const stage=f.root.querySelector('[data-stage]'),canvas=f.window.document.createElement('canvas');stage.append(canvas);
  const form=f.root.querySelector('[data-prompt]'),input=f.root.querySelector('#avatar-prompt');f.chat.avatarClicks(0,0,0);
  const click=detail=>canvas.dispatchEvent(new f.window.MouseEvent('click',{bubbles:true,clientX:670,clientY:262,detail}));
  click(0);assert.equal(form.dataset.expanded,'true');assert.equal(f.window.document.activeElement,input);input.value='Keep this draft';
  click(0);assert.equal(form.dataset.expanded,'false');assert.equal(input.value,'Keep this draft');assert.equal(f.root.dataset.hoverHistory,'true');
  click(1);assert.equal(form.dataset.expanded,'false');
  canvas.dispatchEvent(new f.window.PointerEvent('pointerdown',{bubbles:true,button:0,clientX:670,clientY:262}));click(0);assert.equal(form.dataset.expanded,'false');
 }finally{await f.done();}
});


test('hover grows history upward while recent messages keep their screen position through every frame and repeated visits',async()=>{
 const f=setup({fakeTime:true,measuredMessages:true});try{
  f.geometry({hit:{x:50,y:310,width:150,height:300},supportReady:true});
  const p=f.snapshot.workspace.projections.soul;p.messages=Array.from({length:10},(_,i)=>f.message('m'+i,'Message '+i));f.chat.update(f.snapshot);f.motion();
  const latest=f.speech.lastElementChild,position=()=>latest.getBoundingClientRect().bottom;
  const bottom=position(),collapsedTop=f.speech.getBoundingClientRect().top;
  for(let cycle=0;cycle<3;cycle++){
   f.enter();assert.equal(latest.getBoundingClientRect().bottom,bottom);assert.equal(f.speech.children.length,10);
   for(let frame=0;frame<15;frame++){f.advance(16);f.flush();assert.ok(Math.abs(position()-bottom)<.01);assert.ok(f.speech.getBoundingClientRect().top>=10);}
   assert.ok(f.speech.getBoundingClientRect().top<collapsedTop);assert.equal(f.speech.scrollTop,f.bottom);
   f.leave();f.advance(350);assert.equal(f.speech.children.length,1);assert.ok(Math.abs(position()-bottom)<.01);
   for(let frame=0;frame<15;frame++){f.advance(16);f.flush();assert.ok(Math.abs(position()-bottom)<.01);}
  }
 }finally{await f.done();}
});

test('history growth preserves scrolled-up message through incoming text, appends and prepended history',async()=>{
 const f=setup({fakeTime:true,measuredMessages:true});try{
  f.geometry({hit:{x:50,y:350,width:150,height:280},supportReady:true});
  const p=f.snapshot.workspace.projections.soul;p.messages=Array.from({length:18},(_,i)=>f.message('m'+i,'Message '+i));f.chat.update(f.snapshot);f.enter();f.motion();
  f.userScroll(200);const reader=f.speech.querySelector('[data-message-id="m5"]'),y=reader.getBoundingClientRect().top;
  p.messages.push(f.message('new','Incoming'));f.chat.update(f.snapshot);f.motion();assert.equal(reader.getBoundingClientRect().top,y);
  f.messageHeight('new',100);p.messages.at(-1).text+=' streamed';f.chat.update(f.snapshot);f.motion();assert.equal(reader.getBoundingClientRect().top,y);
  p.messages.unshift(f.message('backfill','Older'));f.chat.update(f.snapshot);f.motion();assert.equal(reader.getBoundingClientRect().top,y);assert.equal(f.speech.scrollTop,250);
  f.userScroll(f.bottom);p.messages.push(f.message('new2','Next reply'));f.chat.update(f.snapshot);f.motion();assert.equal(f.speech.scrollTop,f.bottom);
  const wheel=new f.window.WheelEvent('wheel',{cancelable:true,deltaY:-100});f.speech.dispatchEvent(wheel);assert.equal(wheel.defaultPrevented,false);
 }finally{await f.done();}
});

test('rapid hover interruptions continue from the rendered frame; reduced motion and screen edges remain bounded',async()=>{
 const f=setup({fakeTime:true,measuredMessages:true});try{
  f.geometry({hit:{x:280,y:210,width:100,height:300},supportReady:true});f.chat.viewport({x:0,y:100,width:420,height:560});
  f.snapshot.workspace.projections.soul.messages=Array.from({length:9},(_,i)=>f.message('m'+i,'Message'));f.chat.update(f.snapshot);f.enter();f.motion(64);
  const box=f.speech.getBoundingClientRect();f.leave();f.advance(350);f.motion(48);const interrupted=f.speech.getBoundingClientRect();f.enter();
  assert.equal(f.speech.getBoundingClientRect().top,interrupted.top);assert.equal(f.speech.getBoundingClientRect().height,interrupted.height);f.motion();
  assert.ok(f.speech.getBoundingClientRect().top>=110);assert.ok(f.speech.getBoundingClientRect().bottom<=510);assert.ok(f.speech.style.width);assert.equal(f.speech.dataset.side,'left');
  assert.ok(box.top>=110);f.chat.viewport({x:0,y:200,width:420,height:460});assert.ok(f.speech.getBoundingClientRect().top>=210);
 }finally{await f.done();}
 const reduced=setup({fakeTime:true,measuredMessages:true,reducedMotion:true});try{
  reduced.geometry({hit:{x:50,y:310,width:150,height:300},supportReady:true});reduced.snapshot.workspace.projections.soul.messages=Array.from({length:8},(_,i)=>reduced.message('r'+i,'Message'));reduced.chat.update(reduced.snapshot);
  const bottom=reduced.speech.lastElementChild.getBoundingClientRect().bottom;reduced.enter();assert.equal(reduced.speech.lastElementChild.getBoundingClientRect().bottom,bottom);assert.ok(reduced.speech.getBoundingClientRect().top<295);
  const before=reduced.speech.getBoundingClientRect().top;reduced.motion();assert.equal(reduced.speech.getBoundingClientRect().top,before);
 }finally{await reduced.done();}
});

test('soft bubble shadows fit in the scroll viewport padding and keep both role colors',async()=>{
 const f=setup({measuredMessages:true});try{
  const style=f.window.document.createElement('style');style.textContent=readFileSync(new URL('../src/nativeSurface.css',import.meta.url),'utf8');f.window.document.head.append(style);
  f.snapshot.workspace.projections.soul.messages=[{...f.message('user','Hi'),role:'user'},f.message('assistant','Hello')];f.chat.update(f.snapshot);f.enter();
  const user=f.speech.querySelector('[data-role="user"]'),assistant=f.speech.querySelector('[data-role="assistant"]');
  const css=node=>f.window.getComputedStyle(node);assert.equal(css(user).boxShadow,css(assistant).boxShadow);assert.notEqual(css(user).boxShadow,'none');
  assert.match(css(user).color,/^(#000|rgb\(0, 0, 0\))$/);assert.match(css(user).backgroundColor,/^(#ffffffd9|rgba\(255, 255, 255, 0\.851\))$/);assert.ok(parseFloat(css(f.speech).paddingLeft)>=6);assert.ok(parseFloat(css(f.speech).paddingBottom)>=8);
 }finally{await f.done();}
});


test('manual scrolling during expansion freezes the viewport and keeps the visible text stable',async()=>{
 const f=setup({fakeTime:true,measuredMessages:true});try{
  f.geometry({hit:{x:50,y:350,width:150,height:280},supportReady:true});f.snapshot.workspace.projections.soul.messages=Array.from({length:15},(_,i)=>f.message('m'+i,'Message'));f.chat.update(f.snapshot);f.enter();f.motion(64);
  f.userScroll(200);const box=f.speech.getBoundingClientRect(),node=f.speech.querySelector('[data-message-id="m5"]'),top=node.getBoundingClientRect().top;
  f.motion();assert.equal(f.speech.getBoundingClientRect().top,box.top);assert.equal(f.speech.clientHeight,box.height);assert.equal(node.getBoundingClientRect().top,top);
  // Moving the pointer away and back is not permission to jump to the latest
  // reply or discard the reader's viewport.
  f.leave();f.advance(1000);f.chat.cursor(null);f.motion();
  assert.equal(node.getBoundingClientRect().top,top);assert.equal(f.speech.scrollTop,200);
  f.enter();f.motion();assert.equal(node.getBoundingClientRect().top,top);
 }finally{await f.done();}
});


test('latest bubble shadow remains inside padded viewport during upward expansion, collapse and both side alignments',async()=>{
 for(const hit of [{x:50,y:310,width:150,height:300},{x:270,y:310,width:120,height:300}]){
  const f=setup({fakeTime:true,measuredMessages:true});try{
   f.geometry({hit,supportReady:true});f.snapshot.workspace.projections.soul.messages=[{...f.message('user','Hi'),role:'user'},f.message('assistant','Hello')];f.chat.update(f.snapshot);
   const fits=node=>{const box=f.speech.getBoundingClientRect(),r=node.getBoundingClientRect();assert.ok(r.left-4>=box.left);assert.ok(r.right+4<=box.right);assert.ok(r.top-3>=box.top);assert.ok(r.bottom+5<=box.bottom);assert.ok(box.top>=10);assert.ok(box.bottom<=610);};
   fits(f.speech.lastElementChild);f.enter();for(let frame=0;frame<15;frame++){f.advance(16);f.flush();fits(f.speech.lastElementChild);}
   for(const node of f.speech.children)fits(node);f.leave();f.advance(350);for(let frame=0;frame<15;frame++){f.advance(16);f.flush();fits(f.speech.lastElementChild);}
  }finally{await f.done();}
 }
});


test('layout scroll events during hover do not turn latest-following into manual reading',async()=>{
 const f=setup({fakeTime:true,measuredMessages:true});try{
  f.geometry({hit:{x:50,y:310,width:150,height:300},supportReady:true});
  f.snapshot.workspace.projections.soul.messages=Array.from({length:16},(_,i)=>f.message('m'+i,'Message '+i));
  f.chat.update(f.snapshot);f.motion();
  const recentBottom=f.speech.lastElementChild.getBoundingClientRect().bottom;
  f.chat.cursor({x:100,y:400});f.motion();
  assert.equal(f.speech.lastElementChild.getBoundingClientRect().bottom,recentBottom);
  f.enter();f.motion();
  const latest=f.speech.lastElementChild,bottom=latest.getBoundingClientRect().bottom;
  // Browser resize/clamping can emit scroll without wheel, touch, key or scrollbar input.
  f.speech.scrollTop=f.bottom-24;f.speech.dispatchEvent(new f.window.Event('scroll'));
  f.chat.cursor({x:250,y:300});f.motion();
  assert.equal(f.speech.scrollTop,f.bottom);assert.equal(latest.getBoundingClientRect().bottom,bottom);
  f.userScroll(f.bottom-100);const reading=f.speech.scrollTop;
  f.chat.cursor({x:250,y:301});f.motion();assert.equal(f.speech.scrollTop,reading);
 }finally{await f.done();}
});


test('lying-avatar messages keep their position when the composer opens and closes',async()=>{
  const f=setup({fakeTime:true});try{
    f.geometry({hit:{x:30,y:460,width:300,height:80},head:{x:30,y:460,width:50,height:70},placement:3,supportReady:true});
    f.chat.viewport({x:0,y:0,width:900,height:600});
    f.snapshot.workspace.projections.soul.messages=Array.from({length:12},(_,i)=>f.message('stable-'+i));
    f.chat.update(f.snapshot);f.motion();
    const before=f.speech.getBoundingClientRect(),stage=f.root.querySelector('[data-stage]');
    stage.click();f.motion();
    assert.equal(f.root.querySelector('[data-prompt]').dataset.expanded,'true');
    assert.deepEqual(f.speech.getBoundingClientRect(),before,'Opening input must not reposition messages');
    stage.click();f.motion();
    assert.deepEqual(f.speech.getBoundingClientRect(),before,'Closing input must not reposition messages');
  }finally{await f.done();}
});


test('all poses anchor to the head and a dragged input stays outside the head clearance at screen edges',async()=>{
 const f=setup({fakeTime:true});try{
  const bounds={x:0,y:0,width:900,height:700},head={x:390,y:400,width:80,height:80};
  f.geometry({hit:{x:250,y:180,width:480,height:420},head,placement:0,supportReady:true});f.chat.viewport(bounds);
  f.snapshot.workspace.projections.soul.messages=[f.message('head')];f.chat.update(f.snapshot);f.motion();f.root.querySelector('[data-stage]').click();
  const form=f.root.querySelector('[data-prompt]'),before=form.getBoundingClientRect(),messages=f.speech.getBoundingClientRect();
  assert.equal(messages.bottom,head.y+head.height,'Standing messages use the head anchor too');
  const overlaps=r=>r.left<head.x+head.width+48&&r.right>head.x-48&&r.top<head.y+head.height+48&&r.bottom>head.y-48;
  assert.equal(overlaps(before),false);
  f.geometry({hit:{x:20,y:160,width:750,height:460},head,placement:0,supportReady:true});f.chat.layout();f.motion();
  assert.equal(f.speech.getBoundingClientRect().x,messages.x,'Changing the body hitbox alone cannot move head-anchored messages');
  assert.equal(form.getBoundingClientRect().x,before.x,'Changing the body hitbox alone cannot move the input');
  for(const [x,y] of [[head.x,head.y],[890,690],[0,0]]){
   const r=form.getBoundingClientRect();
   for(const [type,px,py] of [['pointerdown',r.x+20,r.y+20],['pointermove',x,y],['pointerup',x,y]]){
    const event=new f.window.PointerEvent(type,{bubbles:true,cancelable:true,pointerId:19,button:0,clientX:px,clientY:py});Object.defineProperty(event,'shiftKey',{value:true});form.dispatchEvent(event);
   }
   const next=form.getBoundingClientRect();assert.equal(overlaps(next),false);assert.ok(next.left>=10&&next.top>=10&&next.right<=890&&next.bottom<=690);
  }
 }finally{await f.done();}
});


test('side flips preserve a dragged head-to-container gap during native movement',async()=>{
 const f=setup({fakeTime:true});try{
  const bounds={x:0,y:0,width:1400,height:1000};
  let head={x:300,y:650,width:80,height:80};
  const model=()=>({hit:{x:head.x-80,y:head.y-100,width:400,height:300},head,placement:0,supportReady:true});
  f.geometry(model());f.chat.viewport(bounds);f.snapshot.workspace.projections.soul.messages=[f.message('flip')];f.chat.update(f.snapshot);f.motion();
  assert.equal(f.speech.dataset.side,'right');
  const before=f.speech.getBoundingClientRect();
  const pointer=(type,x)=>{const e=new f.window.PointerEvent(type,{bubbles:true,cancelable:true,pointerId:21,button:0,clientX:x,clientY:before.top+20});Object.defineProperty(e,'shiftKey',{value:true});f.speech.dispatchEvent(e);};
  pointer('pointerdown',before.left+40);pointer('pointermove',before.left+100);pointer('pointerup',before.left+100);
  const gap=f.speech.getBoundingClientRect().left-(head.x+head.width);
  assert.equal(gap,42);
  head={...head,x:850};f.geometry(model());f.chat.panelPosition({x:20,y:0,dragging:false});f.motion();
  const left=f.speech.getBoundingClientRect();assert.equal(f.speech.dataset.side,'left');
  assert.equal(head.x-left.right,gap,'The mirrored container edge keeps the same gap');assert.equal(left.width,before.width,'Dragging cannot rewrap the transcript');
  head={...head,x:300};f.geometry(model());f.chat.panelPosition({x:0,y:0,dragging:true});f.motion();
  assert.equal(f.speech.dataset.side,'right');assert.equal(f.speech.getBoundingClientRect().left-(head.x+head.width),gap);
  head={...head,x:1100};f.geometry(model());f.chat.panelPosition({x:20,y:0,dragging:true});f.motion();
  assert.equal(f.speech.dataset.side,'left');assert.equal(head.x-f.speech.getBoundingClientRect().right,gap);assert.equal(f.speech.getBoundingClientRect().width,before.width);
 }finally{await f.done();}
});

test('a head at or above the screen top keeps a readable transcript viewport and newest reply pinned',async()=>{
 const f=setup({fakeTime:true});try{
  const bounds={x:0,y:100,width:1000,height:700};f.chat.viewport(bounds);
  f.snapshot.workspace.projections.soul.messages=Array.from({length:20},(_,i)=>f.message('top-'+i));
  for(const y of [110,20,-150]){
   f.geometry({hit:{x:80,y,width:250,height:620},head:{x:100,y,width:80,height:80},placement:y,supportReady:true});f.chat.update(f.snapshot);f.motion();
   const box=f.speech.getBoundingClientRect();assert.equal(box.height,440,'Free space below the head must remain available');assert.ok(box.top>=110&&box.bottom<=790);assert.equal(f.speech.scrollTop,f.bottom);
   const before={top:box.top,height:box.height};f.enter();f.motion();f.chat.cursor({x:box.left+60,y:box.top+80});f.motion();
   assert.equal(f.speech.getBoundingClientRect().top,before.top);assert.equal(f.speech.getBoundingClientRect().height,before.height);assert.equal(f.speech.scrollTop,f.bottom);
   f.leave();f.motion(600);
  }
 }finally{await f.done();}
});


test('top-edge hover grows from the rendered bottom without shrinking or discarding a dragged vertical offset',async()=>{
 for(const [screenTop,headY,offsetY] of [[100,350,0],[100,160,180],[100,-100,180],[380,400,180]]){
  const f=setup({fakeTime:true,measuredMessages:true});try{
   const bounds={x:0,y:screenTop,width:1000,height:700};f.viewportHeight(1400);f.chat.viewport(bounds);
   f.geometry({hit:{x:80,y:headY,width:300,height:620},head:{x:100,y:headY,width:80,height:80},placement:0,supportReady:true});
   f.snapshot.workspace.projections.soul.messages=Array.from({length:20},(_,i)=>f.message('hover-'+i,'Research reply '+i));f.messageHeight('hover-19',260);f.chat.update(f.snapshot);f.motion();
   const initial=f.speech.getBoundingClientRect();
   if(offsetY){
    // A Shift-drag can begin while the hover expansion is still at its first frame.
    f.enter();
    for(const [type,y] of [['pointerdown',initial.top+20],['pointermove',initial.top+20+offsetY],['pointerup',initial.top+20+offsetY]]){
     const event=new f.window.PointerEvent(type,{bubbles:true,cancelable:true,pointerId:23,button:0,clientX:initial.left+40,clientY:y});Object.defineProperty(event,'shiftKey',{value:true});f.speech.dispatchEvent(event);
    }
   }
   const compact=f.speech.getBoundingClientRect(),latest=f.speech.lastElementChild,latestBottom=latest.getBoundingClientRect().bottom;
   const expectedHeight=Math.min(495,compact.bottom-screenTop-10);
   for(let cycle=0;cycle<3;cycle++){
    f.enter();
    for(let frame=0;frame<16;frame++){
     f.advance(16);f.flush();f.chat.cursor({x:compact.left+60,y:compact.bottom-40});
     const box=f.speech.getBoundingClientRect();assert.ok(Math.abs(box.bottom-compact.bottom)<.01,'Hover must preserve the rendered bottom');assert.ok(box.height>=compact.height,'Hover must never shorten the viewport');assert.ok(box.top>=screenTop+10);assert.ok(Math.abs(latest.getBoundingClientRect().bottom-latestBottom)<.01);assert.equal(f.speech.scrollTop,f.bottom);
    }
    assert.equal(f.speech.getBoundingClientRect().height,expectedHeight,'Use the free space above the dragged container');
    f.leave();f.motion(600);assert.equal(f.speech.getBoundingClientRect().bottom,compact.bottom);assert.equal(f.speech.getBoundingClientRect().height,compact.height);
   }
   f.enter();f.motion();const expanded=f.speech.getBoundingClientRect();
   f.geometry({hit:{x:80,y:screenTop-300,width:300,height:620},head:{x:100,y:screenTop-300,width:80,height:80},placement:3,supportReady:true});f.chat.layout();f.motion();
   const moved=f.speech.getBoundingClientRect();assert.equal(moved.height,expanded.height,'Moving the head above the screen must not shrink open history');assert.ok(moved.top>=screenTop+10&&moved.bottom<=screenTop+690);
  }finally{await f.done();}
 }
});


test('dragging history across the head switches its side immediately and subsequent edge flips follow that side',async()=>{
 const f=setup({fakeTime:true});try{
  let head={x:650,y:650,width:80,height:80};const model=()=>({hit:{x:head.x-60,y:head.y-100,width:300,height:300},head,supportReady:true});
  f.geometry(model());f.chat.viewport({x:0,y:0,width:1400,height:1000});f.snapshot.workspace.projections.soul.messages=[f.message('manual-side')];f.chat.update(f.snapshot);f.motion();
  const drag=(delta,wanted)=>{const r=f.speech.getBoundingClientRect();for(const [type,x] of [['pointerdown',r.left+40],['pointermove',r.left+40+delta],['pointerup',r.left+40+delta]]){const e=new f.window.PointerEvent(type,{bubbles:true,cancelable:true,pointerId:29,button:0,clientX:x,clientY:r.top+20});Object.defineProperty(e,'shiftKey',{value:true});f.speech.dispatchEvent(e);if(type==='pointermove')assert.equal(f.speech.dataset.side,wanted,'Switch while dragging, before pointer release');}f.motion();assert.equal(f.speech.dataset.side,wanted);};
  assert.equal(f.speech.dataset.side,'right');drag(-600,'left');
  const left=f.speech.getBoundingClientRect();const leftGap=head.x-left.right;
  assert.equal(JSON.parse(f.window.localStorage.getItem('assistant.avatar.ui-position.v1')).messages.side,'left');
  head={...head,x:80};f.geometry(model());f.chat.panelPosition({x:0,y:0,dragging:true});f.motion();assert.equal(f.speech.dataset.side,'right');assert.equal(f.speech.getBoundingClientRect().left-head.x-head.width,leftGap);
  head={...head,x:650};f.geometry(model());f.chat.panelPosition({x:0,y:0,dragging:false});f.motion();
  drag(-600,'left');drag(700,'right');const right=f.speech.getBoundingClientRect(),rightGap=right.left-head.x-head.width;
  head={...head,x:1250};f.geometry(model());f.chat.panelPosition({x:0,y:0,dragging:true});f.motion();assert.equal(f.speech.dataset.side,'left');assert.equal(head.x-f.speech.getBoundingClientRect().right,rightGap);
 }finally{await f.done();}
});

test('hidden chat measures actual rows before its first avatar-hover appearance and needs no corrective layout',async()=>{
 const f=setup({fakeTime:true,measuredMessages:true});try{
  const head={x:600,y:160,width:80,height:80};f.geometry({hit:{x:540,y:160,width:300,height:600},head,supportReady:true});f.chat.viewport({x:0,y:100,width:1400,height:900});
  f.snapshot.workspace.projections.soul.messages=Array.from({length:20},(_,i)=>f.message('appear-'+i,'Reply '+i));f.messageHeight('appear-19',260);f.chat.update(f.snapshot);f.motion();
  f.advance(31000);f.flush();assert.equal(f.speech.hidden,true);
  f.chat.cursor({x:620,y:180});const first=f.speech.getBoundingClientRect();assert.equal(f.speech.hidden,false);assert.equal(first.height,374,'Use the three rendered recent rows, not hidden-element fallback dimensions');
  f.chat.layout();f.motion();assert.deepEqual(f.speech.getBoundingClientRect(),first,'A subsequent state update must not correct the first anchor');
  f.enter();f.motion();assert.equal(f.speech.getBoundingClientRect().bottom,first.bottom);assert.equal(f.speech.scrollTop,f.bottom);
 }finally{await f.done();}
});
