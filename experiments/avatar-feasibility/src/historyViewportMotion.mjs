/** Interruptible vertical viewport motion; chronology and scroll ownership stay in the view.
 * @param {{now:()=>number,schedule:(fn:()=>void)=>number,cancel:(id:number)=>void,changed:(value:{top:number,height:number})=>void}} clock */
export function createHistoryViewportMotion(clock){
 /** @type {{top:number,height:number}|undefined} */ let current;
 /** @type {{top:number,height:number}|undefined} */ let target;
 /** @type {{top:number,height:number}|undefined} */ let origin;
 let start=0,frame=0,disposed=false;
 const cancel=()=>{if(frame)clock.cancel(frame);frame=0;};
 function tick(){
  frame=0;if(disposed||!origin||!target)return;
  const t=Math.min(1,Math.max(0,(clock.now()-start)/220)),ease=1-Math.pow(1-t,3);
  current={top:origin.top+(target.top-origin.top)*ease,height:origin.height+(target.height-origin.height)*ease};
  clock.changed(current);if(t<1)frame=clock.schedule(tick);
 }
 return{
  /** @param {{top:number,height:number}} next @param {boolean} animate */
  set(next,animate){
   if(disposed)return;
   if(target&&Math.abs(target.top-next.top)<.01&&Math.abs(target.height-next.height)<.01&&(animate||!frame))return;
   cancel();target={...next};
   if(!current||!animate){current={...next};origin=undefined;clock.changed(current);return;}
   origin={...current};start=clock.now();clock.changed(current);frame=clock.schedule(tick);
  },
  reset(){cancel();current=target=origin=undefined;},
  dispose(){disposed=true;cancel();},
 };
}
