import type { AssistantPresentationSnapshot } from '../../../packages/core/src/presentation.js';
import type { SettingsMenuItem } from './nativeOverlay.js';

type Rect = {x:number;y:number;width:number;height:number};
export type StageCue = {x:number;y:number;wide:boolean;beat:number;energy:number};
type Reply = {id:string;message:string;text:string};
type Page = {text:string;code:boolean};

// The stage only receives completed text from the foreground conversation.
// No Markdown execution, link fetching, tool calls, speech or automatic launch.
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

export function layout(view:Rect, actor:Rect, wide:boolean) {
  if (![view,actor].every(r=>[r.x,r.y,r.width,r.height].every(Number.isFinite)&&r.width>0&&r.height>0)) return;
  const pad=16;
  const right=actor.x+actor.width, bottom=actor.y+actor.height;
  const slots=[
    {x:right,y:view.y,width:view.x+view.width-right,height:view.height},
    {...view,width:actor.x-view.x},
    {...view,height:actor.y-view.y},
    {...view,y:bottom,height:view.y+view.height-bottom},
  ].map(r=>({x:Math.max(view.x,r.x),y:Math.max(view.y,r.y),width:Math.min(view.width,r.width),height:Math.min(view.height,r.height)}))
    .filter(r=>r.width>=300&&r.height>=285)
    .sort((a,b)=>Math.min(680,b.width)*Math.min(520,b.height)-Math.min(680,a.width)*Math.min(520,a.height));
  const slot=slots[0];
  if(!slot)return;
  const width=Math.min(slot.width-2*pad,wide?680:380);
  const height=Math.min(slot.height-2*pad,wide?480:320);
  const onRight=slot.x>=right, onLeft=slot.x+slot.width<=actor.x;
  const gap=Math.min(slot.width-width-pad,wide?96:42);
  const x=onRight ? slot.x+gap : onLeft ? slot.x+slot.width-width-gap : slot.x+(slot.width-width)/2;
  const y=onRight||onLeft
    ? Math.max(slot.y+pad,Math.min(slot.y+slot.height-height-pad,actor.y+actor.height*.24-height/2))
    : slot.y+(slot.height-height)/2;
  return {x,y,width,height};
}

type Options={
  snapshot:()=>AssistantPresentationSnapshot;
  actor:()=>Rect|undefined;
  blocked:()=>boolean;
  cue:(cue:StageCue|null)=>void;
  energy:()=>number;
  changed:()=>void;
};

export function createPerformance(root:HTMLElement, options:Options) {
  const doc=root.ownerDocument, win=doc.defaultView!;
  const canvas=doc.createElement('section');
  canvas.className='avatar-performance';
  canvas.hidden=true;
  canvas.setAttribute('aria-label','Avatar presentation');
  // Only the navigation strip joins the native hit-test map.
  const icon=(path:string)=>`<svg aria-hidden="true" viewBox="0 0 24 24"><path d="${path}"/></svg>`;
  const control=(id:string,label:string,path:string)=>`<button type="button" data-${id}
    aria-label="${label}" title="${label}">${icon(path)}</button>`;
  canvas.innerHTML=`<div class="performance-backdrop"></div><article>
    <svg class="performance-tail" viewBox="0 0 36 32" aria-hidden="true"><path d="M36 2 Q24 16 3 23 Q26 24 36 19"/></svg>
    <div class="performance-page" aria-live="polite"></div>
    <footer>
      <div class="performance-folio"><b data-count></b><i></i><span data-total></span></div>
      <nav data-overlay-region aria-label="Presentation controls">
        ${control('back','Back','M15 5l-7 7 7 7')}
        ${control('pause','Pause','M8 5v14M16 5v14')}
        ${control('next','Next','M9 5l7 7-7 7')}
        ${control('end','End presentation','M6 6l12 12M18 6L6 18')}
      </nav>
    </footer></article>`;
  root.append(canvas);
  const get=(selector:string)=>canvas.querySelector<HTMLElement>(selector)!;
  const panel=get('article'), content=get('.performance-page');
  const pause=get('[data-pause]');
  const abort=new win.AbortController();
  let offered:Reply|undefined;
  let view:Rect|undefined, current:Reply|undefined, deck:Page[]=[], index=0, wide=false;
  let placement:Rect|undefined, display='';
  let timer:number|undefined, paused=false, serial=0, energy=0, lastLayout='';
  function stop(){
    if(!current)return;
    win.clearTimeout(timer);
    for(const animation of content.getAnimations?.()??[]){
      void animation.finished.catch(()=>undefined);
      animation.cancel();
    }
    serial++;
    current=undefined;
    canvas.hidden=true;
    content.textContent='';
    deck=[];
    lastLayout='';
    placement=undefined;
    options.cue(null);
    options.changed();
  }
  function valid(){
    if(!current){
      if(offered){
        const latest=latestReply(options.snapshot());
        if(latest?.id!==offered.id||latest.message!==offered.message||latest.text!==offered.text||options.blocked())offered=undefined;
      }
      return false;
    }
    const latest=latestReply(options.snapshot());
    if(doc.hidden||doc.documentElement.dataset.avatarStage||options.blocked()||
       latest?.id!==current.id||latest.message!==current.message||latest.text!==current.text){
      stop();return false;
    }
    return true;
  }
  function position(){
    if(!current)return;
    const actor=options.actor();
    const area=view??{x:0,y:0,width:win.innerWidth,height:win.innerHeight};
    const screen=[area.x,area.y,area.width,area.height].join('/');
    // Breathing and pointing change the projected silhouette every frame.
    // Keep the reading position fixed until the actor would cover the card.
    const stable=placement && actor && screen===display &&
      (actor.x+actor.width<=placement.x || actor.x>=placement.x+placement.width ||
       actor.y+actor.height<=placement.y || actor.y>=placement.y+placement.height);
    const box=stable ? placement : actor && layout(area,actor,wide);
    if(!box||!actor){stop();return;}
    placement=box;display=screen;
    const key=[area.x,area.y,area.width,area.height,box.x,box.y,box.width,box.height,index].map(Math.round).join('/');
    if(key===lastLayout)return;
    lastLayout=key;
    Object.assign(canvas.style,{left:area.x+'px',top:area.y+'px',width:area.width+'px',height:area.height+'px'});
    const side=actor.x+actor.width<=box.x?'left':actor.x>=box.x+box.width?'right':
      actor.y>=box.y+box.height?'bottom':'top';
    panel.dataset.tail=side;
    const center=box.y+box.height/2;
    Object.assign(panel.style,{left:(box.x-area.x)+'px',top:(center-area.y)+'px',width:box.width+'px',maxHeight:box.height+'px'});
    canvas.style.setProperty('--spot-x',(actor.x+actor.width/2-area.x)+'px');
    canvas.style.setProperty('--spot-y',(actor.y+actor.height*.35-area.y)+'px');
    options.cue({x:box.x+(side==='left'?0:side==='right'?box.width:box.width*.45),y:center,wide,beat:index,energy});
    options.changed();
  }
  function schedule(){
    win.clearTimeout(timer);
    const ticket=++serial;
    pause.title=paused?'Play':'Pause';
    pause.setAttribute('aria-label',pause.title);
    pause.innerHTML=icon(paused?'M7 4l12 8-12 8Z':'M8 5v14M16 5v14');
    if(paused)return;
    timer=win.setTimeout(()=>{
      if(ticket!==serial||!valid())return;
      if(index+1===deck.length)stop();
      else show(index+1);
    },Math.max(5200,deck[index].text.length*64));
  }
  function show(next:number):void{
    if(!valid())return;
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
        node.textContent=step;
        if(content.childElementCount){
          const arrow=doc.createElementNS('http://www.w3.org/2000/svg','svg');
          arrow.setAttribute('viewBox','0 0 62 32');
          arrow.setAttribute('aria-hidden','true');
          const stroke=doc.createElementNS(arrow.namespaceURI,'path');
          stroke.setAttribute('d','M3 23 Q24 4 56 15 M44 4 Q49 10 58 15 L43 24');
          arrow.append(stroke);
          content.append(arrow);
        }
        content.append(node);
      }
    }
    content.dataset.code=String(page.code);
    get('[data-count]').textContent=String(index+1).padStart(2,'0');
    get('[data-total]').textContent=String(deck.length).padStart(2,'0');
    panel.dataset.single=String(deck.length===1);
    (get('[data-back]') as HTMLButtonElement).disabled=index===0;
    (get('[data-next]') as HTMLButtonElement).disabled=index===deck.length-1;
    position();
    if(!current)return;
    const initial=wide?(diagram?44:page.code?24:page.text.length<70?40:29):diagram?26:page.code?16:20;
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
    if(energy>.5&&!win.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
      content.animate?.([{opacity:.4,transform:'translateY(10px)'},{opacity:1,transform:'none'}],{duration:260});
    schedule();
  }
  get('[data-end]').onclick=stop;
  get('[data-back]').onclick=()=>{if(index>0)show(index-1);};
  get('[data-next]').onclick=()=>{if(index+1<deck.length)show(index+1);};
  get('[data-pause]').onclick=()=>{if(current){paused=!paused;schedule();}};
  win.addEventListener('keydown',e=>{
    if(e.key==='Escape'||(e.key.length===1&&!(e.key===' '&&canvas.contains(e.target as Node))))stop();
  },{signal:abort.signal,capture:true});
  doc.addEventListener('visibilitychange',stop,{signal:abort.signal});
  win.addEventListener('resize',stop,{signal:abort.signal});
  return {
    stop, valid, active:()=>Boolean(current),
    viewport(rect:Rect){view=rect;if(valid())position();},
    menu():SettingsMenuItem[] {
      if(current)return [{id:'stage-end',label:'End presentation',enabled:true}];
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
