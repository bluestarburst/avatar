import { avatarUiScale, unscaleRect } from './avatarUiScale.js';
import type { AssistantPresentationSnapshot, MarkdownReport } from '@assistant/core/presentation';
import { createAwayClose, createSettledSpeechLayout, createAvatarClickIntent, createAvatarUiPositionPreference, fitAvatarComposer } from './chatState.mjs';
import { createMessageHistory } from './messageHistory.mjs';
import {recordAvatarClickTrace} from './avatarClickTrace.js';
import {createHistoryViewportMotion} from './historyViewportMotion.mjs';

export const avatarComposerMarkup = `<form class="prompt avatar-composer" data-prompt data-expanded="false" data-overlay-region aria-hidden="true">
  <div class="composer-expanded" hidden>
    <label class="sr-only" for="avatar-prompt">Message Assistant</label>
    <textarea id="avatar-prompt" rows="1" wrap="soft" autocomplete="off" maxlength="16000" placeholder="Message Assistant" aria-description="Enter to send. Shift+Enter for a new line." required></textarea>
    <button type="button" data-call hidden aria-label="Start call" title="Start call"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M22 16.9v3a2 2 0 0 1-2.2 2A19.8 19.8 0 0 1 3.1 5.2 2 2 0 0 1 5.1 3h3a2 2 0 0 1 2 1.7c.1 1 .4 1.9.7 2.8a2 2 0 0 1-.5 2.1L9 10.9a16 16 0 0 0 6 6l1.3-1.3a2 2 0 0 1 2.1-.5c.9.3 1.8.6 2.8.7a2 2 0 0 1 1.8 1.1z"/></svg></button>
    <button type="button" data-cancel hidden aria-label="Stop response" title="Stop response"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 7h10v10H7z"/></svg></button>
    <button type="submit" data-send aria-label="Send message" title="Send message"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 11 6-6 6 6M12 5v15"/></svg></button>
  </div>
</form>
<div class="avatar-speech" data-speech data-overlay-region role="log" aria-label="Assistant messages" aria-live="polite" aria-relevant="additions text" hidden></div>
<div class="avatar-speech-overflow" data-speech-overflow aria-hidden="true" hidden></div>`;

type Rect={x:number;y:number;width:number;height:number};
export type RenderAvatarReports = (host:HTMLElement, reports:readonly MarkdownReport[]) => (()=>void);
export type RenderAvatarMarkdown = (host:HTMLElement, committed:(value:string)=>void) => {update(value:string):void;dispose():void};

/** Readable user/assistant text from the owning canonical persona projection only. */
export function avatarSpeech(snapshot:AssistantPresentationSnapshot) {
  const id=snapshot.workspace.activeConversationId??snapshot.activity.conversationId;
  const projection=id?snapshot.workspace.projections?.[id]:undefined;
  if(!projection)return [];
  const reportsFor=(messageId:string)=>projection.messages.find(row=>row.messageId===messageId&&row.role==='assistant')?.parts
    ?.flatMap(part=>part.kind==='text'||part.kind==='tool'&&part.toolStatus==='succeeded'?part.resultReports??[]:[])??[];
  const reportFields=(messageId:string)=>{const reports=reportsFor(messageId);return reports.length?{reports}:{};};
  // Prefer the shared persona's plain-language view; canonical/tool evidence stays intact.
  if(snapshot.spokenMessages!==undefined){
    const owned=new Set([...projection.messages.filter(row=>row.conversationId===id).map(row=>row.messageId),...projection.streaming.filter(row=>row.conversationId===id).map(row=>row.messageId)]);
    return snapshot.spokenMessages.filter(row=>owned.has(row.id)&&row.text.trim()).map(row=>({...row,text:row.text.trim(),...reportFields(row.id)}));
  }
  const messages=new Map<string,{id:string;text:string;role:'user'|'assistant';reports?:MarkdownReport[]}>();
  for(const message of projection.messages){
    if(message.conversationId===id&&(message.role==='assistant'||message.role==='user')&&message.text.trim())messages.set(message.messageId,{id:message.messageId,text:message.text.trim(),role:message.role,...reportFields(message.messageId)});
  }
  // A final message supersedes its stream; don't show it twice or reset the timer on finalization alone.
  for(const stream of projection.streaming){
    if(stream.conversationId!==id)continue;
    const final=projection.messages.find(message=>message.messageId===stream.messageId);
    if(final&&(final.role!=='assistant'||final.status!=='streaming'))continue;
    if(stream.text.trim())messages.set(stream.messageId,{id:stream.messageId,text:stream.text.trim(),role:'assistant'});
  }
  return [...messages.values()];
}

export function mountAvatarChat(root:HTMLElement,geometry:()=>{hit:Rect;head?:Rect;placement?:number;supportReady?:boolean;aloft?:boolean;errand?:boolean;trip?:object;through?:boolean}|undefined,canSend:boolean,renderReports?:RenderAvatarReports,renderMarkdown?:RenderAvatarMarkdown) {
  const reportViews=new Map<string,{fingerprint:string;dispose:()=>void}>();
  const markdownViews=new Map<string,{value:string;rendered?:string;update(value:string):void;dispose():void}>();
  const messageBubbles=new Map<string,HTMLElement>();
  let commitQueued=false;
  function clearMessageViews(){
    for(const report of reportViews.values())report.dispose();reportViews.clear();
    for(const markdown of markdownViews.values())markdown.dispose();markdownViews.clear();
    messageBubbles.clear();speech.replaceChildren();
  }
  const view=root.ownerDocument.defaultView!;
  const trace=(event:string,fields:Record<string,string|number|boolean|null>)=>recordAvatarClickTrace(view,event,{surface:Number(root.dataset.avatarSurfaceSerial??0),...fields});
  const form=root.querySelector<HTMLFormElement>('[data-prompt]')!;
  const expanded=root.querySelector<HTMLElement>('.composer-expanded')!;
  const input=root.querySelector<HTMLTextAreaElement>('#avatar-prompt')!;
  const send=root.querySelector<HTMLButtonElement>('[data-send]')!;
  const speech=root.querySelector<HTMLElement>('[data-speech]')!;
  const overflow=root.querySelector<HTMLElement>('[data-speech-overflow]')!;
  const controller=new AbortController();
  const events={signal:controller.signal};
  let side:'left'|'right'='right',fingerprint='',viewport:Rect|undefined,alive=true,opened=false,hasMessages=false,nativeClicks:number|undefined,nativeDoubleClicks:number|undefined,nativeSingleClicks:number|undefined,hoverHistory=true;
  let uiScale=avatarUiScale(root);
  type UiKind='composer'|'messages';
  const draggableUi:ReadonlyArray<readonly [UiKind,HTMLElement]>=[['composer',form],['messages',speech]];
  const positions=createAvatarUiPositionPreference(()=>view.localStorage);
  side=positions.get('messages').side??'right';
  const applied={composer:{x:0,y:0},messages:{x:0,y:0}};
  let uiDrag:{kind:UiKind;node:HTMLElement;id:number;x:number;y:number;side:'left'|'right';from:{x:number;y:number};prior:{x:number;y:number}}|undefined;
  let suppressUiClick=false,lastBounds:Rect|undefined,rebaseHistoryAnchor=false;
  let followLatest=true,manualScroll=false,scrollFrame=0,settleTimer:number|undefined,lastScrollTarget=-1;
  let historyAnchor:{bottom:number;baseY:number;offsetY:number;height:number}|undefined,readingHeight:number|undefined,baseY=0,viewportKey='',motionCapacity=0;
  let pendingAnchor:{node:HTMLElement;top:number}|undefined;
  let intrinsicHeight:number|undefined,measuredWidth='';
  let draftValue='',draftWidth=-1,draftLimit=-1;
  let composerHead:Rect|undefined;
  function applyPositions(bounds:Rect){
    lastBounds=bounds;
    const pad=Math.min(10,Math.max(0,(Math.min(bounds.width,bounds.height)-1)/2));
    for(const [kind,node] of draggableUi){
      if(kind==='composer'?!opened:speech.hidden)continue;
      const old=applied[kind],saved=positions.get(kind);
      // Store message X as distance away from the head; mirror it on side changes.
      const wanted={x:kind==='messages'&&side==='left'?-saved.x:saved.x,y:saved.y};
      if(kind!=='composer'&&!wanted.x&&!wanted.y&&!old.x&&!old.y)continue;
      const rect=unscaleRect(node.getBoundingClientRect(),uiScale);
      if(!rect.width||!rect.height)continue;
      const base={x:rect.x-old.x,y:rect.y-old.y};
      const automatic=!wanted.x&&!wanted.y;
      let x=automatic?0:Math.max(bounds.x+pad,Math.min(base.x+wanted.x,bounds.x+bounds.width-pad-rect.width))-base.x;
      let y=automatic?0:Math.max(bounds.y+pad,Math.min(base.y+wanted.y,bounds.y+bounds.height-pad-rect.height))-base.y;
      if(kind==='composer'){const fitted=fitAvatarComposer({...rect,x:base.x+x,y:base.y+y},bounds,composerHead,48/uiScale);x=fitted.x-base.x;y=fitted.y-base.y;}
      if(kind==='messages'&&pendingAnchor)pendingAnchor.top+=(y-old.y)*uiScale;
      applied[kind]={x,y};
      for(const target of kind==='messages'?[speech,overflow]:[form]){
        if(x!==old.x)target.style.setProperty('--avatar-ui-offset-x',`${x}px`);
        if(y!==old.y)target.style.setProperty('--avatar-ui-offset-y',`${y}px`);
      }
    }
  }
  const moveUi=(event:PointerEvent)=>{
    if(!uiDrag||event.pointerId!==uiDrag.id)return;
    event.preventDefault();event.stopPropagation();
    const x=uiDrag.from.x+(event.clientX-uiDrag.x)/uiScale;
    positions.set(uiDrag.kind,{x:uiDrag.kind==='messages'&&side==='left'?-x:x,y:uiDrag.from.y+(event.clientY-uiDrag.y)/uiScale});
    if(lastBounds)applyPositions(lastBounds);
    const head=composerHead;
    if(uiDrag.kind==='messages'&&head&&lastBounds){
      const rect=unscaleRect(speech.getBoundingClientRect(),uiScale),centre=rect.x+rect.width/2,headCentre=head.x+head.width/2;
      const next=centre<headCentre-8?'left':centre>headCentre+8?'right':side;
      if(next!==side){
        side=next;speech.dataset.side=side;
        const pad=10,raw=side==='right'?head.x+head.width-18:head.x+18-rect.width;
        const left=Math.max(lastBounds.x+pad,Math.min(raw,lastBounds.x+lastBounds.width-pad-rect.width));
        for(const node of [speech,overflow]){node.style.left=`${left}px`;node.style.setProperty('--avatar-ui-offset-x','0px');}
        applied.messages.x=0;
        positions.set('messages',{x:(rect.x-left)*(side==='left'?-1:1),y:positions.get('messages').y,side});
        applyPositions(lastBounds);
        // Rebase the pointer delta to the new side without moving the container.
        uiDrag.from={...applied.messages};uiDrag.x=event.clientX;uiDrag.y=event.clientY;
      }
    }
    root.dispatchEvent(new view.Event('avatar-ui-layout',{bubbles:true}));
  };
  function finishUiDrag(cancel=false){
    const drag=uiDrag;if(!drag)return;
    uiDrag=undefined;delete root.dataset.uiDragging;
    const offset=applied[drag.kind];
    if(cancel&&drag.kind==='messages')side=drag.side;
    positions.set(drag.kind,cancel?{...drag.prior,...(drag.kind==='messages'?{side:drag.side}:{})}:{x:drag.kind==='messages'&&side==='left'?-offset.x:offset.x,y:offset.y,...(drag.kind==='messages'?{side}:{})});if(!cancel)positions.save();
    if(drag.kind==='messages')rebaseHistoryAnchor=true;
    try{if(drag.node.hasPointerCapture(drag.id))drag.node.releasePointerCapture(drag.id);}catch{}
    layout();root.dispatchEvent(new view.Event('avatar-ui-layout',{bubbles:true}));
  }
  for(const [kind,node] of draggableUi){
    node.title=`Shift+drag to move ${kind==='composer'?'the input':'messages'}. Shift+scroll to resize the UI.`;
    node.addEventListener('pointerdown',event=>{
      if(!event.shiftKey){suppressUiClick=false;return;}
      if(event.button!==0||uiDrag)return;
      event.preventDefault();event.stopImmediatePropagation();suppressUiClick=true;
      uiDrag={kind,node,id:event.pointerId,x:event.clientX,y:event.clientY,side,from:{...applied[kind]},prior:positions.get(kind)};
      root.dataset.uiDragging=kind;awayClose.far(false);
      if(kind==='messages'){
        const r=speech.getBoundingClientRect();historyAnchor={bottom:r.bottom/uiScale,baseY,offsetY:positions.get('messages').y,height:r.height/uiScale};readingHeight=speech.clientHeight;
        motion.set({top:parseFloat(speech.style.top)||0,height:speech.clientHeight},false);
      }
      try{node.setPointerCapture(event.pointerId);}catch{}
    },{...events,capture:true});
    node.addEventListener('click',event=>{if(suppressUiClick&&event.detail>0){suppressUiClick=false;event.preventDefault();event.stopImmediatePropagation();}},{...events,capture:true});
    node.addEventListener('lostpointercapture',()=>finishUiDrag(true),events);
  }
  root.ownerDocument.addEventListener('pointermove',moveUi,{...events,capture:true});
  root.ownerDocument.addEventListener('pointerup',event=>{if(uiDrag&&event.pointerId===uiDrag.id){moveUi(event);finishUiDrag();}},{...events,capture:true});
  root.ownerDocument.addEventListener('pointercancel',event=>{if(uiDrag&&event.pointerId===uiDrag.id)finishUiDrag(true);},events);
  root.ownerDocument.addEventListener('keydown',event=>{if(uiDrag&&event.key==='Escape'){event.preventDefault();event.stopImmediatePropagation();finishUiDrag(true);}},{...events,capture:true});
  view.addEventListener('blur',()=>finishUiDrag(true),events);
  input.addEventListener('input',()=>layout(),events);
  input.addEventListener('keydown',event=>{
    if(event.key==='Enter'&&!event.shiftKey&&!event.isComposing){event.preventDefault();if(!send.disabled)form.requestSubmit();}
  },events);
  const composerResize=new view.ResizeObserver(()=>layout());composerResize.observe(input);
  const reducedMotion=()=>view.matchMedia('(prefers-reduced-motion: reduce)').matches;
  let speechVisible=false,speechAnimation:Animation|undefined;
  function finishSpeechVisibility(animation?:Animation){
    if(!alive||(animation&&animation!==speechAnimation))return;
    speechAnimation?.cancel();speechAnimation=undefined;
    if(!speechVisible){speech.hidden=true;if(!history.messages.length)clearMessageViews();overflow.hidden=true;}
  }
  function setSpeechVisibility(visible:boolean){
    if(visible===speechVisible)return;
    speechVisible=visible;root.dataset.speechVisible=String(visible);
    speech.inert=!visible;speech.setAttribute('aria-hidden',String(!visible));
    if(visible)speech.hidden=false;
    if(reducedMotion()||typeof speech.animate!=='function'){finishSpeechVisibility();return;}
    // One timeline owns both directions: expiry reverses the original entrance,
    // and a new message or hover reverses an unfinished exit without jumping.
    if(speechAnimation){speechAnimation.reverse();return;}
    const animation=speech.animate([
      {opacity:0},
      {opacity:1},
    ],{duration:180,easing:'ease-out',fill:'both'});
    speechAnimation=animation;
    if(!visible){animation.currentTime=180;animation.reverse();}
    animation.onfinish=()=>finishSpeechVisibility(animation);
  }
  function visibleMessage(){
    const box=speech.getBoundingClientRect();
    return Array.from(speech.children).find(node=>{const r=node.getBoundingClientRect();return r.bottom>box.top+1&&r.top<box.bottom-1;}) as HTMLElement|undefined;
  }
  function captureMessage(){const node=visibleMessage();return node?{node,top:node.getBoundingClientRect().top}:undefined;}
  function restoreMessage(anchor:{node:HTMLElement;top:number}|undefined){
    if(!anchor||!speech.contains(anchor.node))return false;
    speech.scrollTop+=(anchor.node.getBoundingClientRect().top-anchor.top)/uiScale;return true;
  }
  const motion=createHistoryViewportMotion({now:()=>view.performance.now(),schedule:fn=>view.requestAnimationFrame(fn),cancel:id=>view.cancelAnimationFrame(id),changed:value=>{
    const anchor=pendingAnchor??(history.reading&&!followLatest?captureMessage():undefined);
    speech.style.maxHeight=`${Math.max(motionCapacity,value.height)}px`;
    speech.style.top=`${value.top}px`;speech.style.height=`${value.height}px`;
    const previousOffset=applied.messages.y;
    if(lastBounds)applyPositions(lastBounds);
    if(anchor&&anchor!==pendingAnchor)anchor.top+=(applied.messages.y-previousOffset)*uiScale;
    overflow.style.top=speech.style.top;
    if(restoreMessage(anchor)){
      if(pendingAnchor){followLatest=speech.scrollHeight-speech.clientHeight-speech.scrollTop<=16;readingHeight=followLatest?undefined:speech.clientHeight;}
      pendingAnchor=undefined;overflowEffects();
    }else scrollLatest(true);
  }});
  const history=createMessageHistory({now:()=>view.performance.now(),schedule:(fn,delay)=>view.setTimeout(fn,delay),cancel:timer=>view.clearTimeout(timer as number),changed:renderMessages});
  let speechLayout=createSettledSpeechLayout(()=>view.performance.now());
  function overflowEffects(){
    // Decorate clipped messages, not padding or rounded scroll dimensions.
    // Bounding rectangles share the same rendered coordinates at every UI scale.
    const box=speech.getBoundingClientRect();
    const first=speech.firstElementChild?.getBoundingClientRect();
    const last=speech.lastElementChild?.getBoundingClientRect();
    const top=!speech.hidden&&!!first&&first.top<box.top-1;
    const bottom=!speech.hidden&&!!last&&last.bottom>box.bottom+1;
    for(const node of [speech,overflow]){node.dataset.overflowTop=String(top);node.dataset.overflowBottom=String(bottom);}
    overflow.hidden=speech.hidden||(!top&&!bottom);overflow.style.height=`${speech.clientHeight}px`;
  }
  function scrollLatest(immediate=false){
    if(!alive)return;
    if(!speech.hidden&&(!history.reading||followLatest)){
      const target=Math.max(0,speech.scrollHeight-speech.clientHeight);
      if(history.reading||immediate)speech.scrollTop=target;
      else if(target!==lastScrollTarget)speech.scrollTo({top:target,behavior:view.matchMedia('(prefers-reduced-motion: reduce)').matches?'auto':'smooth'});
      lastScrollTarget=target;
    }
    overflowEffects();
  }
  function followAfterLayout(){
    scrollLatest();
    if(scrollFrame)return;
    // Repeat after the WebView applies changed bubble width/height or unhides the log.
    scrollFrame=view.requestAnimationFrame(()=>{scrollFrame=0;scrollLatest();});
  }
  speech.addEventListener('scroll',()=>{
    if(history.reading&&manualScroll){
      const wasFollowing=followLatest;followLatest=speech.scrollHeight-speech.clientHeight-speech.scrollTop<=16;readingHeight=followLatest?undefined:speech.clientHeight;
      if(wasFollowing&&!followLatest)motion.set({top:parseFloat(speech.style.top)||0,height:speech.clientHeight},false);
      if(followLatest)manualScroll=false;
    }else if(followLatest)scrollLatest(true);
    overflowEffects();
  },events);
  const stage=root.querySelector<HTMLElement>('[data-stage]')!;
  root.dataset.hoverHistory='true';
  stage.setAttribute('role','button');stage.tabIndex=0;stage.setAttribute('aria-label','Toggle message input');stage.setAttribute('aria-expanded','false');stage.setAttribute('aria-controls','avatar-prompt');
  const awayClose=createAwayClose({schedule:(fn,delay)=>view.setTimeout(fn,delay),cancel:timer=>view.clearTimeout(timer as number),close:()=>setExpanded(false,'away')});
  const editing=()=>view.document.hasFocus()&&form.contains(view.document.activeElement);
  form.addEventListener('focusin',()=>awayClose.far(false),events);
  function setExpanded(value:boolean,reason:string){
    trace('composer.expanded',{before:opened,after:value,reason});
    opened=value;form.dataset.expanded=String(value);form.setAttribute('aria-hidden',String(!value));
    stage.setAttribute('aria-expanded',String(value));expanded.hidden=!value;
    awayClose.opened(value);
    if(value)input.focus({preventScroll:true});else input.blur();
    layout();
  }
  form.addEventListener('keydown',event=>{if(event.key==='Escape'){event.preventDefault();clickIntent.cancel();setExpanded(false,'escape');stage.focus({preventScroll:true});}},events);
  function toggleHoverHistory(){
    trace('history.toggle',{before:hoverHistory,after:!hoverHistory});
    hoverHistory=!hoverHistory;root.dataset.hoverHistory=String(hoverHistory);
    if(!hoverHistory){followLatest=true;lastScrollTarget=-1;}
    history.enabled(hoverHistory);
    if(hoverHistory&&hasMessages)history.avatarHover();
  }
  const clickIntent=createAvatarClickIntent({single:()=>{
    const before=opened;setExpanded(!before,'single-preview');
    return()=>{if(opened===!before)setExpanded(before,'double-restore');};
  },double:toggleHoverHistory});
  let down:{x:number;y:number}|undefined;
  stage.addEventListener('pointerdown',event=>{trace('dom.pointerdown',{button:event.button,x:event.clientX,y:event.clientY});if(event.button===0)down={x:event.clientX,y:event.clientY};},events);
  stage.addEventListener('pointercancel',()=>{trace('dom.pointercancel',{});down=undefined;clickIntent.cancel();},events);
  stage.addEventListener('click',event=>{
    trace('dom.click',{stageTarget:event.target===stage,targetTag:event.target instanceof view.HTMLElement?event.target.tagName:'other',detail:event.detail,x:event.clientX,y:event.clientY,down:Boolean(down),nativeOwned:root.dataset.nativeAvatarClicks==='true',trusted:event.isTrusted});
    // Non-pointer button activation (AXPress/keyboard) has no recorded
    // pointer-down and is independent of native mouse click classification.
    // WK accessibility may activate the button through its renderer canvas.
    const semanticTarget=event.target===stage||(event.target instanceof view.HTMLCanvasElement&&stage.contains(event.target));
    if(semanticTarget&&event.detail===0&&!down){
      clickIntent.cancel();down=undefined;setExpanded(!opened,'semantic-click');return;
    }
    if(root.dataset.nativeAvatarClicks==='true'){down=undefined;return;}
    const hit=geometry()?.hit;
    const x=event.clientX,y=event.clientY;
    const moved=down&&Math.hypot(event.clientX-down.x,event.clientY-down.y)>4;down=undefined;
    if(!moved&&hit&&x>=hit.x&&x<=hit.x+hit.width&&y>=hit.y&&y<=hit.y+hit.height){if(event.detail===2)clickIntent.double();else clickIntent.single();}
  },events);
  stage.addEventListener('keydown',event=>{if(event.key==='Enter'||event.key===' '){event.preventDefault();clickIntent.cancel();trace('dom.key-activate',{space:event.key===' '});setExpanded(!opened,'keyboard');}},events);
  send.disabled=!canSend;
  function layout(){
    if(!alive)return;
    const rect=root.getBoundingClientRect();
    const nextScale=avatarUiScale(root);
    if(nextScale!==uiScale){
      uiScale=nextScale;
      intrinsicHeight=undefined;
      speechLayout=createSettledSpeechLayout(()=>view.performance.now());
      historyAnchor=undefined;readingHeight=undefined;pendingAnchor=undefined;viewportKey='';
      motion.reset();
    }
    const bounds=unscaleRect(viewport??{x:0,y:0,width:rect.width||420,height:rect.height||660},uiScale);
    if(uiDrag&&lastBounds&&JSON.stringify(bounds)===JSON.stringify(lastBounds)){applyPositions(bounds);return;}
    lastBounds=bounds;
    const model=geometry();
    // An empty message box steps aside while the body flies; it keeps focus and returns on the first letter.
    form.dataset.aloft=String(Boolean(model?.aloft)&&!input.value);
    // Earlier messages would cover the control she is working on, unless someone is writing.
    speech.dataset.aloft=String(Boolean(model?.errand)&&form.dataset.expanded!=='true');
    composerHead=model?.head?unscaleRect(model.head,uiScale):undefined;
    const hit=model?unscaleRect(model.hit,uiScale):{x:bounds.width/2-24,y:210,width:48,height:120};
    const head=model?.head?unscaleRect(model.head,uiScale):undefined;
    const context={head,edgeOffset:positions.get('messages').x,moving:root.dataset.nativeDragging==='true'||Boolean(root.closest('[data-dragging="true"]')),key:`${root.dataset.nativePanelX??view.screenX}:${root.dataset.nativePanelY??view.screenY}:${bounds.y}:${bounds.height}:${model?.placement??0}:${stage.getAttribute('data-model-scale')??''}`,ready:hasMessages&&Boolean(model)&&model?.supportReady!==false&&!root.closest('[data-dragging="true"]')&&root.dataset.nativeDragging!=='true'};
    const maxWidth=Math.max(1,Math.min(396,bounds.width-20));
    form.style.setProperty('--composer-width',`${maxWidth}px`);
    const limit=Math.max(40,Math.min(240,bounds.height*.35));
    if(opened&&(input.value!==draftValue||input.clientWidth!==draftWidth||limit!==draftLimit)){
      draftValue=input.value;draftWidth=input.clientWidth;draftLimit=limit;
      // Placeholder wrapping is not a multi-line draft. Keep the empty input
      // at one row even when call/stop controls reduce its available width.
      if(input.value){input.style.height='0px';input.style.height=`${Math.max(40,Math.min(limit,input.scrollHeight))}px`;}
      else input.style.height='40px';
    }
    const composerHeight=Math.max(56,(parseFloat(input.style.height)||40)+14);
    form.style.setProperty('--composer-height',`${composerHeight}px`);
    root.dispatchEvent(new view.CustomEvent('avatar-scene-layout',{bubbles:true,detail:{viewport,hit:model?.hit,head:model?.head,scale:uiScale}}));
    const anchor=head??hit;
    const desiredCentre=anchor.x+anchor.width/2;
    const centre=desiredCentre;
    const desiredY=head?anchor.y+anchor.height+48/uiScale:anchor.y-composerHeight-18;
    const y=desiredY;
    form.style.setProperty('--composer-x',`${centre}px`);form.style.setProperty('--composer-y',`${y}px`);
    if(!history.messages.length){
      // Composer positioning and sizing also work before the first reply.
      setSpeechVisibility(false);motion.reset();pendingAnchor=undefined;applyPositions(bounds);return;
    }
    // Composer visibility and draft height never change the message viewport.
    const speechBounds=bounds;
    let bubble=speechLayout(hit,speechBounds,440,side,context);
    const wasHidden=speech.hidden;
    speech.style.width=`${bubble.width}px`;
    // Unhide within this synchronous layout so display:none never supplies a fallback height.
    // The entrance animation starts only after its final geometry is applied below.
    if(speech.children.length&&bubble.width>0)speech.hidden=false;
    side=bubble.side;speech.dataset.side=side;speech.dataset.above=String(bubble.above);
    speech.style.left=`${bubble.x}px`;speech.style.width=`${bubble.width}px`;
    const pad=Math.min(10,Math.max(0,(Math.min(bounds.width,bounds.height)-1)/2));
    const reading=history.reading||history.returning;
    // Keep the expanded reading height during its return animation so recent
    // messages stay anchored while older rows collapse.
    const heightLimit=reading?495:440;
    const minimumHeight=150;
    // Do not temporarily resize the scrollport on every cursor/native poll:
    // browsers clamp scrollTop during that measurement, moving a reader's text.
    if(intrinsicHeight===undefined||measuredWidth!==speech.style.width){
      // Expanding history already has its full content in the scrollport.
      // Measuring it must not resize that viewport and clamp the reader's offset.
      if(reading||history.hovering)intrinsicHeight=speech.scrollHeight||360;
      else {
        const oldHeight=speech.style.height;speech.style.height='auto';
        intrinsicHeight=speech.scrollHeight||360;speech.style.height=oldHeight;
      }
      measuredWidth=speech.style.width;
    }
    bubble=speechLayout(hit,speechBounds,Math.min(440,intrinsicHeight),side,context);
    baseY=head?head.y+head.height:bubble.y+bubble.maxHeight;
    const offsetY=positions.get('messages').y;
    // Capture the rendered bottom before adding history, not a content-derived
    // top or a position with the user's drag offset removed.
    if(rebaseHistoryAnchor&&historyAnchor){
      const r=speech.getBoundingClientRect();historyAnchor={bottom:r.bottom/uiScale,baseY,offsetY,height:r.height/uiScale};rebaseHistoryAnchor=false;
    }
    if(!reading&&!history.hovering){historyAnchor=undefined;readingHeight=undefined;}
    const safeTop=bounds.y+pad,safeBottom=bounds.y+bounds.height-pad;
    const desiredHeight=Math.min(heightLimit,Math.max(minimumHeight,intrinsicHeight));
    const desiredBottom=historyAnchor?historyAnchor.bottom+baseY-historyAnchor.baseY+offsetY-historyAnchor.offsetY:bubble.y+bubble.maxHeight+offsetY;
    const minimumBottomHeight=historyAnchor?Math.max(historyAnchor.height,reading?speech.clientHeight:0):Math.min(desiredHeight,Math.max(bubble.maxHeight,minimumHeight));
    const bottom=Math.max(safeTop+Math.min(minimumBottomHeight,safeBottom-safeTop),Math.min(desiredBottom,safeBottom));
    const availableHeight=Math.max(0,bottom-safeTop);
    const capacity=historyAnchor?Math.min(heightLimit,availableHeight,followLatest?Infinity:readingHeight??Infinity):Math.min(heightLimit,availableHeight,Math.max(bubble.maxHeight,minimumHeight));
    motionCapacity=capacity;speech.style.maxHeight=`${capacity}px`;
    const height=Math.min(capacity,desiredHeight);
    // The motion and existing drag transform share this same screen-space bottom.
    const top=bottom-height-offsetY;
    setSpeechVisibility(Boolean(speech.children.length&&bubble.width>0&&capacity>0));
    overflow.style.left=speech.style.left;overflow.style.width=speech.style.width;
    const nextViewportKey=`${bounds.x}:${bounds.y}:${bounds.width}:${bounds.height}:${bubble.x}:${baseY}:${bubble.width}`;
    const animate=!wasHidden&&!speech.hidden&&!reducedMotion()&&viewportKey===nextViewportKey;
    viewportKey=nextViewportKey;
    if(speech.hidden){motion.reset();pendingAnchor=undefined;overflowEffects();}
    else motion.set({top,height},animate);
    // A content update can keep the same viewport target. Restore its anchor
    // even when the motion owner correctly skips a redundant geometry write.
    if(pendingAnchor){
      restoreMessage(pendingAnchor);pendingAnchor=undefined;
      followLatest=speech.scrollHeight-speech.clientHeight-speech.scrollTop<=16;
      readingHeight=followLatest?undefined:speech.clientHeight;overflowEffects();
    }
    if(bubble.settling&&hasMessages&&settleTimer===undefined)settleTimer=view.setTimeout(()=>{settleTimer=undefined;layout();},240);
    if(!bubble.settling&&settleTimer!==undefined){view.clearTimeout(settleTimer);settleTimer=undefined;}
    if(!pendingAnchor)followAfterLayout();
    applyPositions(bounds);
  }
  function setHistoryHover(value:boolean){
    if(uiDrag)return;
    if(value===history.reading)return;
    // A reader owns their scroll position. Pointer exit must not animate them
    // back to the newest reply or collapse the history they are inspecting.
    if(!value&&history.reading&&!followLatest)return;
    if(!value){manualScroll=false;followLatest=true;readingHeight=undefined;lastScrollTarget=-1;}
    history.read(value);
  }
  const hover=(point:{x:number;y:number}|null)=>{
    if(uiDrag)return;
    // On a trip through depth she passes the pointer; the pointer did not go to her.
    const at=geometry(),hit=at?.trip||at?.through?undefined:at?.hit;
    const speechRect=speech.getBoundingClientRect(),composerRect=form.getBoundingClientRect();
    const overComposer=opened&&Boolean(point&&point.x>=composerRect.left&&point.x<=composerRect.right&&point.y>=composerRect.top&&point.y<=composerRect.bottom);
    const overSpeech=!speech.hidden&&!overComposer&&Boolean(point&&point.x>=speechRect.left&&point.x<=speechRect.right&&point.y>=speechRect.top&&point.y<=speechRect.bottom);
    setHistoryHover(overSpeech);
    if(!overSpeech&&!overComposer&&hoverHistory&&hasMessages&&point&&hit&&point.x>=hit.x&&point.x<=hit.x+hit.width&&point.y>=hit.y&&point.y<=hit.y+hit.height)history.avatarHover();
    if(point&&hit){
      const dx=Math.max(hit.x-point.x,0,point.x-hit.x-hit.width),dy=Math.max(hit.y-point.y,0,point.y-hit.y-hit.height);
      const formRect=form.getBoundingClientRect();
      const overInput=opened&&point.x>=formRect.left-24&&point.x<=formRect.right+24&&point.y>=formRect.top-24&&point.y<=formRect.bottom+24;
      awayClose.far(Math.hypot(dx,dy)>160&&!overInput&&!editing());
    }
    layout();
  };
  root.addEventListener('pointermove',event=>hover({x:event.clientX,y:event.clientY}),events);
  speech.addEventListener('pointerenter',()=>{if(!speech.hidden)setHistoryHover(true);},events);
  speech.addEventListener('pointermove',()=>{if(!speech.hidden)setHistoryHover(true);},events);
  speech.addEventListener('pointerleave',()=>setHistoryHover(false),events);
  speech.addEventListener('scrollend',()=>{manualScroll=false;if(history.returning)history.finishReturn();},events);
  speech.addEventListener('touchmove',()=>{manualScroll=true;},events);
  speech.addEventListener('keydown',event=>{if(['ArrowUp','ArrowDown','PageUp','PageDown','Home','End',' '].includes(event.key))manualScroll=true;},events);
  speech.addEventListener('pointerdown',event=>{
    const box=speech.getBoundingClientRect();
    // Only the scrollbar gutter grants scrolling; selecting text does not.
    if(event.clientX>=box.right-Math.max(12,speech.offsetWidth-speech.clientWidth)*uiScale)manualScroll=true;
  },events);
  speech.addEventListener('wheel',event=>{if(event.shiftKey)return;if(!history.reading){event.preventDefault();lastScrollTarget=-1;scrollLatest();}else manualScroll=true;},{...events,passive:false});
  function renderMessages(){
    if(!alive)return;
    const messages=history.messages;
    if(!messages.length){if(speech.hidden)clearMessageViews();layout();return;}
    if((history.reading||history.hovering)&&!speech.hidden){
      if(!historyAnchor){const r=speech.getBoundingClientRect();if(r.height>0)historyAnchor={bottom:r.bottom/uiScale,baseY,offsetY:positions.get('messages').y,height:r.height/uiScale};}
      if(!followLatest)pendingAnchor=captureMessage();
    }
    for(const message of messages){
      let bubble=messageBubbles.get(message.id);
      if(!bubble){bubble=root.ownerDocument.createElement('div');bubble.className='avatar-message';bubble.dataset.messageId=message.id;
        messageBubbles.set(message.id,bubble);
        const text=root.ownerDocument.createElement(renderMarkdown?'div':'p');text.dataset.messageText='';bubble.append(text);
        if(renderMarkdown){
          const markdown=renderMarkdown(text,value=>{
            const current=markdownViews.get(message.id);
            if(!alive||!current)return;
            current.rendered=value;
            // Leave React's commit before measuring/reconciling other roots.
            if(commitQueued)return;commitQueued=true;
            view.queueMicrotask(()=>{commitQueued=false;if(alive)renderMessages();});
          });
          const observer=new view.ResizeObserver(()=>{intrinsicHeight=undefined;layout();});observer.observe(text);
          markdownViews.set(message.id,{value:'',update:markdown.update,dispose:()=>{observer.disconnect();markdown.dispose();}});
        }
      }
      bubble.dataset.role=message.role;bubble.setAttribute('aria-label',message.role==='user'?'User message':'Assistant message');
      const text=bubble.querySelector('[data-message-text]')!;
      const markdown=markdownViews.get(message.id);
      if(markdown){if(markdown.value!==message.text){markdown.value=message.text;markdown.update(message.text);}}
      else if(text.textContent!==message.text)text.textContent=message.text;
      const reportFingerprint=JSON.stringify(message.reports??[]);
      if(reportViews.get(message.id)?.fingerprint!==reportFingerprint){
        reportViews.get(message.id)?.dispose();reportViews.delete(message.id);bubble.querySelector('[data-report-actions]')?.remove();
        if(message.reports?.length&&renderReports){const host=root.ownerDocument.createElement('div');host.dataset.reportActions='';bubble.append(host);
          const dispose=renderReports(host,message.reports);
          const observer=new view.ResizeObserver(()=>{intrinsicHeight=undefined;layout();});observer.observe(host);
          reportViews.set(message.id,{fingerprint:reportFingerprint,dispose:()=>{observer.disconnect();dispose();}});}
      }
    }
    // Hover must never insert/measure empty concurrent React roots. Keep the
    // current readable rows until the entire requested set is populated.
    if(messages.some(message=>{const markdown=markdownViews.get(message.id);return markdown&&markdown.rendered!==message.text;}))return;
    speech.dataset.history=String(history.reading);speech.style.overflowY='scroll';
    const retained=new Map(messageBubbles);
    for(const [index,message] of messages.entries()){
      const bubble=messageBubbles.get(message.id)!;
      if(speech.children[index]!==bubble)speech.insertBefore(bubble,speech.children[index]??null);
      retained.delete(message.id);
    }
    for(const [id,node] of retained){if(id){reportViews.get(id)?.dispose();reportViews.delete(id);markdownViews.get(id)?.dispose();markdownViews.delete(id);}node.remove();}
    for(const id of retained.keys())messageBubbles.delete(id);
    intrinsicHeight=undefined;layout();
  }
  const resize=()=>layout();view.addEventListener('resize',resize,events);
  layout();
  return {
    cursor:hover,
    avatarClicks(count:number,doubleClicks?:number,singleClicks?:number){
      trace('native.counters',{count,doubleClicks:doubleClicks??null,singleClicks:singleClicks??null,previousCount:nativeClicks??null,previousDouble:nativeDoubleClicks??null,previousSingle:nativeSingleClicks??null});
      root.dataset.nativeAvatarClicks='true';
      const doubled=doubleClicks!==undefined&&nativeDoubleClicks!==undefined&&((doubleClicks-nativeDoubleClicks)>>>0)%2===1;
      // Raw releases already exclude drags. Show feedback on this poll rather
      // than waiting for AppKit's full double-click interval. A later double
      // restores the pre-click state; the confirmed single never toggles twice.
      if(singleClicks!==undefined){
        // Commit the previous preview before processing any new release in this sample.
        if(nativeSingleClicks!==undefined&&singleClicks!==nativeSingleClicks)clickIntent.cancel();
        nativeSingleClicks=singleClicks;
      }
      if(doubled)clickIntent.double();
      else if(nativeClicks!==undefined&&((count-nativeClicks)>>>0)%2===1)clickIntent.single();
      nativeClicks=count;if(doubleClicks!==undefined)nativeDoubleClicks=doubleClicks;
    },
    scene(value:{visibleViewport:Rect;panelPosition:{x:number;y:number;dragging:boolean}}){
      viewport=value.visibleViewport;root.dataset.nativePanelX=String(value.panelPosition.x);root.dataset.nativePanelY=String(value.panelPosition.y);root.dataset.nativeDragging=String(value.panelPosition.dragging);layout();
    },
    panelPosition(value:{x:number;y:number;dragging:boolean}){if(![value.x,value.y].every(Number.isFinite))return;root.dataset.nativePanelX=String(Math.round(value.x));root.dataset.nativePanelY=String(Math.round(value.y));root.dataset.nativeDragging=String(value.dragging);layout();},
    viewport(value:Rect){if([value.x,value.y,value.width,value.height].every(Number.isFinite)&&value.width>0&&value.height>0)viewport=value;layout();},
    update(snapshot:AssistantPresentationSnapshot){
      const messages=avatarSpeech(snapshot);
      const conversationId=snapshot.workspace.activeConversationId??snapshot.activity.conversationId??'';
      const next=JSON.stringify([conversationId,messages]);
      if(next===fingerprint)return;
      fingerprint=next;hasMessages=messages.length>0;
      const previousLatest=speech.lastElementChild?.getAttribute('data-message-id');
      if(!history.reading&&messages.at(-1)?.id!==previousLatest){followLatest=true;lastScrollTarget=-1;}
      history.update(messages,conversationId);
    },
    layout,
    dispose(){finishUiDrag(true);alive=false;composerResize.disconnect();clearMessageViews();speechAnimation?.cancel();speechAnimation=undefined;motion.dispose();clickIntent.dispose();if(settleTimer!==undefined)view.clearTimeout(settleTimer);view.cancelAnimationFrame(scrollFrame);history.dispose();awayClose.dispose();controller.abort();},
  };
}
