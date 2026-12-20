/** @typedef {{x:number,y:number,width:number,height:number}} Rect */
/** Fit a popup into the visible part of its scene; long pages scroll internally.
 * @param {{x:number,y:number}} point @param {Rect} scene
 * @param {{width:number,height:number}} size @returns {Rect|null} */
export function settingsLayout(point,scene,size) {
  if(![point.x,point.y,scene.x,scene.y,scene.width,scene.height,size.width,size.height].every(Number.isFinite)||scene.width<=0||scene.height<=0)return null;
  const inset=Math.min(8,scene.width/4,scene.height/4);
  const left=scene.x+inset,top=scene.y+inset,right=scene.x+scene.width-inset,bottom=scene.y+scene.height-inset;
  const width=Math.min(Math.max(1,size.width),right-left),height=Math.min(Math.max(1,size.height),bottom-top);
  const x=point.x+width>right?point.x-width:point.x,y=point.y+height>bottom?point.y-height:point.y;
  return {x:Math.max(left,Math.min(right-width,x)),y:Math.max(top,Math.min(bottom-height,y)),width,height};
}

/** Fit an overlay into a head-safe region; long panels scroll within the chosen region.
 * @param {{x:number,y:number}} point @param {Rect} scene
 * @param {{width:number,height:number}} size @param {Rect|undefined} head @param {number} gap */
export function headPanelLayout(point,scene,size,head,gap=48){
  if(!head){const box=settingsLayout(point,scene,size);return box?{...box,maxHeight:box.height}:null;}
  if(![point.x,point.y,scene.x,scene.y,scene.width,scene.height,size.width,size.height,head.x,head.y,head.width,head.height,gap].every(Number.isFinite)||scene.width<=0||scene.height<=0)return null;
  const pad=Math.min(8,scene.width/4,scene.height/4),safe={x:scene.x+pad,y:scene.y+pad,width:scene.width-2*pad,height:scene.height-2*pad};
  const right=safe.x+safe.width,bottom=safe.y+safe.height;
  const left=Math.max(safe.x,Math.min(right,head.x-gap)),headRight=Math.max(safe.x,Math.min(right,head.x+head.width+gap));
  const top=Math.max(safe.y,Math.min(bottom,head.y-gap)),headBottom=Math.max(safe.y,Math.min(bottom,head.y+head.height+gap));
  let areas=[{...safe,width:left-safe.x},{...safe,x:headRight,width:right-headRight},{...safe,height:top-safe.y},{...safe,y:headBottom,height:bottom-headBottom}].filter(area=>area.width>0&&area.height>0);
  const desiredWidth=Math.min(size.width,safe.width),minimumHeight=Math.min(size.height,3*gap,safe.height);
  const readable=areas.filter(area=>area.width>=desiredWidth&&area.height>=minimumHeight);
  if(readable.length)areas=readable;else{const tall=areas.filter(area=>area.height>=minimumHeight);if(tall.length)areas=tall;}
  if(!areas.length)areas=[safe];
  return areas.map(area=>{
    const width=Math.min(desiredWidth,area.width),height=Math.min(size.height,area.height);
    const x=Math.max(area.x,Math.min(point.x,area.x+area.width-width)),y=Math.max(area.y,Math.min(point.y,area.y+area.height-height));
    return {x,y,width,height,maxHeight:area.y+area.height-y,score:Math.hypot(x-point.x,y-point.y)+2*(desiredWidth-width)};
  }).sort((a,b)=>a.score-b.score)[0];
}
