import * as THREE from 'three';
import type {VRM, VRMHumanBoneName} from '@pixiv/three-vrm';
import type {AnimationKind} from './retarget.js';
interface BakedBone {name:string;restWorld:number[];parentRestWorld:number[];rotations:number[];positions?:number[];}
interface BakedMotion {version:1;source:string;duration:number;rate:number;sourceHipsHeight:number;times:number[];bones:BakedBone[];}
const finite=(a:unknown,n:number):a is number[]=>Array.isArray(a)&&a.length===n&&a.every(v=>typeof v==='number'&&Number.isFinite(v)&&Math.abs(v)<10000);
const quaternion=(a:number[],offset=0)=>new THREE.Quaternion(-a[offset],-a[offset+1],a[offset+2],a[offset+3]).normalize();
/** The furthest a seated head sways from where it rests, in radians. She sits for minutes at a time,
 *  so an authored bob that reads as lively for one loop becomes a metronome at the edge of the eye. */
const SEATED_HEAD_SWAY=2*Math.PI/180;
const UPPER_LIMB=/^(head|neck|(left|right)(Shoulder|UpperArm|LowerArm|Hand|Thumb|Index|Middle|Ring|Little))/;
/** The pose a joint moves around: near-parallel quaternions average by summing. */
function centre(values:readonly number[]):THREE.Quaternion{
 const sum=[0,0,0,0];for(let i=0;i<values.length;i+=4){const sign=values[i]*values[0]+values[i+1]*values[1]+values[i+2]*values[2]+values[i+3]*values[3]<0?-1:1;for(let c=0;c<4;c++)sum[c]+=sign*values[i+c];}
 return new THREE.Quaternion(sum[0],sum[1],sum[2],sum[3]).normalize();
}
/** Calms a seated clip whose head swings about. The arms are calmed by the same share, because a hand
 *  resting on the head has to go where the head goes. */
function calmSeatedHead(rotations:ReadonlyMap<string,number[]>):void{
 const head=rotations.get('head');if(!head)return;
 const rest=centre(head),q=new THREE.Quaternion();let sway=0;
 for(let i=0;i<head.length;i+=4)sway=Math.max(sway,rest.angleTo(q.fromArray(head,i)));
 if(sway<=SEATED_HEAD_SWAY)return;
 const share=SEATED_HEAD_SWAY/sway;
 for(const [name,values] of rotations){if(!UPPER_LIMB.test(name))continue;
  const middle=centre(values);for(let i=0;i<values.length;i+=4)middle.clone().slerp(q.fromArray(values,i),share).toArray(values,i);
 }
}
/** Private, local Unity-evaluated humanoid motion. No muscle-as-Euler approximation. */
export function retargetBakedMotion(bytes:ArrayBuffer,vrm:VRM,kind:AnimationKind):THREE.AnimationClip {
 const m=JSON.parse(new TextDecoder().decode(bytes)) as BakedMotion;
 if(m.version!==1||typeof m.source!=='string'||m.source.length>160||!Number.isFinite(m.duration)||m.duration<=0||m.duration>120||!Number.isFinite(m.sourceHipsHeight)||m.sourceHipsHeight<=.01||!Array.isArray(m.times)||m.times.length<2||m.times.length>4000||!finite(m.times,m.times.length)||m.times[0]!==0||Math.abs(m.times.at(-1)!-m.duration)>.001||m.times.some((v,i)=>i>0&&v<=m.times[i-1])||!Array.isArray(m.bones)||m.bones.length>60)throw new Error('Invalid evaluated humanoid motion.');
 const facesBack=vrm.meta.metaVersion==='0';
 const tracks:THREE.KeyframeTrack[]=[];const seen=new Set<string>();const rotations=new Map<string,number[]>(),nodes=new Map<string,THREE.Object3D>();
 for(const bone of m.bones){
  if(typeof bone.name!=='string'||seen.has(bone.name)||!finite(bone.restWorld,4)||!finite(bone.parentRestWorld,4)||!finite(bone.rotations,m.times.length*4))throw new Error('Invalid evaluated bone track.');seen.add(bone.name);
  // Unity's three thumb segments use a different first/second name from VRM.
  const name=bone.name.replace(/Thumb(Proximal|Intermediate)$/,(_,segment)=>segment==='Proximal'?'ThumbMetacarpal':'ThumbProximal') as VRMHumanBoneName;
  const node=vrm.humanoid.getNormalizedBoneNode(name);if(!node)continue;
  const parent=quaternion(bone.parentRestWorld),inverse=quaternion(bone.restWorld).invert();const values:number[]=[];let previous:THREE.Quaternion|undefined;
  for(let i=0;i<m.times.length;i++){
   const length=Math.hypot(...bone.rotations.slice(i*4,i*4+4));if(length<.5||length>2)throw new Error('Invalid evaluated bone quaternion.');
   const q=parent.clone().multiply(quaternion(bone.rotations,i*4)).multiply(inverse).normalize();
   // Converted above for VRM 0, which faces −Z. VRM 1 is the same pose turned half round.
   if(!facesBack){q.x=-q.x;q.z=-q.z;}
   if(previous&&previous.dot(q)<0){q.x=-q.x;q.y=-q.y;q.z=-q.z;q.w=-q.w;}q.toArray(values,i*4);previous=q;
  }
  rotations.set(name,values);nodes.set(name,node);
  if(name==='hips'&&bone.positions){
   if(!finite(bone.positions,m.times.length*3))throw new Error('Invalid evaluated body position.');
   const scale=(vrm.humanoid.normalizedRestPose.hips?.position?.[1]??node.position.y)/m.sourceHipsHeight;// Desktop seats own root placement. Retain the authored starting offset, then pin translation.
   const attached=kind.startsWith('sitting')||kind.startsWith('lying');
   const positions=bone.positions.map((v,i)=>{const coordinate=attached?bone.positions![i%3]:v;return (i%3===2?-1:1)*(i%3===1||facesBack?1:-1)*coordinate*scale;});
   tracks.push(new THREE.VectorKeyframeTrack(node.uuid+'.position',m.times,positions));
  }
 }
 if(kind.startsWith('sitting'))calmSeatedHead(rotations);
 for(const [name,values] of rotations)tracks.push(new THREE.QuaternionKeyframeTrack(nodes.get(name)!.uuid+'.quaternion',m.times,values));
 if(!seen.has('hips')||tracks.length<15)throw new Error('Evaluated motion has no usable humanoid rig.');
 return new THREE.AnimationClip('unity-'+m.source+'-'+kind,m.duration,tracks);
}
