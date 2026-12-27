import { DRIVE_LIBRARY } from './motionLibrary.mjs';
import type { NativeOverlayLease } from './nativeOverlay.js';
import type { Feeling } from './space.js';
import type { AvatarSurface } from './surface.js';

export type WindowKind='drag'|'carry'|'resize'|'undo';
/** What she does with the person's windows, by the names an agent uses. */
export const WINDOW_ACTS:Record<string,{kind:WindowKind;label:string}>={
  'move-window':{kind:'drag',label:'Moving a window'},
  'carry-window':{kind:'carry',label:'Carrying a window'},
  'resize-window':{kind:'resize',label:'Resizing a window'},
  'put-window-back':{kind:'undo',label:'Putting the window back'},
};
/** About how long one takes, in seconds: getting there, and the motion. */
export const ACT_SECONDS=6;

/**
 * When she plays with a window just for fun: seldom, more often when lively or bored, never when
 * she is low. She puts it back a little later. Native code has the last word on whether the person
 * is busy, and on which window.
 */
export function createWindowPlay(random=Math.random){
  let next:number|null=null,back:number|null=null,forget=0;
  const every=({energy,boredom}:Feeling)=>60*(26-20*energy)*(1-.4*boredom);
  const later=(now:number,feel:Feeling)=>{next=now+every(feel)*(.6+.8*random());};
  return {
    /** What to try now, best first. `feel` is null while she is not free to. */
    step(now:number,feel:Feeling|null):WindowKind[]{
      if(!feel||feel.energy<=0)return [];
      if(back!==null){
        if(now<back)return [];
        if(now<forget){back=now+20;return ['undo'];}
        back=null;
      }
      if(next===null){later(now,feel);return [];}
      if(now<next)return [];
      later(now,feel);
      if(feel.valence<-.2)return [];
      const kinds:WindowKind[]=['drag','carry','resize'];
      for(let i=kinds.length-1;i>0;i--){const j=Math.floor(random()*(i+1));[kinds[i],kinds[j]]=[kinds[j],kinds[i]];}
      return kinds;
    },
    /** She did one, or found nothing she could do. */
    did(kind:WindowKind|null,now:number){
      if(kind==='undo')back=null;
      else if(kind){back=now+15+45*random();forget=back+600;}
      else if(back===null&&next!==null)next=Math.min(next,now+90+60*random());
    },
    /** The person had her do something with a window. That one stays, and she lets it be for a while. */
    asked(){next=back=null;},
  };
}

type Box={x:number;y:number;width:number;height:number};
/** The window now, where it ends up and the display's work area, in this page's pixels. `panel` is the overlay's own place. */
export interface LayoutFrame extends Box{to:Box;work:Box;panel?:{x:number;y:number};corner?:'bottom-right';done:boolean}
/** Seconds the native side takes, and the part of a motion in which her grip holds (motionLibrary.mjs). */
const TRAVEL=1.25,HELD=[.39,.79],LETS_GO=.76;
const clamp=(v:number,lo:number,hi:number)=>Math.max(lo,Math.min(hi,v));
/** Where she takes hold. `tall` is her height: she stays on the display, so along a title bar her hand does too. */
export function contact(r:Pick<LayoutFrame,'to'|'work'|'corner'>&Box,kind:string,tall:number){
  if(kind==='carry')return {x:r.x+r.width/2,y:r.y+r.height};
  if(kind==='resize'&&r.corner==='bottom-right')return {x:r.x+r.width-4,y:r.y+r.height-4};
  if(kind==='resize')return {x:r.x+4,y:r.y+4};
  const width=Math.min(r.width,r.to.width),inside=r.work.x+.56*tall-Math.min(r.x,r.to.x);
  return {x:r.x+clamp(inside,Math.min(100,width*.33),width*.7),y:r.y+16};
}

/** The change without a performance. */
export async function slideLayout(owner:Pick<NativeOverlayLease,'layoutFrame'>,id:string,valid:()=>boolean){
  while(valid()){
    if((await owner.layoutFrame(id,true)).done)return;
    await new Promise<void>(resolve=>requestAnimationFrame(()=>resolve()));
  }
  throw Error('Window action interrupted before completion.');
}

// Native code owns the selected window, destination and clock. The only
// coordinates the presentation can change directly are its own overlay's.
export async function performLayout(owner:NativeOverlayLease,actor:AvatarSurface,id:string,valid:()=>boolean){
  const action=id.split('-')[1],kind=action==='undo'?'drag':action,both=kind==='carry';
  const name='drive-'+kind+(Math.random()<.5?'-skip':'');
  const motion=DRIVE_LIBRARY.find(m=>m.name===name);
  if(!motion)throw Error('Window motion unavailable.');
  const duration=Number(motion.duration)*1000;
  let began=0,started=0,gripped=false;
  const end=performance.now()+6500;
  try{
    while(valid()&&performance.now()<end){
      await new Promise<void>(resolve=>requestAnimationFrame(()=>resolve()));
      if(!valid())break;
      const progress=started?actor.motionTime(motion.name)*1000/duration:0;
      if(gripped&&(progress<HELD[0]-.02||progress>HELD[1]))break;
      const r=await owner.layoutFrame(id,gripped);
      if(!valid())break;
      if(!r||![r,r.to,r.work].every(b=>b&&[b.x,b.y,b.width,b.height].every(Number.isFinite)))throw Error('Window location unavailable.');
      const g=actor.geometry();
      if(!g||!g.tall||!g.nearness||g.centreX==null||g.centreY==null)throw Error('Avatar position unavailable.');
      const h=g.tall*g.nearness,p=contact(r,kind,h);
      const inX=(x:number)=>clamp(x,r.work.x+.3*h,r.work.x+r.work.width-.3*h),inY=(y:number)=>clamp(y,r.work.y+.52*h,r.work.y+r.work.height-.5*h);
      const now=performance.now();
      if(!began)began=now;
      const dx=inX(p.x-(both?0:.26*h))-g.centreX,dy=inY(p.y+(both?.51:.18)*h)-g.centreY;
      const k=Math.min(1,.055+(now-began)/680);
      if(!started && now-began>560 && Math.hypot(dx,dy)<8){
        actor.setPlacement(0);
        actor.playMotion({motion});
        started=now;
      }
      const left=actor.handContact('left'),right=actor.handContact('right');
      const holding=progress>=HELD[0] && left && (!both||right);
      const errorX=holding?p.x-(both?(left.x+right!.x)/2:left.x):dx;
      const errorY=holding?p.y-(both?(left.y+right!.y)/2:left.y):dy;
      const mx=(inX(g.centreX+errorX)-g.centreX)*k,my=(inY(g.centreY+errorY)-g.centreY)*k;
      if(Math.abs(mx)>.4||Math.abs(my)>.4)await owner.moveBy(mx,my);
      if(!valid())break;
      actor.setErrand({x:p.x-mx-1,y:p.y-my-1,width:2,height:2,window:{x:r.x-mx,y:r.y-my,width:r.width,height:r.height}},
        r.panel&&{x:r.panel.x+mx,y:r.panel.y+my});
      if(holding&&Math.hypot(errorX,errorY)<8 && (!both||Math.abs(left.y-right!.y)<14))gripped=true;
      if(r.done){
        // Keep both targets fixed until the fingers start to release.
        while(valid() && actor.motionTime(motion.name)*1000/duration<LETS_GO && actor.motionTime(motion.name)>0 && performance.now()<end)
          await new Promise<void>(resolve=>requestAnimationFrame(()=>resolve()));
        return;
      }
      // Too late to be done before she lets go: leave the window where it is.
      if(started&&!gripped&&(progress>HELD[1]-.02-TRAVEL*1000/duration || now-started>duration*.75))break;
    }
    throw Error('Window action interrupted before completion.');
  } finally {actor.setErrand(null);}
}
