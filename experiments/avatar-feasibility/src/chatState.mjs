/** @param {{now:()=>number,schedule:(callback:()=>void,delay:number)=>unknown,cancel:(timer:unknown)=>void,changed:(visible:boolean)=>void}} clock */
export function createSpeechVisibility(clock) {
  let deadline=0, disposed=false, visible=false;
  /** @type {unknown} */ let timer;
  function refresh() {
    if(disposed)return;
    if(timer!==undefined)clock.cancel(timer);
    const next=deadline>clock.now();
    if(next!==visible){visible=next;clock.changed(visible);}
    timer=next?clock.schedule(refresh,Math.max(1,deadline-clock.now())):undefined;
  }
  return {
    message(){deadline=clock.now()+30_000;refresh();},
    hover(){deadline=Math.max(deadline,clock.now()+5_000);refresh();},
    clear(){deadline=0;refresh();},
    get visible(){return visible;},
    dispose(){disposed=true;if(timer!==undefined)clock.cancel(timer);},
  };
}

/** @param {{schedule:(callback:()=>void,delay:number)=>unknown,cancel:(timer:unknown)=>void,close:()=>void}} clock */
export function createAwayClose(clock) {
  let opened=false,far=false,disposed=false;
  /** @type {unknown} */ let timer;
  function refresh(){
    if(disposed)return;
    if(!opened||!far){if(timer!==undefined)clock.cancel(timer);timer=undefined;return;}
    if(timer===undefined)timer=clock.schedule(()=>{timer=undefined;if(opened&&far&&!disposed){opened=false;clock.close();}},3_000);
  }
  return {
    opened(/** @type {boolean} */ value){opened=value;refresh();},
    far(/** @type {boolean} */ value){far=value;refresh();},
    dispose(){disposed=true;if(timer!==undefined)clock.cancel(timer);},
  };
}

/** @param {number} current @param {number} deltaPixels */
export function scaleAfterWheel(current,deltaPixels){
  if(!Number.isFinite(deltaPixels))return current;
  return Math.max(.1,Math.min(3,current*Math.exp(-Math.max(-300,Math.min(300,deltaPixels))*.002)));
}

/** Local display preference; unavailable storage must not prevent rendering.
 * @param {()=>Pick<Storage,'getItem'|'setItem'>} [storage]
 */
export function createAvatarScalePreference(storage=()=>window.localStorage){
  return createScalePreference(storage,'assistant.avatar.model-scale.v1',.3,.1);
}

/** Seed the former coupled UI size once, then retain an independent preference.
 * @param {()=>Pick<Storage,'getItem'|'setItem'>} [storage]
 */
export function createAvatarUiScalePreference(storage=()=>window.localStorage){
  return createScalePreference(storage,'assistant.avatar.ui-scale.v1',Math.max(1,createAvatarScalePreference(storage).current),.5,true);
}

/** @param {()=>Pick<Storage,'getItem'|'setItem'>} storage @param {string} key
 * @param {number} initial @param {number} minimum @param {boolean} [persistInitial]
 */
function createScalePreference(storage,key,initial,minimum,persistInitial=false){
  let current=initial;
  try {
    const raw=storage().getItem(key),saved=Number(raw);
    if(Number.isFinite(saved)&&saved>=minimum&&saved<=3)current=saved;
    else if(raw===null&&persistInitial)storage().setItem(key,String(current));
  } catch {}
  return {
    get current(){return current;},
    save(){try {storage().setItem(key,String(current));} catch {}},
    wheel(/** @type {number} */ deltaPixels, persist=true){
      const next=Math.max(minimum,scaleAfterWheel(current,deltaPixels));
      if(next!==current){current=next;if(persist)this.save();}
      return current;
    },
  };
}

/** Independent logical offsets from the avatar's automatic UI anchors.
 * @param {()=>Pick<Storage,'getItem'|'setItem'>} [storage]
 */
export function createAvatarUiPositionPreference(storage=()=>window.localStorage){
  const key='assistant.avatar.ui-position.v1';
  /** @type {Record<'composer'|'messages'|'setup'|'call',{x:number,y:number,side?:'left'|'right'}>} */
  const positions={composer:{x:0,y:0},messages:{x:0,y:0},setup:{x:0,y:0},call:{x:0,y:0}};
  const kinds=/** @type {Array<keyof typeof positions>} */ (['composer','messages','setup','call']);
  const dirty=new Set();
  try {
    const saved=JSON.parse(storage().getItem(key)??'null');
    for(const kind of kinds){
      const value=saved?.[kind];
      if(value&&typeof value.x==='number'&&typeof value.y==='number'&&Number.isFinite(value.x)&&Number.isFinite(value.y)&&Math.abs(value.x)<=4096&&Math.abs(value.y)<=4096)positions[kind]={x:value.x,y:value.y,...(kind==='messages'&&(value.side==='left'||value.side==='right')?{side:value.side}:{})};
    }
  }catch{}
  return {
    get(/** @type {keyof typeof positions} */ kind){return {...positions[kind]};},
    set(/** @type {keyof typeof positions} */ kind,/** @type {{x:number;y:number;side?:'left'|'right'}} */ value){
      if(Number.isFinite(value.x)&&Number.isFinite(value.y)){positions[kind]={...positions[kind],...(kind==='messages'&&(value.side==='left'||value.side==='right')?{side:value.side}:{}),x:Math.max(-4096,Math.min(4096,value.x)),y:Math.max(-4096,Math.min(4096,value.y))};dirty.add(kind);}
    },
    save(){try{
      let latest;try{latest=JSON.parse(storage().getItem(key)??'null');}catch{};
      for(const kind of kinds){const value=latest?.[kind];if(!dirty.has(kind)&&value&&typeof value.x==='number'&&typeof value.y==='number'&&Number.isFinite(value.x)&&Number.isFinite(value.y)&&Math.abs(value.x)<=4096&&Math.abs(value.y)<=4096)positions[kind]={x:value.x,y:value.y,...(kind==='messages'&&(value.side==='left'||value.side==='right')?{side:value.side}:{})};}
      storage().setItem(key,JSON.stringify(positions));dirty.clear();
    }catch{}},
  };
}

/** Screen-visible content coordinates, supplied by the owning native panel.
 * @param {{x:number,y:number,width:number,height:number}} hit
 * @param {{x:number,y:number,width:number,height:number}} viewport
 * @param {number} bubbleHeight
 * @param {'left'|'right'} previousSide
 * @param {number|undefined} [fixedWidth]
 * @param {{x:number,y:number,width:number,height:number}|undefined} [head]
 * @param {number} [edgeOffset]
 */
export function speechLayout(hit,viewport,bubbleHeight,previousSide='right',fixedWidth=undefined,head=undefined,edgeOffset=0) {
  const anchor=head??hit;
  // Preserve the 28px blur gutter, but bring the visible message edge from
  // 40px (12px spacing + gutter) to 10px. Only transparent gutter overlaps hit.
  const pad=Math.min(10,Math.max(0,(Math.min(viewport.width,viewport.height)-1)/2)),gap=-18;
  const readableWidth=Math.min(240,Math.max(1,viewport.width-2*pad));
  const leftEnd=Math.min(viewport.x+viewport.width-pad,anchor.x-gap);
  const rightStart=Math.max(viewport.x+pad,anchor.x+anchor.width+gap);
  const leftSpace=Math.max(0,leftEnd-(viewport.x+pad)-Math.max(0,edgeOffset));
  const rightSpace=Math.max(0,viewport.x+viewport.width-pad-rightStart-Math.max(0,edgeOffset));
  let side=previousSide;
  const preferred=side==='right'?rightSpace:leftSpace,other=side==='right'?leftSpace:rightSpace;
  if((preferred<(fixedWidth??readableWidth)&&other>preferred+8)||(fixedWidth===undefined&&Math.min(450,other)>Math.min(450,preferred)+64))side=side==='right'?'left':'right';
  const available=side==='right'?rightSpace:leftSpace;
  // Keep visible messages beside the avatar; transparent blur gutters may overlap hit.
  const above=Boolean(head);
  const candidateWidth=Math.min(450,available,fixedWidth??Infinity);
  const width=candidateWidth>56?candidateWidth:0; // Both blur gutters must leave room for content.
  const desiredX=side==='right'?rightStart:leftEnd-width;
  const x=Math.max(viewport.x+pad,Math.min(desiredX,viewport.x+viewport.width-pad-width));
  // Raise the quarter-height anchor by 30% of settled avatar height.
  const height=Math.min(bubbleHeight,Math.max(0,viewport.height-2*pad));
  // Head placement selects the anchor, never the amount of usable screen space.
  // A clipped head keeps a full viewport beside it, extending down from the safe top.
  const bottom=Math.min(Math.max(anchor.y+anchor.height,head?viewport.y+pad+height:-Infinity),viewport.y+viewport.height-pad);
  const y=Math.max(viewport.y+pad,head?bottom-height:hit.y+hit.height*(.25-.30));
  return {side,above,x,y,width,availableWidth:available,maxHeight:Math.max(0,bottom-y)};
}


/** Freeze local bubble anchor after physical placement settles; idle rig motion is ignored.
 * @param {()=>number} [now]
 */
export function createSettledSpeechLayout(now=()=>performance.now()){
  /** @type {{hit:{x:number,y:number,width:number,height:number},head?:{x:number,y:number,width:number,height:number},width:number}|undefined} */ let anchor;
  let key='',changedAt=0,pending=true;
  /** @param {{x:number,y:number,width:number,height:number}} hit
   * @param {{x:number,y:number,width:number,height:number}} viewport
   * @param {number} height
   * @param {'left'|'right'} side
   * @param {{key:string,ready:boolean,moving?:boolean,edgeOffset?:number,head?:{x:number,y:number,width:number,height:number}}} [context] */
  return (hit,viewport,height,side='right',context={key:'',ready:true})=>{
    const nextKey=`${viewport.x}:${viewport.width}:${context.key}`;
    if(nextKey!==key){key=nextKey;changedAt=now();pending=true;}
    if(!context.ready){changedAt=now();pending=true;}
    if(!pending&&anchor?.head&&context.head&&Math.hypot(anchor.head.x-context.head.x,anchor.head.y-context.head.y)>Math.max(24,anchor.head.width*.75)){changedAt=now();pending=true;}
    const settling=pending&&(!context.ready||(Boolean(anchor)&&now()-changedAt<220));
    if(!settling){
      if(!anchor||pending){
        const measured=speechLayout(hit,viewport,height,side,undefined,context.head,context.edgeOffset);
        anchor={hit:{...hit},head:context.head?{...context.head}:undefined,width:measured.width};pending=false;
      }
    }
    const held=anchor??{hit,width:0};
    const currentHead=context.head??held.head;
    const layout=speechLayout(held.hit,viewport,height,side,held.width,currentHead,context.edgeOffset);
    if(context.moving&&held.width>56){
      // Push a fixed-width chat back into the screen instead of rewrapping it during a drag.
      const pad=10,width=Math.min(held.width,Math.max(1,viewport.width-2*pad)),head=currentHead??held.hit;
      const x=layout.side==='right'?head.x+head.width-18:head.x+18-width;
      Object.assign(layout,{width,x:Math.max(viewport.x+pad,Math.min(x,viewport.x+viewport.width-pad-width))});
    }
    return {...layout,head:currentHead,settling};
  };
}


/** Show single-click feedback immediately; undo that preview if it becomes a double click.
 * Native confirmation or an explicit keyboard/AX action commits the preview.
 * @param {{single:()=>void|(()=>void),double:()=>void}} clock */
export function createAvatarClickIntent(clock){
  /** @type {void|(()=>void)} */ let undo;
  let disposed=false;
  return {
    single(){if(disposed)return;undo=clock.single();},
    double(){if(disposed)return;const restore=undo;undo=undefined;if(restore)restore();clock.double();},
    cancel(){undo=undefined;},
    dispose(){disposed=true;undo=undefined;},
  };
}

/** Keep a screen-clamped composer clear of the face, choosing the nearest valid side.
 * @param {{x:number,y:number,width:number,height:number}} box
 * @param {{x:number,y:number,width:number,height:number}} bounds
 * @param {{x:number,y:number,width:number,height:number}|undefined} head
 * @param {number} gap
 */
export function fitAvatarComposer(box,bounds,head,gap=48){
  const pad=Math.min(10,Math.max(0,(Math.min(bounds.width,bounds.height)-1)/2));
  const clamp=(/** @type {number} */ x,/** @type {number} */ y)=>({width:box.width,height:box.height,x:Math.max(bounds.x+pad,Math.min(x,bounds.x+bounds.width-pad-box.width)),y:Math.max(bounds.y+pad,Math.min(y,bounds.y+bounds.height-pad-box.height))});
  const wanted=clamp(box.x,box.y);if(!head)return wanted;
  const face={x:head.x-gap,y:head.y-gap,right:head.x+head.width+gap,bottom:head.y+head.height+gap};
  const overlap=(/** @type {typeof box} */ b)=>Math.max(0,Math.min(b.x+b.width,face.right)-Math.max(b.x,face.x))*Math.max(0,Math.min(b.y+b.height,face.bottom)-Math.max(b.y,face.y));
  if(!overlap(wanted))return wanted;
  return [clamp(face.x-box.width,wanted.y),clamp(face.right,wanted.y),clamp(wanted.x,face.y-box.height),clamp(wanted.x,face.bottom)]
    .sort((a,b)=>overlap(a)-overlap(b)||Math.hypot(a.x-wanted.x,a.y-wanted.y)-Math.hypot(b.x-wanted.x,b.y-wanted.y))[0];
}
