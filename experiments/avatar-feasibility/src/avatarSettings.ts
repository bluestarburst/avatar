import { avatarUiScale, unscaleRect } from './avatarUiScale.js';
import type {SettingsMenuItem} from './nativeOverlay.js';
import {headPanelLayout} from './settingsState.mjs';
type Rect={x:number;y:number;width:number;height:number};
/** A scene-local view of the actual tray menu. Owns no settings or host lifecycle. */
export function mountAvatarSettings(root:HTMLElement,options:{
  geometry:()=>{hit:Rect;head?:Rect}|undefined;
  read:()=>Promise<SettingsMenuItem[]>;
  action:(id:string)=>Promise<void>;
  error:(message:string)=>void;
}) {
  const popup=document.createElement('div');popup.className='avatar-settings';popup.hidden=true;
  popup.dataset.overlayRegion='';popup.setAttribute('role','menu');popup.setAttribute('aria-label','Avatar settings');root.append(popup);
  const abort=new AbortController();let disposed=false,generation=0,contextRevision=0,pointerRevision=0;
  // The native overlay reports each click again, up to a poll later. Once the page has handled one, its echo must not reopen or close the menu.
  type Seen={x:number;y:number;at:number};let pressed:Seen|undefined,opened:Seen|undefined;
  const seen=(event:MouseEvent):Seen=>({x:event.clientX,y:event.clientY,at:performance.now()});
  const echoes=(value:{x:number;y:number},prior?:Seen)=>Boolean(prior&&performance.now()-prior.at<1000&&Math.hypot(value.x-prior.x,value.y-prior.y)<=4);
  let viewport:Rect|undefined,point={x:0,y:0};let pages:Array<{label:string;items:SettingsMenuItem[]}>=[];
  let priorFocus:HTMLElement|null=null;
  const buttons=()=>Array.from(popup.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'));
  function close(){const restore=popup.contains(document.activeElement);generation++;popup.hidden=true;pages=[];popup.replaceChildren();if(restore&&priorFocus?.isConnected)priorFocus.focus({preventScroll:true});}
  function scene():Rect {
    const r=root.getBoundingClientRect();
    const left=Math.max(0,r.left,viewport?.x??0),top=Math.max(0,r.top,viewport?.y??0);
    const right=Math.min(innerWidth,r.right,viewport?viewport.x+viewport.width:innerWidth),bottom=Math.min(innerHeight,r.bottom,viewport?viewport.y+viewport.height:innerHeight);
    return {x:left,y:top,width:Math.max(0,right-left),height:Math.max(0,bottom-top)};
  }
  function layout(){
    if(popup.hidden)return;
    // Natural content height is independent of the current scroll viewport.
    const scale=avatarUiScale(root);
    const model=options.geometry(),head=model?.head?unscaleRect(model.head,scale):undefined;
    // A submenu stays by the pointer that opened it. Jumping across the head would leave the pointer far enough away to close it.
    const left=parseFloat(popup.style.left),top=parseFloat(popup.style.top);
    const at=pages.length>1&&Number.isFinite(left)&&Number.isFinite(top)?{x:left,y:top}:head?{x:head.x+head.width+48/scale,y:head.y}:{x:point.x/scale,y:point.y/scale};
    const rect=headPanelLayout(at,unscaleRect(scene(),scale),{width:236,height:popup.scrollHeight},head,48/scale);
    if(!rect){close();return;}
    Object.assign(popup.style,{left:rect.x+'px',top:rect.y+'px',width:rect.width+'px',maxHeight:rect.height+'px'});
  }
  function render(){
    popup.replaceChildren();const page=pages.at(-1);if(!page)return;
    if(pages.length>1){
      const back=document.createElement('button');back.type='button';back.className='settings-back';back.textContent='‹ '+page.label;back.setAttribute('role','menuitem');back.setAttribute('aria-label','Back from '+page.label);
      back.onclick=()=>{pages.pop();render();};popup.append(back);
    }
    for(const item of page.items){
      const button=document.createElement('button');button.type='button';button.setAttribute('role',item.checked===undefined?'menuitem':'menuitemcheckbox');if(item.checked!==undefined)button.setAttribute('aria-checked',String(item.checked));button.disabled=!item.enabled;button.dataset.settingsId=item.id;
      const label=document.createElement('span');label.textContent=(item.checked===true?'✓ ':item.checked===false?'　 ':'')+item.label;button.append(label);
      if(item.items){const arrow=document.createElement('span');arrow.textContent='›';arrow.setAttribute('aria-hidden','true');button.append(arrow);button.setAttribute('aria-haspopup','menu');}
      button.onclick=()=>{
        if(item.items){pages.push({label:item.label,items:item.items});render();}
        else {close();void options.action(item.id).catch(()=>{if(!disposed)options.error('Avatar setting could not be applied.');});}
      };popup.append(button);
    }
    popup.scrollTop=0;layout();buttons()[0]?.focus({preventScroll:true});
  }
  function context(event:MouseEvent){
    if(!(event.target instanceof Element)||!event.target.closest('[data-stage]'))return;
    const hit=options.geometry()?.hit;
    if(!hit||event.clientX<hit.x||event.clientX>hit.x+hit.width||event.clientY<hit.y||event.clientY>hit.y+hit.height)return;
    event.preventDefault();event.stopPropagation();opened=seen(event);openAt({x:event.clientX,y:event.clientY});
  }
  function openAt(value:{x:number;y:number}){
    if(disposed||![value.x,value.y].every(Number.isFinite))return;
    close();point=value;
    priorFocus=document.activeElement instanceof HTMLElement?document.activeElement:null;const ticket=++generation;
    void options.read().then(items=>{
      if(disposed||ticket!==generation)return;pages=[{label:'Avatar settings',items}];popup.hidden=false;render();
    }).catch(()=>{if(!disposed&&ticket===generation)options.error('Avatar settings unavailable. Use the tray menu.');});
  }
  root.addEventListener('contextmenu',context,{signal:abort.signal});
  window.addEventListener('pointerdown',event=>{pressed=seen(event);if(!popup.hidden&&!popup.contains(event.target as Node))close();},{capture:true,signal:abort.signal});
  window.addEventListener('resize',layout,{signal:abort.signal});
  document.addEventListener('avatar-scene-layout',layout,{signal:abort.signal});
  window.addEventListener('pointermove',event=>setCursor({x:event.clientX,y:event.clientY}),{signal:abort.signal});
  popup.addEventListener('contextmenu',event=>event.preventDefault(),{signal:abort.signal});
  popup.addEventListener('keydown',event=>{
    const list=buttons(),index=list.indexOf(document.activeElement as HTMLButtonElement);
    if(event.key==='Escape'){event.preventDefault();close();}
    else if(event.key==='ArrowLeft'&&pages.length>1){event.preventDefault();pages.pop();render();}
    else if(event.key==='ArrowRight'&&(document.activeElement as HTMLElement)?.getAttribute('aria-haspopup')==='menu'){event.preventDefault();(document.activeElement as HTMLButtonElement).click();}
    else if(['ArrowDown','ArrowUp','Home','End'].includes(event.key)){
      event.preventDefault();const next=event.key==='Home'?0:event.key==='End'?list.length-1:(index+(event.key==='ArrowDown'?1:-1)+list.length)%list.length;list[next]?.focus({preventScroll:true});list[next]?.scrollIntoView({block:'nearest'});
    }
  },{signal:abort.signal});
  function contains(rect:Rect,value:{x:number;y:number}){return value.x>=rect.x&&value.x<=rect.x+rect.width&&value.y>=rect.y&&value.y<=rect.y+rect.height;}
  function setCursor(value:{x:number;y:number}|null){
    if(popup.hidden||!value)return;
    const distance=(rect:Rect)=>Math.hypot(Math.max(rect.x-value.x,0,value.x-rect.x-rect.width),Math.max(rect.y-value.y,0,value.y-rect.y-rect.height));
    const r=popup.getBoundingClientRect(),hit=options.geometry()?.hit;
    if(distance({x:r.x,y:r.y,width:r.width,height:r.height})>160&&(!hit||distance(hit)>160))close();
  }
  return {
    setCursor,
    setPointerClick(value:{revision:number;x:number;y:number}){
      if(value.revision===pointerRevision)return;pointerRevision=value.revision;if(echoes(value,pressed))return;
      const r=popup.getBoundingClientRect();if(!popup.hidden&&!contains({x:r.x,y:r.y,width:r.width,height:r.height},value))close();
    },
    setContextClick(value:{revision:number;x:number;y:number}){if(value.revision!==contextRevision){contextRevision=value.revision;if(value.revision>0&&!echoes(value,opened))openAt(value);}},
    setViewport(value:Rect){viewport=value;layout();},
    dispose(){disposed=true;close();abort.abort();popup.remove();},
  };
}
