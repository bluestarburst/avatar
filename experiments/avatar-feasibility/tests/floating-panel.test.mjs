import test from 'node:test';
import assert from 'node:assert/strict';
import {Window} from 'happy-dom';
import {createServer} from 'vite';
const loader=await createServer({configFile:false,optimizeDeps:{noDiscovery:true},root:new URL('..',import.meta.url).pathname,server:{middlewareMode:true,hmr:false},appType:'custom'});
let mountAvatarFloatingPanel;
try{({mountAvatarFloatingPanel}=await loader.ssrLoadModule(process.env.AVATAR_FLOATING_TEST_SOURCE??new URL('../src/floatingPanel.ts',import.meta.url).pathname));}finally{await loader.close();}
function fixture(){
 const window=new Window();let height=220,scale=1;
 const make=()=>{
  const panel=window.document.createElement('aside');panel.dataset.overlayRegion='';panel.innerHTML='<article aria-label="Assistant setup"><button>Retry setup</button></article>';window.document.body.append(panel);
  Object.defineProperty(panel,'scrollHeight',{get:()=>Math.min(height,parseFloat(panel.style.maxHeight)||height)});
  panel.getBoundingClientRect=()=>new window.DOMRect((parseFloat(panel.style.left)||0)*scale,(parseFloat(panel.style.top)||0)*scale,(parseFloat(panel.style.width)||0)*scale,Math.min(height,parseFloat(panel.style.maxHeight)||height)*scale);
  return {panel,dispose:mountAvatarFloatingPanel(panel)};
 };
 let mounted=make();
 return {window,get panel(){return mounted.panel;},height(value){height=value;},scene(value){scale=value.scale;window.document.dispatchEvent(new window.CustomEvent('avatar-scene-layout',{detail:value}));},remount(){mounted.dispose();mounted.panel.remove();mounted=make();},async done(){mounted.dispose();await window.happyDOM.close();}};
}
function check(panel,scene){
 const r=panel.getBoundingClientRect(),v=scene.viewport,h=scene.head;
 assert.ok(r.left>=v.x&&r.top>=v.y&&r.right<=v.x+v.width+.01&&r.bottom<=v.y+v.height+.01,'Readiness stays in the native visible viewport');
 assert.ok(r.right<=h.x-48+.01||r.left>=h.x+h.width+48-.01||r.bottom<=h.y-48+.01||r.top>=h.y+h.height+48-.01,'Readiness must leave the face and its 48px clearance unobstructed');
}
test('readiness stays off the face in standing, lying, and scaled edge placements, including expanded details',async()=>{
 const f=fixture();try{
  for(const scene of [
   {viewport:{x:0,y:0,width:900,height:700},head:{x:520,y:110,width:80,height:80},scale:1},
   {viewport:{x:100,y:200,width:900,height:650},head:{x:120,y:720,width:64,height:84},scale:1.6},
   {viewport:{x:420,y:200,width:800,height:500},head:{x:1150,y:260,width:60,height:60},scale:2},
   {viewport:{x:0,y:0,width:640,height:300},head:{x:300,y:110,width:70,height:70},scale:1},
  ])for(const height of [220,2000]){f.height(height);f.scene(scene);check(f.panel,scene);}
 }finally{await f.done();}
});
test('Shift drag moves readiness, saves its position, cancels cleanly, and does not activate setup buttons',async()=>{
 const f=fixture();try{
  const scene={viewport:{x:0,y:0,width:1100,height:850},head:{x:470,y:350,width:70,height:70},scale:1};f.height(190);f.scene(scene);
  let clicks=0;f.panel.querySelector('button').addEventListener('click',()=>clicks++);
  const pointer=(type,x,y,shift=true)=>{const event=new f.window.PointerEvent(type,{bubbles:true,cancelable:true,pointerId:17,button:0,clientX:x,clientY:y});Object.defineProperty(event,'shiftKey',{value:shift});f.panel.querySelector('button').dispatchEvent(event);};
  const initial=f.panel.getBoundingClientRect();
  pointer('pointerdown',initial.x+20,initial.y+20,false);pointer('pointermove',100,670,false);pointer('pointerup',100,670,false);
  assert.equal(f.panel.getBoundingClientRect().x,initial.x,'Normal clicks must not move readiness');
  pointer('pointerdown',initial.x+20,initial.y+20);pointer('pointermove',100,670);pointer('pointerup',100,670);
  f.panel.querySelector('button').dispatchEvent(new f.window.MouseEvent('click',{bubbles:true,cancelable:true,detail:1}));
  assert.equal(clicks,0,'Shift-drag cannot retry setup');
  pointer('pointerdown',100,670,false);pointer('pointerup',100,670,false);f.panel.querySelector('button').dispatchEvent(new f.window.MouseEvent('click',{bubbles:true,cancelable:true,detail:1}));assert.equal(clicks,1,'A subsequent normal click still activates setup');
  const moved=f.panel.getBoundingClientRect();assert.equal(moved.x,80);assert.equal(moved.y,650);check(f.panel,scene);
  assert.equal(f.window.document.body.dataset.avatarUiDragging,undefined);
  f.remount();f.scene(scene);assert.equal(f.panel.getBoundingClientRect().x,moved.x);assert.equal(f.panel.getBoundingClientRect().y,moved.y);
  pointer('pointerdown',moved.x+20,moved.y+20);pointer('pointermove',500,400);check(f.panel,scene);
  f.panel.dispatchEvent(new f.window.KeyboardEvent('keydown',{bubbles:true,cancelable:true,key:'Escape'}));
  assert.equal(f.panel.getBoundingClientRect().x,moved.x);assert.equal(f.panel.getBoundingClientRect().y,moved.y);assert.equal(f.window.document.body.dataset.avatarUiDragging,undefined);
 }finally{await f.done();}
});
