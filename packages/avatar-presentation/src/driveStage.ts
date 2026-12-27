type Rect={x:number;y:number;width:number;height:number};
export interface DriveStep{stage:'aim'|'done'|'failed'|'end';action:string;direction?:string|null;found:boolean;precise:boolean}
/** Something being operated in another window, in this page's pixels. */
export interface Errand extends Rect{window?:Rect|null}

/** Which of `DRIVE_LIBRARY` acts an action out, and what she calls it. */
export function driveAct(step:{action:string;direction?:string|null}):{motion:string;label:string}{
  switch(step.action){
    case 'capture':case 'focus_app':return{motion:'drive-look',label:'Looking'};
    case 'type':case 'set_value':return{motion:'drive-type',label:'Typing'};
    case 'key':return{motion:'drive-type',label:'Pressing keys'};
    case 'scroll':return{motion:step.direction==='up'||step.direction==='left'?'drive-scroll-up':'drive-scroll',label:'Scrolling'};
    case 'carry':return{motion:'drive-carry',label:'Carrying'};
    case 'resize':return{motion:'drive-resize',label:'Resizing'};
    case 'drag':return{motion:'drive-drag',label:'Dragging'};
    case 'double_click':return{motion:'drive-tap',label:'Double-click'};
    case 'right_click':return{motion:'drive-tap',label:'Right-click'};
    default:return{motion:'drive-tap',label:'Click'};
  }
}

/** The hand is on the spot here, waiting for Hermes to say the action happened. */
export const DRIVE_POISED=.4;
/** How far inside a wide control she touches it; the native side stands by the same point. */
export const TOUCH_INSET=26;
const IDLE_LIMIT=45,BUSY_LIMIT=180,LINGER=3,CATCH_UP=8;

/**
 * What she is doing while Hermes operates another window, one step at a time:
 * poise, act it out once it happened and she is there, then wait beside it for
 * the next. Goes home when the run ends or nothing more comes.
 */
export function createDrive(){
  let step:DriveStep|null=null,clock=0,since=0,deadline=0,ended=Infinity,serial=0,acted=-Infinity;
  return {
    get step(){return step;},
    /** Changes with every act, so a repeated click plays again. */
    get serial(){return serial;},
    get clock(){return clock;},
    /** When the latest act landed. */
    get acted(){return acted;},
    end(){step=null;},
    show(next:DriveStep,now:number){
      if(next.stage==='end'){ended=now;return;}
      if(!next.found){step=null;return;}
      const continues=step?.stage==='aim'&&next.stage!=='aim'&&step.action===next.action;
      if(!continues){serial++;clock=0;}
      step=next;since=now;deadline=now+IDLE_LIMIT;ended=Infinity;
    },
    /** `arrived`: hovering beside it. `busy`: this conversation is still working. */
    tick(now:number,delta:number,seconds:number,arrived:boolean,busy:boolean){
      if(!step)return;
      // The work is often a teammate's, so this conversation going quiet says nothing about it.
      if(busy)deadline=Math.min(since+BUSY_LIMIT,Math.max(deadline,now+LINGER));
      if(now>=deadline||now>=ended+(clock<1&&step.stage!=='aim'?CATCH_UP:LINGER)){step=null;return;}
      if(!arrived)return;
      const before=clock,landed=DRIVE_POISED+.1;
      clock=Math.min(step.stage==='aim'?Math.max(clock,DRIVE_POISED):1,clock+delta/seconds);
      if(before<landed&&clock>=landed&&step.stage==='done')acted=now;
    },
  };
}

const INK='#0b2036',CYAN='#46dcff',SUN='#ffd84a',ROSE='#ff6f91';
const CSS=`
.avatar-drive{position:fixed;inset:0;z-index:-1;pointer-events:none;overflow:hidden;font:700 13px/1 "Segoe UI",system-ui,sans-serif;letter-spacing:.02em}
.avatar-drive>*{position:absolute;left:0;top:0;opacity:0;transition:opacity .12s}
.avatar-drive>.on{opacity:1}
.avatar-drive i{position:absolute;width:14px;height:14px;border:solid ${CYAN};border-width:0;filter:drop-shadow(0 0 1px ${INK}) drop-shadow(0 0 1px ${INK})}
.avatar-drive i:nth-child(1){left:0;top:0;border-width:4px 0 0 4px}.avatar-drive i:nth-child(2){right:0;top:0;border-width:4px 4px 0 0}
.avatar-drive i:nth-child(3){left:0;bottom:0;border-width:0 0 4px 4px}.avatar-drive i:nth-child(4){right:0;bottom:0;border-width:0 4px 4px 0}
.avatar-drive .hit i{border-color:${SUN}}.avatar-drive .miss i{border-color:${ROSE}}
.avatar-drive .scan b{position:absolute;left:0;right:0;height:64px;background:linear-gradient(transparent,${CYAN}55 88%,${CYAN} 98%,transparent)}
.avatar-drive .tag{padding:7px 14px 8px;color:#fff;background:${INK};border-left:5px solid ${CYAN};clip-path:polygon(9px 0,100% 0,calc(100% - 9px) 100%,0 100%);white-space:nowrap}
.avatar-drive .tag.hit{border-color:${SUN}}.avatar-drive .tag.miss{border-color:${ROSE}}
.avatar-drive .ring{width:0;height:0}.avatar-drive .ring u{position:absolute;border-radius:50%;border:4px solid ${SUN};box-shadow:0 0 0 1px ${INK}66;transform:translate(-50%,-50%)}
@media print{.avatar-drive{display:none}}`;
const burst=(t:number)=>1-Math.exp(-5*t)*Math.cos(3.2*t);

/** The markers she draws around what she is working on. Shows verbs, never content. */
export function createDriveMarks(document:Document){
  const root=document.createElement('div');root.className='avatar-drive';root.setAttribute('aria-hidden','true');
  const style=document.createElement('style');style.textContent=CSS;
  root.innerHTML='<div class="scan"><i></i><i></i><i></i><i></i><b></b></div><div class="spot"><i></i><i></i><i></i><i></i></div><div class="ring"><u></u><u></u></div><div class="tag"></div>';
  root.prepend(style);document.body.append(root);
  const [scan,spot,ring,tag]=['.scan','.spot','.ring','.tag'].map(name=>root.querySelector<HTMLElement>(name)!);
  const line=scan.querySelector<HTMLElement>('b')!,rings=Array.from(ring.querySelectorAll<HTMLElement>('u'));
  const show=(node:HTMLElement,on:boolean)=>{if(node.classList.contains('on')!==on)node.classList.toggle('on',on);};
  let shown=-1,shownAt=0;
  return {
    root,
    update(drive:ReturnType<typeof createDrive>,errand:Errand|null,now:number,asking:boolean,facing=1,there=true){
      const step=drive.step;
      // Her window carries the markers: in a dash they would trail the target, so she draws them on arrival.
      const hidden=there?'':'hidden';if(root.style.visibility!==hidden)root.style.visibility=hidden;
      if(!there)shownAt=now;
      if(!step||!errand){for(const node of [scan,spot,ring,tag])show(node,false);shown=-1;return;}
      if(shown!==drive.serial){shown=drive.serial;shownAt=now;}
      const age=now-shownAt,sinceHit=now-drive.acted,hit=sinceHit>=0&&sinceHit<.7,miss=step.stage==='failed';
      const {label}=driveAct(step),looking=label==='Looking',view=errand.window;
      // Whole-window work frames the window; anything else frames the control.
      show(scan,Boolean(view&&looking&&age<1.5));
      if(view){
        scan.style.width=view.width+'px';scan.style.height=view.height+'px';scan.style.transform=`translate(${view.x}px,${view.y}px)`;
        line.style.transform=`translateY(${Math.min(1,age/1.1)*(view.height-64)}px)`;
      }
      const grow=8+26*(1-Math.min(1,burst(Math.min(1,age/.45))))-(hit?6*Math.exp(-sinceHit*9):0)+(miss?3*Math.sin(age*40)*Math.exp(-age*4):0);
      const w=errand.width+2*grow,h=errand.height+2*grow;
      show(spot,step.precise&&!looking);
      spot.className=`spot${spot.classList.contains('on')?' on':''}${miss?' miss':hit?' hit':''}`;
      spot.style.width=w+'px';spot.style.height=h+'px';spot.style.transform=`translate(${errand.x-grow}px,${errand.y-grow}px)`;
      show(ring,hit&&!looking&&step.precise);
      ring.style.transform=`translate(${errand.x+errand.width/2}px,${errand.y+errand.height/2}px)`;
      rings.forEach((node,i)=>{const t=Math.max(0,sinceHit-i*.12)/.55,size=18+110*burst(Math.min(1,t))*(1-.25*i);node.style.width=node.style.height=size+'px';node.style.opacity=String(Math.max(0,1-t));});
      const text=asking?`${label}?`:miss?'Hmm…':label;
      if(tag.textContent!==text)tag.textContent=text;
      tag.className=`tag${tag.classList.contains('on')?' on':''}${miss?' miss':hit?' hit':''}`;
      show(tag,drive.clock<1||asking||age<2.4);
      // Above the control, or the window's top edge for whole-window work.
      const box=looking&&view?{x:view.x+view.width/2-40,y:view.y+6,width:80,height:0}:errand;
      const above=box.y-46>0;
      // On the far side of it from her.
      const x=looking?box.x:facing>0?box.x+Math.max(box.width-24,TOUCH_INSET+34):box.x+Math.min(24,box.width-TOUCH_INSET-34)-tag.offsetWidth;
      tag.style.transform=`translate(${Math.max(8,x)}px,${above?box.y-44:box.y+box.height+16}px) scale(${.6+.4*burst(Math.min(1,age/.4))})`;
    },
    dispose(){root.remove();},
  };
}
