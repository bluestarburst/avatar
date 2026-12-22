import type { AssistantPresentationSnapshot } from '../../../packages/core/src/presentation.js';
import type { SettingsMenuItem } from './nativeOverlay.js';

type Rect = {x:number;y:number;width:number;height:number};
type Point = {x:number;y:number};
export const REVEAL_DELAY_MS = 280;
export const REVEAL_DURATION_MS = 620;
export type ReplyEdgeSide = 'left' | 'right' | 'top' | 'bottom';
export type ReplyContactName = 'reply-edge-left' | 'reply-edge-right' | 'reply-edge-top' | 'reply-edge-bottom';
export interface ReplyReveal {
  contact: ReplyContactName;
  side: ReplyEdgeSide;
  anchor: Point;
  pull: number;
  startedAt: number;
  delayMs: number;
  durationMs: number;
}
export type StageCue = {x:number;y:number;wide:boolean;beat:number;energy:number;pull?:number;reveal?:ReplyReveal};
type Reply = {id:string;message:string;text:string};
type Page = {text:string;code:boolean};

export function sampleReveal(
  reveal: Pick<ReplyReveal, 'anchor' | 'pull' | 'startedAt' | 'delayMs' | 'durationMs'>,
  nowMs: number,
) {
  const ageMs = Math.max(0, nowMs - reveal.startedAt);
  const raw = reveal.durationMs > 0 ? (ageMs - reveal.delayMs) / reveal.durationMs : 1;
  const u = Math.min(1, Math.max(0, raw));
  const progress = u * u * (3 - 2 * u);
  const offsetX = reveal.pull * (1 - progress);
  const active = ageMs < reveal.delayMs + reveal.durationMs;
  return {
    ageMs,
    progress,
    offsetX,
    opacity: progress,
    point: { x: reveal.anchor.x + offsetX, y: reveal.anchor.y },
    moving: ageMs >= reveal.delayMs && active,
    done: !active,
  };
}

export type CanvasMark =
  | {kind:'stroke';points:Point[];color?:string;width?:number;opacity?:number}
  | {kind:'arrow';from:Point;to:Point;bend?:number;color?:string;width?:number;opacity?:number}
  | {kind:'ring';x:number;y:number;radius:number;color?:string;width?:number;opacity?:number}
  | {kind:'rect';x:number;y:number;width:number;height:number;radius?:number;color?:string;fill?:string;strokeWidth?:number;opacity?:number}
  | {kind:'text';x:number;y:number;text:string;size?:number;mono?:boolean;color?:string;align?:CanvasTextAlign;maxWidth?:number;opacity?:number};

const finite=(...values:number[])=>values.every(Number.isFinite);
const safeColor=(color:string|undefined,fallback:string)=>
  typeof color==='string' && color.length<=48 && /^[#(),.%\s0-9a-zA-Z-]+$/.test(color) ? color : fallback;

// The stage only receives completed text from the foreground conversation or
// pure inert vector marks. No Markdown execution, link fetching, tool calls,
// speech or automatic launch.
export function latestReply(s:AssistantPresentationSnapshot):Reply | undefined {
  const id=s.workspace.activeConversationId;
  if (!id || s.activity.phase!=='idle') return;
  const p=s.workspace.projections?.[id];
  const row=p?.messages.at(-1);
  if (!row || row.conversationId!==id || row.role!=='assistant' || row.status!=='final'
      || p?.streaming?.length || !row.text.trim()) return;
  return {id,message:row.messageId,text:row.text};
}

export function pages(text:string):Page[] {
  const result:Page[]=[];
  let code=false;
  // Bound both work and disclosure. The full transcript stays in chat.
  const excerpt=text.slice(0,6000);
  for (const block of excerpt.split(/^```[^\n]*$/m)) {
    for (let paragraph of (code ? block.replace(/^\n|\n$/g,'') : block.trim()).split(code ? /\n{3,}/ : /\n\s*\n/)) {
      while (paragraph && result.length<12) {
        const chars=Array.from(paragraph);
        let end=Math.min(chars.length,code?170:210);
        if (end<chars.length) {
          for(let i=end;i>100;i--) if (/\s/.test(chars[i])) {end=i;break;}
        }
        const lines=chars.slice(0,end).join('').split('\n').slice(0,6).join('\n');
        result.push({text:lines,code});
        paragraph=paragraph.slice(lines.length);
        paragraph=code?paragraph.replace(/^\n/,''):paragraph.trimStart();
      }
      if (result.length===12) return [...result,{text:'Continue reading in chat.',code:false}];
    }
    code=!code;
  }
  if (excerpt.length<text.length) result.push({text:'Continue reading in chat.',code:false});
  return result;
}

// Optional open-space placement clear of Avatar. Callers using draw() directly
// can paint anywhere on the screen canvas without going through layout().
export function layout(view:Rect, actor:Rect, wide:boolean) {
  if (![view,actor].every(r=>finite(r.x,r.y,r.width,r.height)&&r.width>0&&r.height>0)) return;
  const pad=24;
  const right=actor.x+actor.width, bottom=actor.y+actor.height;
  const slots=[
    {x:right,y:view.y,width:view.x+view.width-right,height:view.height},
    {...view,width:actor.x-view.x},
    {...view,height:actor.y-view.y},
    {...view,y:bottom,height:view.y+view.height-bottom},
  ].map(r=>({x:Math.max(view.x,r.x),y:Math.max(view.y,r.y),width:Math.min(view.width,r.width),height:Math.min(view.height,r.height)}))
    .filter(r=>r.width>=300&&r.height>=260)
    .sort((a,b)=>Math.min(720,b.width)*Math.min(520,b.height)-Math.min(720,a.width)*Math.min(520,a.height));
  const slot=slots[0];
  if(!slot)return;
  const width=Math.min(slot.width-2*pad,wide?720:420);
  const height=Math.min(slot.height-2*pad,wide?460:300);
  const onRight=slot.x>=right, onLeft=slot.x+slot.width<=actor.x;
  const gap=Math.min(slot.width-width-pad,wide?20:36);
  const x=onRight ? slot.x+gap : onLeft ? slot.x+slot.width-width-gap : slot.x+(slot.width-width)/2;
  const y=onRight||onLeft
    ? Math.max(slot.y+pad,Math.min(slot.y+slot.height-height-pad,actor.y+actor.height*.26-height/2))
    : slot.y+(slot.height-height)/2;
  return {x,y,width,height};
}

function drawArrow(ctx:CanvasRenderingContext2D, from:Point, to:Point, bend:number, color:string, width:number) {
  const dx=to.x-from.x, dy=to.y-from.y, len=Math.hypot(dx,dy);
  if (len<4) return;
  const nx=-dy/len, ny=dx/len;
  const cx=(from.x+to.x)/2 + nx*bend;
  const cy=(from.y+to.y)/2 + ny*bend;
  ctx.save();
  ctx.strokeStyle=color;
  ctx.lineWidth=width;
  ctx.lineCap='round';
  ctx.lineJoin='round';
  ctx.shadowColor='rgba(0,0,0,0.45)';
  ctx.shadowBlur=6;
  ctx.shadowOffsetY=1;
  ctx.beginPath();
  ctx.moveTo(from.x,from.y);
  ctx.quadraticCurveTo(cx,cy,to.x,to.y);
  ctx.stroke();
  const angle=Math.atan2(to.y-cy,to.x-cx);
  const head=Math.min(11,Math.max(6,width*3.6));
  ctx.beginPath();
  ctx.moveTo(to.x-head*Math.cos(angle-0.48),to.y-head*Math.sin(angle-0.48));
  ctx.lineTo(to.x,to.y);
  ctx.lineTo(to.x-head*Math.cos(angle+0.48),to.y-head*Math.sin(angle+0.48));
  ctx.stroke();
  ctx.restore();
}

function paintMarks(ctx:CanvasRenderingContext2D, marks:CanvasMark[], origin:Point) {
  const limit=Math.min(marks.length,128);
  for (let i=0;i<limit;i++) {
    const mark=marks[i];
    const alpha=mark.opacity!==undefined && Number.isFinite(mark.opacity) ? Math.max(0,Math.min(1,mark.opacity)) : 1;
    ctx.save();
    ctx.globalAlpha=alpha;
    if (mark.kind==='stroke') {
      const pts=mark.points.slice(0,256).filter(p=>finite(p.x,p.y));
      if (pts.length>=2) {
        ctx.strokeStyle=safeColor(mark.color,'rgba(255,255,255,0.92)');
        ctx.lineWidth=Number.isFinite(mark.width) ? Math.max(1,Math.min(24,mark.width!)) : 2;
        ctx.lineCap='round';
        ctx.lineJoin='round';
        ctx.shadowColor='rgba(0,0,0,0.42)';
        ctx.shadowBlur=6;
        ctx.beginPath();
        ctx.moveTo(pts[0].x-origin.x,pts[0].y-origin.y);
        for (let k=1;k<pts.length;k++) ctx.lineTo(pts[k].x-origin.x,pts[k].y-origin.y);
        ctx.stroke();
      }
    } else if (mark.kind==='arrow' && finite(mark.from.x,mark.from.y,mark.to.x,mark.to.y)) {
      const bend=Number.isFinite(mark.bend) ? Math.max(-240,Math.min(240,mark.bend!)) : 0;
      const w=Number.isFinite(mark.width) ? Math.max(1,Math.min(16,mark.width!)) : 2;
      drawArrow(ctx,{x:mark.from.x-origin.x,y:mark.from.y-origin.y},{x:mark.to.x-origin.x,y:mark.to.y-origin.y},
        bend,safeColor(mark.color,'rgba(125,211,252,0.95)'),w);
    } else if (mark.kind==='ring' && finite(mark.x,mark.y,mark.radius) && mark.radius>0) {
      ctx.strokeStyle=safeColor(mark.color,'rgba(125,211,252,0.92)');
      ctx.lineWidth=Number.isFinite(mark.width) ? Math.max(1,Math.min(16,mark.width!)) : 2;
      ctx.shadowColor='rgba(125,211,252,0.45)';
      ctx.shadowBlur=12;
      ctx.beginPath();
      ctx.arc(mark.x-origin.x,mark.y-origin.y,Math.min(480,mark.radius),0,Math.PI*2);
      ctx.stroke();
    } else if (mark.kind==='rect' && finite(mark.x,mark.y,mark.width,mark.height) && mark.width>0 && mark.height>0) {
      const rx=mark.x-origin.x, ry=mark.y-origin.y;
      const r=Number.isFinite(mark.radius) ? Math.max(0,Math.min(mark.radius!,Math.min(mark.width,mark.height)/2)) : 8;
      ctx.beginPath();
      if (typeof ctx.roundRect==='function') ctx.roundRect(rx,ry,mark.width,mark.height,r);
      else ctx.rect(rx,ry,mark.width,mark.height);
      if (mark.fill) {
        ctx.fillStyle=safeColor(mark.fill,'rgba(125,211,252,0.1)');
        ctx.fill();
      }
      ctx.strokeStyle=safeColor(mark.color,'rgba(125,211,252,0.88)');
      ctx.lineWidth=Number.isFinite(mark.strokeWidth) ? Math.max(1,Math.min(16,mark.strokeWidth!)) : 1.75;
      ctx.shadowColor='rgba(0,0,0,0.4)';
      ctx.shadowBlur=8;
      ctx.stroke();
    } else if (mark.kind==='text' && finite(mark.x,mark.y) && typeof mark.text==='string' && mark.text.trim()) {
      const size=Number.isFinite(mark.size) ? Math.max(11,Math.min(96,mark.size!)) : 18;
      ctx.font=mark.mono
        ? `500 ${size}px "Cascadia Code",Consolas,ui-monospace,monospace`
        : `500 ${size}px "Segoe UI Variable Text","Segoe UI",system-ui,sans-serif`;
      ctx.fillStyle=safeColor(mark.color,'rgba(255,255,255,0.96)');
      ctx.textAlign=mark.align ?? 'left';
      ctx.textBaseline='top';
      ctx.shadowColor='rgba(0,0,0,0.6)';
      ctx.shadowBlur=12;
      ctx.shadowOffsetY=1;
      const text=mark.text.slice(0,240);
      if (Number.isFinite(mark.maxWidth) && mark.maxWidth!>0) ctx.fillText(text,mark.x-origin.x,mark.y-origin.y,mark.maxWidth);
      else ctx.fillText(text,mark.x-origin.x,mark.y-origin.y);
    }
    ctx.restore();
  }
}

type Options={
  snapshot:()=>AssistantPresentationSnapshot;
  actor:()=>Rect|undefined;
  blocked:()=>boolean;
  cue:(cue:StageCue|null)=>void;
  energy:()=>number;
  changed:()=>void;
  canReach?:(point:Point,side:ReplyEdgeSide)=>boolean;
};

export function createPerformance(root:HTMLElement, options:Options) {
  const doc=root.ownerDocument, win=doc.defaultView!;
  const canvas=doc.createElement('section');
  canvas.className='avatar-performance';
  canvas.hidden=true;
  canvas.setAttribute('aria-label','Avatar canvas overlay');
  // Full-screen borderless canvas stays 100% click-through. Only the tiny
  // bottom micro-pill joins the native hit-test map.
  const icon=(path:string)=>`<svg aria-hidden="true" viewBox="0 0 24 24"><path d="${path}"/></svg>`;
  const control=(id:string,label:string,path:string)=>`<button type="button" data-${id}
    aria-label="${label}" title="${label}">${icon(path)}</button>`;
  canvas.innerHTML=`<canvas class="performance-canvas" aria-hidden="true"></canvas>
    <div class="performance-layer">
      <div class="performance-page" aria-live="polite"></div>
    </div>
    <nav class="performance-hud" data-overlay-region aria-label="Presentation controls">
      <span class="performance-folio"><b data-count></b><span class="performance-sep">/</span><span data-total></span></span>
      ${control('back','Back','M15 6l-6 6 6 6')}
      ${control('pause','Pause','M9 6v12M15 6v12')}
      ${control('next','Next','M9 6l6 6-6 6')}
      ${control('end','End presentation','M7 7l10 10M17 7L7 17')}
    </nav>`;
  root.append(canvas);
  const get=(selector:string)=>canvas.querySelector<HTMLElement>(selector)!;
  const drawSurface=get('canvas') as HTMLCanvasElement;
  const layer=get('.performance-layer'), content=get('.performance-page');
  const pause=get('[data-pause]');
  const abort=new win.AbortController();
  let offered:Reply|undefined;
  let view:Rect|undefined, current:Reply|undefined, deck:Page[]=[], index=0, wide=false;
  let sourceId:string|undefined, following=false;
  let freeform:CanvasMark[]=[], freeformActive=false, freeformFocus:Point|undefined;
  let placement:Rect|undefined, display='';
  let timer:number|undefined, paused=false, serial=0, energy=0, lastLayout='';

  function areaRect():Rect {
    return view??{x:0,y:0,width:win.innerWidth,height:win.innerHeight};
  }

  function renderCanvas() {
    const area=areaRect();
    if(!freeform.length && content.dataset.diagram!=='true'){
      if(drawSurface.width!==1)drawSurface.width=drawSurface.height=1;
      return;
    }
    const dpr=Math.min(win.devicePixelRatio||1,2,Math.sqrt(8300000/(area.width*area.height)));
    const pw=Math.max(1,Math.round(area.width*dpr));
    const ph=Math.max(1,Math.round(area.height*dpr));
    if (drawSurface.width!==pw || drawSurface.height!==ph) {
      drawSurface.width=pw;
      drawSurface.height=ph;
    }
    let ctx:CanvasRenderingContext2D|null=null;
    try { ctx=drawSurface.getContext?.('2d') ?? null; } catch { ctx=null; }
    if (!ctx) return;
    ctx.setTransform(dpr,0,0,dpr,0,0);
    ctx.clearRect(0,0,area.width,area.height);
    if (freeform.length) paintMarks(ctx,freeform,{x:area.x,y:area.y});

    // When showing an inline arrow diagram on the canvas, draw clean hairline
    // vector connectors directly onto the transparent screen canvas between nodes.
    if (current && content.dataset.diagram==='true') {
      const nodes=Array.from(content.querySelectorAll<HTMLElement>('span[data-step]'));
      const origin=canvas.getBoundingClientRect();
      for (let i=0;i+1<nodes.length;i++) {
        const a=nodes[i].getBoundingClientRect(), b=nodes[i+1].getBoundingClientRect();
        if (a.width<=0 || b.width<=0) continue;
        const from={x:a.right-origin.left+14, y:a.top-origin.top+a.height*0.54};
        const to={x:b.left-origin.left-14, y:b.top-origin.top+b.height*0.54};
        if (to.x>from.x+8) {
          drawArrow(ctx,from,to,i%2===0?-8:8,'rgba(125,211,252,0.88)',2);
        }
      }
      const last=nodes.at(-1)?.getBoundingClientRect();
      if (last && last.width>0) {
        const y=last.bottom-origin.top+6;
        ctx.save();
        ctx.strokeStyle='rgba(125,211,252,0.85)';
        ctx.lineWidth=2;
        ctx.lineCap='round';
        ctx.shadowColor='rgba(125,211,252,0.4)';
        ctx.shadowBlur=8;
        ctx.beginPath();
        ctx.moveTo(last.left-origin.left,y);
        ctx.lineTo(last.right-origin.left,y);
        ctx.stroke();
        ctx.restore();
      }
    }
  }

  let pull=0, activeReveal:ReplyReveal|undefined, revealFrame=0, beatStartedAt=0;
  function clearRevealStyles(){
    for(const node of [content,drawSurface]){
      node.style.transform='';
      node.style.opacity='';
    }
  }
  function cancelReveal(){
    if(revealFrame){win.cancelAnimationFrame?.(revealFrame);revealFrame=0;}
    activeReveal=undefined;
    clearRevealStyles();
    for(const node of [content,drawSurface]){
      for(const a of node.getAnimations?.()??[]){
        void a.finished.catch(()=>undefined);
        a.cancel();
      }
    }
  }
  function paintRevealFrame(){
    revealFrame=0;
    if(!activeReveal||!current){clearRevealStyles();return;}
    const sample=sampleReveal(activeReveal,win.performance.now());
    if(sample.done){
      clearRevealStyles();
      return;
    }
    const transform=`translateX(${sample.offsetX.toFixed(2)}px)`;
    const opacity=String(sample.opacity);
    for(const node of [content,drawSurface]){
      node.style.transform=transform;
      node.style.opacity=opacity;
    }
    if(typeof win.requestAnimationFrame==='function')revealFrame=win.requestAnimationFrame(paintRevealFrame);
  }
  function stop(){
    if(!current && !freeformActive)return;
    win.clearTimeout(timer);
    cancelReveal();
    serial++;
    current=undefined;
    freeform=[];
    freeformActive=false;
    sourceId=undefined;following=false;
    freeformFocus=undefined;
    canvas.hidden=true;
    delete canvas.dataset.presentationMode;
    delete canvas.dataset.replyContact;
    content.textContent='';
    delete content.dataset.diagram;
    delete content.dataset.code;
    deck=[];
    lastLayout='';
    placement=undefined;
    drawSurface.width=drawSurface.height=1;
    options.cue(null);
    options.changed();
  }
  function valid(){
    if(!current && !freeformActive){
      if(offered){
        const latest=latestReply(options.snapshot());
        if(latest?.id!==offered.id||latest.message!==offered.message||latest.text!==offered.text||options.blocked())offered=undefined;
      }
      return false;
    }
    if(doc.hidden||doc.documentElement.dataset.avatarStage||options.blocked()){
      stop();return false;
    }
    if(freeformActive){
      const state=options.snapshot();
      if(state.activity.phase!=='idle'||(state.workspace.activeConversationId??undefined)!==sourceId){stop();return false;}
    }
    if(current){
      const latest=latestReply(options.snapshot());
      if(latest?.id!==current.id||latest.message!==current.message||latest.text!==current.text){
        stop();return false;
      }
    }
    return true;
  }
  function position(){
    const area=areaRect();
    if(!finite(area.x,area.y,area.width,area.height)||area.width<180||area.height<100){stop();return;}
    if(freeformActive && !current){
      Object.assign(canvas.style,{left:area.x+'px',top:area.y+'px',width:area.width+'px',height:area.height+'px'});
      layer.hidden=true;
      renderCanvas();
      if(freeformFocus && finite(freeformFocus.x,freeformFocus.y)){
        options.cue({x:freeformFocus.x,y:freeformFocus.y,wide:false,beat:0,energy});
      }
      options.changed();
      return;
    }
    if(!current)return;
    layer.hidden=false;
    const actor=options.actor();
    const screen=[area.x,area.y,area.width,area.height].join('/');
    // Keep the reading position steady until Avatar would overlap it.
    const stable=placement && actor && screen===display &&
      (actor.x+actor.width<=placement.x || actor.x>=placement.x+placement.width ||
       actor.y+actor.height<=placement.y || actor.y>=placement.y+placement.height);
    const box=stable ? placement : actor && layout(area,actor,wide);
    if(!box||!actor){stop();return;}
    placement=box;display=screen;
    const key=[area.x,area.y,area.width,area.height,box.x,box.y,box.width,box.height,
      ...(wide?[actor.x,actor.y,actor.width,actor.height]:[]),index].map(Math.round).join('/');
    if(key===lastLayout)return;
    lastLayout=key;
    Object.assign(canvas.style,{left:area.x+'px',top:area.y+'px',width:area.width+'px',height:area.height+'px'});
    const side:ReplyEdgeSide=actor.x+actor.width<=box.x?'left':actor.x>=box.x+box.width?'right':
      actor.y>=box.y+box.height?'bottom':'top';
    const center=box.y+box.height/2;
    Object.assign(layer.style,{left:(box.x-area.x)+'px',top:(center-area.y)+'px',width:box.width+'px',maxHeight:box.height+'px'});
    renderCanvas();
    const edgeY=side==='left'||side==='right'
      ? Math.max(box.y+24,Math.min(box.y+box.height-24,actor.y+actor.height*.32))
      : center;
    const anchor:Point={x:box.x+(side==='left'?0:side==='right'?box.width:box.width*.45),y:edgeY};
    const distance=side==='left'?box.x-actor.x-actor.width:side==='right'?actor.x-box.x-box.width:0;
    const reduced=Boolean(win.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
    const candidatePull=wide && energy>0 && !reduced && (side==='left'||side==='right')
      ? Math.max(0,Math.min(34,distance+10))*(side==='left'?-1:1) : 0;
    const startPoint={x:anchor.x+candidatePull,y:anchor.y};
    const reachable=candidatePull!==0 && (!options.canReach || (options.canReach(startPoint,side) && options.canReach(anchor,side)));
    if(reachable){
      pull=candidatePull;
      const contact=`reply-edge-${side}` as ReplyContactName;
      activeReveal={contact,side,anchor,pull,startedAt:beatStartedAt,delayMs:REVEAL_DELAY_MS,durationMs:REVEAL_DURATION_MS};
      canvas.dataset.presentationMode='pull';
      canvas.dataset.replyContact=contact;
      options.cue({x:anchor.x,y:anchor.y,wide,beat:index,energy,pull,reveal:{...activeReveal,anchor:{...anchor}}});
      if(!revealFrame && !sampleReveal(activeReveal,win.performance.now()).done)paintRevealFrame();
    }else{
      pull=0;
      cancelReveal();
      canvas.dataset.presentationMode='static';
      delete canvas.dataset.replyContact;
      options.cue({x:anchor.x,y:anchor.y,wide,beat:index,energy});
    }
    options.changed();
  }
  function schedule(){
    win.clearTimeout(timer);
    const ticket=++serial;
    pause.title=paused?'Play':'Pause';
    pause.setAttribute('aria-label',pause.title);
    pause.innerHTML=icon(paused?'M8 5l11 7-11 7Z':'M9 6v12M15 6v12');
    if(paused || !current)return;
    timer=win.setTimeout(()=>{
      if(ticket!==serial||!valid()||!current)return;
      if(index+1===deck.length)stop();
      else show(index+1);
    },Math.max(5200,deck[index].text.length*64));
  }
  function show(next:number):void{
    if(!valid()||!current)return;
    cancelReveal();
    beatStartedAt=win.performance.now();
    index=next;
    const page=deck[index];
    const steps=page.text.split(/\s+(?:->|→)\s+/);
    const diagram=!page.code && steps.length>=2 && steps.length<=4 &&
      steps.every(step=>step.length<=24&&!step.includes('\n'));
    content.dataset.diagram=String(diagram);
    content.textContent=diagram?'':page.text;
    if(diagram){
      for(const step of steps){
        const node=doc.createElement('span');
        node.dataset.step='true';
        node.textContent=step;
        content.append(node);
      }
    }
    content.dataset.code=String(page.code);
    get('[data-count]').textContent=String(index+1);
    get('[data-total]').textContent=String(deck.length);
    canvas.dataset.single=String(deck.length===1);
    canvas.dataset.freeform='false';
    (get('[data-back]') as HTMLButtonElement).disabled=index===0;
    (get('[data-next]') as HTMLButtonElement).disabled=index===deck.length-1;
    position();
    if(!current)return;
    const initial=wide?(diagram?40:page.code?22:page.text.length<70?38:28):diagram?26:page.code?16:22;
    content.style.fontSize=initial+'px';
    for(let size=initial-1;size>=13 && (content.scrollHeight>content.clientHeight||content.scrollWidth>content.clientWidth);size--)
      content.style.fontSize=size+'px';
    if(content.scrollHeight>content.clientHeight || content.scrollWidth>content.clientWidth){
      content.dataset.diagram='false';
      content.textContent=page.text;
      if(content.scrollHeight>content.clientHeight){
        // Split on measured overflow even for unusually wide glyphs or small screens.
        const chars=Array.from(page.text);
        if(chars.length>1){
          const middle=Math.ceil(chars.length/2);
          deck.splice(index,1,{...page,text:chars.slice(0,middle).join('')},{...page,text:chars.slice(middle).join('')});
          return show(index);
        }
      }
    }
    renderCanvas();
    if(activeReveal){
      paintRevealFrame();
    }else if(!wide&&energy>.5&&!win.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
      content.animate?.([{opacity:0,transform:'translateY(6px)'},{opacity:1,transform:'none'}],{duration:220,easing:'ease-out'});
    schedule();
  }
  get('[data-end]').onclick=stop;
  get('[data-back]').onclick=()=>{if(index>0)show(index-1);};
  get('[data-next]').onclick=()=>{if(index+1<deck.length)show(index+1);};
  get('[data-pause]').onclick=()=>{if(current){paused=!paused;schedule();}};
  win.addEventListener('keydown',e=>{
    if(e.key==='Escape'||(e.key.length===1&&!(e.key===' '&&canvas.contains(e.target as Node))))stop();
  },{signal:abort.signal,capture:true});
  root.addEventListener('input',stop,{signal:abort.signal});
  doc.addEventListener('visibilitychange',stop,{signal:abort.signal});
  win.addEventListener('resize',()=>{
    if(!current && !freeformActive)return;
    if(!valid())return;
    position();
  },{signal:abort.signal});
  return {
    stop, valid, active:()=>Boolean(current||freeformActive),
    viewport(rect:Rect){
      const unchanged=view && rect.x===view.x && rect.y===view.y && rect.width===view.width && rect.height===view.height;
      view={...rect};
      if(valid() && !(unchanged && freeformActive && !current))position();
    },
    highlight(point:Point){
      if(current || !finite(point.x,point.y))return false;
      if(!this.draw([{kind:'ring',...point,radius:22}],{focus:point}))return false;
      following=true;
      win.clearTimeout(timer);
      timer=win.setTimeout(stop,10000);
      return true;
    },
    pointer(point:Point|null){
      if(!following||!valid())return;
      if(!point||!finite(point.x,point.y)){stop();return;}
      if(point.x===freeformFocus?.x&&point.y===freeformFocus.y)return;
      freeformFocus={...point};
      freeform=[{kind:'ring',...point,radius:22}];
      renderCanvas();
      options.cue({...point,wide:false,beat:0,energy});
    },
    /** Draw arbitrary inert marks directly on the borderless screen canvas (layout optional). */
    draw(marks:CanvasMark[], drawOptions?:{focus?:Point}){
      if(!marks?.length){this.clear();return false;}
      if((current||freeformActive)&&!valid())return false;
      const snapshot=options.snapshot();
      if(options.blocked()||doc.hidden||doc.documentElement.dataset.avatarStage||snapshot.activity.phase!=='idle')return false;
      sourceId=snapshot.workspace.activeConversationId??undefined;
      freeform=Array.isArray(marks)?marks.slice(0,128):[];
      freeformActive=freeform.length>0;
      freeformFocus=drawOptions?.focus;

      energy=options.energy();
      canvas.hidden=false;
      if(!current){
        canvas.dataset.wide='true';
        canvas.dataset.single='true';
        canvas.dataset.freeform='true';
        position();
      } else {
        renderCanvas();
      }
      return current!==undefined||freeformActive;
    },
    clear(){
      freeform=[];
      freeformFocus=undefined;
      if(!current){stop();}
      else {freeformActive=false;renderCanvas();}
    },
    menu():SettingsMenuItem[] {
      if(current||freeformActive)return [{id:'stage-end',label:'End presentation',enabled:true}];
      offered=latestReply(options.snapshot());
      if(options.blocked()||!offered)return [];
      return [{id:'stage',label:'Present last reply',enabled:true,items:[
        {id:'stage-card',label:'Beside Avatar',enabled:true},
        {id:'stage-wide',label:'Use full display this time',enabled:true},
      ]}];
    },
    start(full:boolean){
      stop();
      const reply=latestReply(options.snapshot());
      const expected=offered;
      offered=undefined;
      if(!reply||reply.id!==expected?.id||reply.message!==expected.message||
          reply.text!==expected.text||options.blocked())return false;
      current=reply;
      deck=pages(reply.text);
      if(!deck.length){stop();return false;}
      wide=full;
      energy=options.energy();
      paused=Boolean(win.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
      canvas.dataset.wide=String(wide);
      canvas.hidden=false;
      show(0);
      return Boolean(current);
    },
    dispose(){stop();abort.abort();canvas.remove();},
  };
}
