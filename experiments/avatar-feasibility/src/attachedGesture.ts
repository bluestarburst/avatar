import * as THREE from 'three';
/** Split an expressive gesture from the bones that keep an attached pose supported. */
export function maskGestureClip(clip:THREE.AnimationClip,bindings:ReadonlySet<string>,body:boolean){
  const tracks=clip.tracks.filter(track=>bindings.has(track.name.slice(0,track.name.lastIndexOf('.')))===body).map(track=>track.clone());
  return new THREE.AnimationClip(clip.name+(body?'-gesture-body':'-gesture-overlay'),clip.duration,tracks);
}
/** Local mixer layers only. The original pose keeps its phase during and after a gesture. */
export function createAttachedGesture(mixer:THREE.AnimationMixer,bindings:ReadonlySet<string>|((pose:THREE.AnimationClip)=>ReadonlySet<string>),fade=.35,adaptWave?:(pose:THREE.AnimationAction,wave:THREE.AnimationClip,phase:number)=>THREE.AnimationClip){
  let sourceWave:THREE.AnimationClip|undefined,overlayClip:THREE.AnimationClip|undefined,overlay:THREE.AnimationAction|undefined;
  const retiring:Array<{clip:THREE.AnimationClip;action:THREE.AnimationAction;until:number}>=[];
  let bodyClip:THREE.AnimationClip|undefined,body:THREE.AnimationAction|undefined,base:THREE.AnimationAction|undefined,playing=false;
  function clearBody(){if(body)body.stop();if(bodyClip)mixer.uncacheAction(bodyClip);body=undefined;bodyClip=undefined;base=undefined;}
  function collectRetired(all=false){for(let i=retiring.length-1;i>=0;i--){const item=retiring[i];if(all||mixer.time>=item.until){item.action.stop();mixer.uncacheAction(item.clip);retiring.splice(i,1);}}}
  function clearWave(){if(overlay)overlay.stop();if(overlayClip)mixer.uncacheAction(overlayClip);overlay=undefined;overlayClip=undefined;sourceWave=undefined;collectRetired(true);}
  return {
    get playing(){return playing;},
    get pose(){return playing?base?.getClip():undefined;},
    start(pose:THREE.AnimationAction,wave:THREE.AnimationAction){
      // Repeat presses restart the arms while the currently protected body keeps playing.
      const original=playing&&base?base:pose;
      const protectedBindings=typeof bindings==='function'?bindings(original.getClip()):bindings;
      const nextBody=maskGestureClip(original.getClip(),protectedBindings,true),nextWave=adaptWave?adaptWave(original,wave.getClip(),playing&&body?body.time:original.time):maskGestureClip(wave.getClip(),protectedBindings,false);
      if(!nextBody.tracks.length||!nextWave.tracks.length)throw new Error('This waving clip has no compatible attached gesture.');
      const repeat=playing;
      collectRetired();const outgoing=repeat&&adaptWave?overlay:undefined;
      if(adaptWave||sourceWave!==wave.getClip()){
        if(outgoing&&overlayClip)retiring.push({clip:overlayClip,action:outgoing,until:mixer.time+fade});else clearWave();
        sourceWave=wave.getClip();overlayClip=nextWave;overlay=mixer.clipAction(overlayClip);overlay.setLoop(THREE.LoopOnce,1);overlay.clampWhenFinished=true;
      }
      if(base!==original||!body){clearBody();base=original;bodyClip=nextBody;body=mixer.clipAction(bodyClip);body.reset().setEffectiveWeight(1).setEffectiveTimeScale(1).play();body.time=original.time;body.fadeIn(fade);}
      else body.stopFading().setEffectiveWeight(1).play();
      overlay!.reset().setEffectiveWeight(1).setEffectiveTimeScale(1).play();
      if(outgoing)overlay!.crossFadeFrom(outgoing,fade,false);else if(!repeat)overlay!.crossFadeFrom(pose,fade,false);
      playing=true;return overlay!;
    },
    finish(next:THREE.AnimationAction){
      if(!playing)return undefined;
      collectRetired();
      const time=base===next?body?.time:undefined;
      body?.fadeOut(fade);playing=false;return time;
    },
    cancel(){if(playing)body?.fadeOut(fade);playing=false;},
    invalidate(clip:THREE.AnimationClip){
      const changed=sourceWave===clip||base?.getClip()===clip;
      if(changed){playing=false;clearBody();clearWave();}
      return changed;
    },
    dispose(){playing=false;clearBody();clearWave();},
  };
}
