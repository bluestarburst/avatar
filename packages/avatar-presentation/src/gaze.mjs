/** Smooth hover-driven glances; no activity-state inference. */
/** @param {number} elapsed @param {boolean} reducedMotion @param {{start:number;until:number}|undefined} [attention] */
export function gazeWeight(elapsed,reducedMotion=false,attention){
 if(reducedMotion||!Number.isFinite(elapsed)||elapsed<0||!attention||elapsed<attention.start||elapsed>=attention.until)return 0;
 /** @param {number} x */
 const smooth=x=>x*x*(3-2*x);
 return smooth(Math.min(1,(elapsed-attention.start)/.25))*smooth(Math.min(1,(attention.until-elapsed)/.6));
}
/** Start over the avatar, retain attention near it, and release with a gentle fade. */
export function createHoverAttention(releaseDistance=160){
 let tracking=false;
 /** @type {{start:number;until:number}|undefined} */
 let attention;
 return {
  /** @param {{x:number;y:number}|null} point @param {{x:number;y:number;width:number;height:number}|undefined} hit @param {number} elapsed */
  update(point,hit,elapsed){
   const valid=point&&hit&&[point.x,point.y,hit.x,hit.y,hit.width,hit.height,elapsed].every(Number.isFinite)&&hit.width>0&&hit.height>0;
   const distance=valid?Math.hypot(Math.max(hit.x-point.x,0,point.x-hit.x-hit.width),Math.max(hit.y-point.y,0,point.y-hit.y-hit.height)):Infinity;
   if(!tracking&&distance===0){tracking=true;attention={start:elapsed,until:Infinity};}
   else if(tracking&&distance>releaseDistance){tracking=false;if(attention)attention.until=elapsed+.6;}
   if(!tracking&&attention&&elapsed>=attention.until)attention=undefined;
   return attention;
  },
  get tracking(){return tracking;},
  reset(){tracking=false;attention=undefined;},
 };
}
/** @param {number} x @param {number} y @param {{x:number;y:number;width:number;height:number}} rect */
export function cursorNDC(x,y,rect){
 if(![x,y,rect.x,rect.y,rect.width,rect.height].every(Number.isFinite)||rect.width<=0||rect.height<=0)return null;
 /** @param {number} v */
 const clamp=v=>Math.max(-24,Math.min(24,v));
 return {x:clamp((x-rect.x)/rect.width*2-1),y:clamp(1-(y-rect.y)/rect.height*2)};
}
