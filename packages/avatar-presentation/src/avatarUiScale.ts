import {fitAvatarComposer} from './chatState.mjs';
/** UI zoom has its own preference; renderer/native geometry stays in screen coordinates. */
export function avatarUiScale(root: HTMLElement): number {
  const owner=root.matches('.assistant-avatar-host')?root:root.querySelector<HTMLElement>('.assistant-avatar-host')??root;
  const value = Number(owner.dataset.uiScale ?? 1);
  const scale = Number.isFinite(value) ? Math.max(.5, Math.min(3, value)) : 1;
  const targets=[owner,root,root.closest<HTMLElement>('.avatar-extension')];
  if(root.ownerDocument.body.dataset.avatarOverlay==='true')targets.push(root.ownerDocument.body);
  for(const target of targets)if(target&&target.style.getPropertyValue('--avatar-ui-scale')!==String(scale))target.style.setProperty('--avatar-ui-scale',String(scale));
  return scale;
}

export function unscaleRect<T extends { x: number; y: number; width: number; height: number }>(rect: T, scale: number) {
  return { x: rect.x / scale, y: rect.y / scale, width: rect.width / scale, height: rect.height / scale };
}

/** Composite a wheel gesture at the committed line widths; reflow only on release. */
export function mountAvatarUiScalePreview(root:HTMLElement){
  const view=root.ownerDocument.defaultView!;
  type Saved={node:HTMLElement;scale:string;origin:string;translate:string;hint:string};
  const saved=new Map<HTMLElement,Saved>();
  let head:{x:number;y:number;width:number;height:number}|undefined;
  let bounds={x:0,y:0,width:view.innerWidth,height:view.innerHeight};
  const scene=(event:Event)=>{const value=(event as CustomEvent).detail?.viewport;if(value)bounds=value;head=(event as CustomEvent).detail?.head;};
  root.ownerDocument.addEventListener('avatar-scene-layout',scene);
  function finish(){
    for(const old of saved.values())Object.assign(old.node.style,{scale:old.scale,transformOrigin:old.origin,translate:old.translate,willChange:old.hint});
    saved.clear();delete root.dataset.uiScaling;
  }
  return {
    preview(scale:number){
      const committed=avatarUiScale(root),ratio=scale/committed;
      root.dataset.uiScaling='true';
      const nodes=Array.from(root.ownerDocument.querySelectorAll<HTMLElement>('[data-overlay-region],[data-speech-overflow]'))
        .filter(node=>!node.parentElement?.closest('[data-overlay-region]')&&!node.closest('[hidden]')&&(node.matches('[data-speech-overflow]')||!node.closest('[aria-hidden="true"]'))&&node.getClientRects().length);
      for(const node of nodes){
        if(!saved.has(node))saved.set(node,{node,scale:node.style.scale,origin:node.style.transformOrigin,translate:node.style.translate,hint:node.style.willChange});
        Object.assign(node.style,{scale:String(ratio),transformOrigin:'0 0',willChange:'transform',translate:'var(--avatar-ui-offset-x,0px) var(--avatar-ui-offset-y,0px)'});
        const rect=node.getBoundingClientRect();
        const fitted=fitAvatarComposer(rect,bounds,!node.matches('[data-speech],[data-speech-overflow]')?head:undefined,48);
        const x=fitted.x-rect.x,y=fitted.y-rect.y;
        node.style.translate=`calc(var(--avatar-ui-offset-x,0px) + ${x/committed}px) calc(var(--avatar-ui-offset-y,0px) + ${y/committed}px)`;
      }
    },
    finish,
    dispose(){finish();root.ownerDocument.removeEventListener('avatar-scene-layout',scene);},
  };
}
