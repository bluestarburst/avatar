import * as THREE from 'three';

export interface GestureNode {name:string;uuid:string;quaternion:THREE.Quaternion;parent:GestureNode|null}
type Side='left'|'right';
type Chain=Array<{names:string[];rest:THREE.Quaternion}>;
const armNames=['Shoulder','UpperArm','LowerArm','Hand','ThumbMetacarpal','ThumbProximal','ThumbDistal','IndexProximal','IndexIntermediate','IndexDistal','MiddleProximal','MiddleIntermediate','MiddleDistal','RingProximal','RingIntermediate','RingDistal','LittleProximal','LittleIntermediate','LittleDistal'];
const torsoNames=['hips','spine','chest','upperChest','neck','head','leftUpperLeg','rightUpperLeg','leftLowerLeg','rightLowerLeg','leftFoot','rightFoot','leftToes','rightToes'];
const binding=(track:THREE.KeyframeTrack)=>track.name.slice(0,track.name.lastIndexOf('.'));
const mirrored=(q:THREE.Quaternion)=>q.set(q.x,-q.y,-q.z,q.w);

/** Reuse the supplied wave on one free arm while keeping head and supporting arm in their authored pose. */
export function createAttachedWaveRig(getNode:(name:string)=>GestureNode|null){
  const hips=getNode('hips');
  const chain=(node:GestureNode|null):Chain=>{const result:Chain=[];for(let parent=node?.parent;parent&&parent!==hips?.parent;parent=parent.parent)result.unshift({names:[parent.name,parent.uuid],rest:parent.quaternion.clone()});return result;};
  const nodes=new Map<string,GestureNode>();for(const name of [...torsoNames,...(['left','right'] as const).flatMap(side=>armNames.map(part=>side+part))]){const node=getNode(name);if(node)nodes.set(name,node);}
  const chains={left:chain(nodes.get('leftUpperArm')??null),right:chain(nodes.get('rightUpperArm')??null)};
  const sideFor=(clip:THREE.AnimationClip):Side=>clip.name.includes('PET_SIT_06')?'left':'right';
  function bindings(clip:THREE.AnimationClip){const free=sideFor(clip);const names=[...torsoNames,...armNames.map(part=>(free==='left'?'right':'left')+part),'leftShoulder','rightShoulder'];return new Set(names.flatMap(name=>{const node=nodes.get(name);return node?[node.name,node.uuid]:[];}));}
  function adapt(pose:THREE.AnimationAction,wave:THREE.AnimationClip,phase:number){
    const side=sideFor(pose.getClip()),sourceSide:Side='right';
    const rotations=(clip:THREE.AnimationClip)=>new Map(clip.tracks.filter(t=>t.name.endsWith('.quaternion')).map(t=>[binding(t),t]));
    const sourceMap=rotations(wave),poseMap=rotations(pose.getClip());
    const interpolants=new Map<THREE.KeyframeTrack,THREE.QuaternionLinearInterpolant>();
    const sample=(map:Map<string,THREE.KeyframeTrack>,names:string[],time:number,rest:THREE.Quaternion)=>{const track=names.map(n=>map.get(n)).find(Boolean);if(!track)return rest.clone();let interpolation=interpolants.get(track);if(!interpolation){interpolation=new THREE.QuaternionLinearInterpolant(track.times,track.values,4);interpolants.set(track,interpolation);}return new THREE.Quaternion().fromArray(interpolation.evaluate(time));};
    const parentRotation=(path:Chain,map:Map<string,THREE.KeyframeTrack>,time:number)=>path.reduce((q,node)=>q.multiply(sample(map,node.names,time,node.rest)),new THREE.Quaternion());
    const tracks:THREE.KeyframeTrack[]=[];
    for(const part of armNames.slice(1)){
      const source=nodes.get(sourceSide+part),target=nodes.get(side+part);if(!source||!target)continue;
      const original=sourceMap.get(source.name)??sourceMap.get(source.uuid);if(!original||!original.name.endsWith('.quaternion'))continue;
      if(part==='UpperArm'){
        const times=Array.from({length:Math.ceil(wave.duration*30)+1},(_,i)=>Math.min(wave.duration,i/30));const values:number[]=[];
        for(const time of times){let desired=parentRotation(chains.right,sourceMap,time).multiply(sample(sourceMap,[source.name,source.uuid],time,source.quaternion));if(side==='left')desired=mirrored(desired);const poseTime=(phase+time)%pose.getClip().duration;const local=parentRotation(chains[side],poseMap,poseTime).invert().multiply(desired).normalize();values.push(...local.toArray());}
        tracks.push(new THREE.QuaternionKeyframeTrack(target.uuid+'.quaternion',times,values));
      }else{const copy=original.clone();copy.name=target.uuid+'.quaternion';if(side==='left')for(let i=0;i<copy.values.length;i+=4){copy.values[i+1]*=-1;copy.values[i+2]*=-1;}tracks.push(copy);}
    }
    if(!tracks.length)throw new Error('This waving clip has no compatible waving arm.');
    return new THREE.AnimationClip(wave.name+'-attached-'+side,wave.duration,tracks);
  }
  return {bindings,adapt};
}
