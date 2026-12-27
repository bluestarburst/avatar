import {unscaleRect} from './avatarUiScale.js';
import {createAvatarUiPositionPreference} from './chatState.mjs';
import {headPanelLayout} from './settingsState.mjs';
type Rect={x:number;y:number;width:number;height:number};
type Scene={viewport?:Rect;hit?:Rect;head?:Rect;scale:number};
/** Sibling setup notices share the native-visible scene and persisted UI offsets. */
export function mountAvatarFloatingPanel(panel:HTMLElement,width=340,kind:'setup'|'call'='setup'){
 const view=panel.ownerDocument.defaultView!,document=panel.ownerDocument;
 const screen=view.screen as Screen&{availLeft?:number;availTop?:number};
 const sx=screen.availLeft??0,sy=screen.availTop??0;
 const x=Math.max(0,sx-view.screenX),y=Math.max(0,sy-view.screenY);
 let scene:Scene={scale:1,viewport:{x,y,width:Math.max(1,Math.min(view.innerWidth,sx+(screen.availWidth||view.innerWidth)-view.screenX)-x),height:Math.max(1,Math.min(view.innerHeight,sy+(screen.availHeight||view.innerHeight)-view.screenY)-y)}},alive=true;
 const positions=createAvatarUiPositionPreference(()=>view.localStorage);
 let applied={x:0,y:0},base={x:0,y:0};
 let drag:{id:number;x:number;y:number;from:{x:number;y:number};prior:{x:number;y:number}}|undefined,suppressClick=false;
 const events=new view.AbortController(),options={signal:events.signal};
 const priorTitle=panel.title;panel.title=`Shift+drag to move ${kind}. Shift+scroll to resize the UI.`;
 panel.hidden=true;
 const valid=(r:Rect|undefined):r is Rect=>Boolean(r&&[r.x,r.y,r.width,r.height].every(Number.isFinite)&&r.width>0&&r.height>0);
 const update=()=>{
  if(!alive||!scene.viewport)return;
  if(!panel.querySelector(kind==='call'?'[aria-label="Voice call"]':'[aria-label="Assistant setup"]')){if(drag)finish(true);panel.hidden=true;return;}
  const scale=scene.scale,bounds=unscaleRect(scene.viewport,scale);
  const anchor=unscaleRect(scene.head??scene.hit??{x:scene.viewport.x+16,y:scene.viewport.y+16,width:0,height:0},scale);
  const gap=48/scale;
  base={x:anchor.x+anchor.width+gap,y:anchor.y};
  const offset=positions.get(kind),wanted={x:base.x+offset.x,y:base.y+offset.y};
  const box=headPanelLayout(wanted,bounds,{width,height:Math.max(1,panel.scrollHeight)},scene.head?anchor:undefined,gap);
  if(!box)return;
  let changed=panel.hidden;panel.hidden=false;
  const set=(name:string,value:string)=>{if(panel.style.getPropertyValue(name)!==value){panel.style.setProperty(name,value);changed=true;}};
  set('--assistant-setup-max-height',`${box.maxHeight}px`);set('max-height',`${box.maxHeight}px`);
  set('max-width',`${box.width}px`);set('width',`${box.width}px`);
  set('left',`${box.x}px`);set('top',`${box.y}px`);set('right','auto');
  applied={x:box.x-base.x,y:box.y-base.y};
  if(changed)panel.dispatchEvent(new view.Event('avatar-ui-layout',{bubbles:true}));
 };
 function finish(cancel=false){
  const prior=drag;if(!prior)return;drag=undefined;delete document.body.dataset.avatarUiDragging;
  positions.set(kind,cancel?prior.prior:applied);if(!cancel)positions.save();
  try{if(panel.hasPointerCapture(prior.id))panel.releasePointerCapture(prior.id);}catch{}
  update();
 }
 const move=(event:PointerEvent)=>{
  if(!drag||event.pointerId!==drag.id)return;
  event.preventDefault();event.stopImmediatePropagation();
  positions.set(kind,{x:drag.from.x+(event.clientX-drag.x)/scene.scale,y:drag.from.y+(event.clientY-drag.y)/scene.scale});update();
 };
 panel.addEventListener('pointerdown',event=>{
  if(!event.shiftKey){suppressClick=false;return;}
  if(event.button!==0||drag||panel.hidden)return;
  event.preventDefault();event.stopImmediatePropagation();suppressClick=true;
  drag={id:event.pointerId,x:event.clientX,y:event.clientY,from:{...applied},prior:positions.get(kind)};
  document.body.dataset.avatarUiDragging=kind;try{panel.setPointerCapture(event.pointerId);}catch{}
 },{...options,capture:true});
 panel.addEventListener('click',event=>{if(suppressClick&&event.detail>0){suppressClick=false;event.preventDefault();event.stopImmediatePropagation();}},{...options,capture:true});
 document.addEventListener('pointermove',move,{...options,capture:true});
 document.addEventListener('pointerup',event=>{if(drag&&event.pointerId===drag.id){move(event);finish();}},{...options,capture:true});
 document.addEventListener('pointercancel',event=>{if(drag&&event.pointerId===drag.id)finish(true);},options);
 panel.addEventListener('lostpointercapture',()=>finish(true),options);
 document.addEventListener('keydown',event=>{if(drag&&event.key==='Escape'){event.preventDefault();event.stopImmediatePropagation();finish(true);}},{...options,capture:true});
 view.addEventListener('blur',()=>finish(true),options);
 const observe=(event:Event)=>{
  const value=(event as CustomEvent<Scene>).detail;
  if(!value||!Number.isFinite(value.scale)||value.scale<=0||!valid(value.viewport))return;
  scene={...value,head:valid(value.head)?value.head:undefined,hit:valid(value.hit)?value.hit:undefined};update();
 };
 document.addEventListener('avatar-scene-layout',observe,options);
 update();
 const resize=new view.ResizeObserver(update);resize.observe(panel);
 const mutations=new view.MutationObserver(update);mutations.observe(panel,{childList:true,subtree:true});
 return()=>{finish(true);alive=false;resize.disconnect();mutations.disconnect();events.abort();panel.title=priorTitle;};
}
