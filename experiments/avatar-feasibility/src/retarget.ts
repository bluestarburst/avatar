import * as THREE from 'three';
import { FBXLoader } from 'three/addons/loaders/FBXLoader.js';
import { VRMUtils, type VRM, type VRMHumanBoneName } from '@pixiv/three-vrm';
/** Clip slots the tray fills; movement and celebration slots are optional. */
export const TRAY_SLOTS=['idle','idle-alt','thinking','sitting','wave','fall','celebrate'] as const;
export type TraySlot=typeof TRAY_SLOTS[number];
export type AnimationKind=TraySlot|'sitting-alt'|'lying'|'lying-alt';
/** Name every track by the bone itself. The mixer blends clips only where they name a bone alike: clips that
 *  name it differently fight over it, and the one that ends leaves it in the T-pose. */
export function targetBones(clip:THREE.AnimationClip,root:THREE.Object3D):THREE.AnimationClip{
 for(const track of clip.tracks){
  const dot=track.name.lastIndexOf('.'),node=root.getObjectByName(track.name.slice(0,dot));
  if(node)track.name=node.uuid+track.name.slice(dot);
 }
 return clip;
}
/** VRM Animation files are binary glTF. */
export function isVRMA(bytes:ArrayBuffer):boolean{const head=new Uint8Array(bytes,0,Math.min(4,bytes.byteLength));return head.length===4&&head[0]===0x67&&head[1]===0x6c&&head[2]===0x54&&head[3]===0x46;}
/** Retarget a VRM Animation (.vrma) to this model, in place: hips keep only height. */
export async function retargetVRMA(bytes:ArrayBuffer,vrm:VRM,kind:AnimationKind):Promise<THREE.AnimationClip>{
 const [{GLTFLoader},{VRMAnimationLoaderPlugin,createVRMAnimationClip}]=await Promise.all([import('three/addons/loaders/GLTFLoader.js'),import('@pixiv/three-vrm-animation')]);
 const manager=new THREE.LoadingManager();manager.setURLModifier(url=>{if(url.startsWith('data:')||url.startsWith('blob:'))return url;throw new Error('Choose a self-contained VRMA animation.');});
 const loader=new GLTFLoader(manager);loader.register(parser=>new VRMAnimationLoaderPlugin(parser));
 const gltf=await loader.parseAsync(bytes,'');
 const animation=(gltf.userData.vrmAnimations as import('@pixiv/three-vrm-animation').VRMAnimation[]|undefined)?.[0];
 if(!animation)throw new Error('This file contains no VRM animation.');
 const clip=createVRMAnimationClip(animation,vrm);
 if(!(clip.duration>0)||clip.duration>300)throw new Error('No bounded humanoid animation clip found.');
 const hips=vrm.humanoid.getNormalizedBoneNode('hips')?.name;
 for(const track of clip.tracks)if(hips&&track.name===`${hips}.position`)for(let i=0;i<track.values.length;i+=3){track.values[i]=0;track.values[i+2]=0;}
 clip.name=`vrma-${kind}`;
 return clip;
}
const names:Record<string,string>={Hips:'hips',Spine:'spine',Spine1:'chest',Spine2:'upperChest',Neck:'neck',Head:'head',LeftShoulder:'leftShoulder',RightShoulder:'rightShoulder',LeftArm:'leftUpperArm',RightArm:'rightUpperArm',LeftForeArm:'leftLowerArm',RightForeArm:'rightLowerArm',LeftHand:'leftHand',RightHand:'rightHand',LeftUpLeg:'leftUpperLeg',RightUpLeg:'rightUpperLeg',LeftLeg:'leftLowerLeg',RightLeg:'rightLowerLeg',LeftFoot:'leftFoot',RightFoot:'rightFoot',LeftToeBase:'leftToes',RightToeBase:'rightToes'};
for(const side of ['Left','Right'])for(const finger of ['Thumb','Index','Middle','Ring','Pinky'])for(let segment=1;segment<=3;segment++){
 const prefix=side.toLowerCase()+(finger==='Pinky'?'Little':finger);
 names[`${side}Hand${finger}${segment}`]=prefix+(finger==='Thumb'?['Metacarpal','Proximal','Distal'][segment-1]:['Proximal','Intermediate','Distal'][segment-1]);
}
/** Convert authored humanoid rotations from source rest-world space to VRM normalized bones.
 * Follows the three-vrm documented rest-space convention; no model upload or source mutation.
 */
export function retargetFBX(bytes:ArrayBuffer,vrm:VRM,kind:AnimationKind):THREE.AnimationClip {
 const manager=new THREE.LoadingManager();manager.setURLModifier(url=>{if(url.startsWith('data:')||url.startsWith('blob:'))return url;throw new Error('Choose an embedded FBX animation.');});
 const source=new FBXLoader(manager).parse(bytes,'');
 try {
  source.updateMatrixWorld(true);
  const clip=source.animations.find(c=>c.duration>0&&c.tracks.length>0);
  if(!clip||clip.duration>300)throw new Error('No bounded humanoid animation clip found.');
  const tracks:THREE.KeyframeTrack[]=[];
  const hips=source.getObjectByName('mixamorigHips')??source.getObjectByName('mixamorig:Hips');
  const sourceHeight=hips?.position.y??0;
  const targetHeight=vrm.humanoid.normalizedRestPose.hips?.position?.[1]??0;
  if(!Number.isFinite(sourceHeight)||Math.abs(sourceHeight)<.001||!Number.isFinite(targetHeight)||targetHeight<=0)throw new Error('Animation has no valid humanoid rest hips.');
  const scale=targetHeight/sourceHeight;
  for(const track of clip.tracks){

   const dot=track.name.lastIndexOf('.');const sourceName=track.name.slice(0,dot);
   const mapped=names[sourceName.replace(/^mixamorig[:_]?/,'')];if(!mapped)continue;
   const node=source.getObjectByName(sourceName);const target=vrm.humanoid.getNormalizedBoneNode(mapped as VRMHumanBoneName);if(!node||!target||!node.parent)continue;
   if(track.ValueTypeName==='vector'){
    if(mapped==='hips'&&track.name.endsWith('.position')){
     const values=Float32Array.from(track.values,(v,i)=>i%3===1?v*scale:0);
     tracks.push(new THREE.VectorKeyframeTrack(`${target.name}.position`,track.times.slice(),values));
    }continue;
   }
   if(track.ValueTypeName!=='quaternion')continue;
   const inverse=node.getWorldQuaternion(new THREE.Quaternion()).invert();const parent=node.parent.getWorldQuaternion(new THREE.Quaternion());
   const values=Float32Array.from(track.values);const q=new THREE.Quaternion();
   for(let i=0;i<values.length;i+=4){q.fromArray(values,i).premultiply(parent).multiply(inverse).normalize();if(vrm.meta.metaVersion==='0'){q.x=-q.x;q.z=-q.z;}q.toArray(values,i);}
   tracks.push(new THREE.QuaternionKeyframeTrack(`${target.name}.quaternion`,track.times.slice(),values));
  }
  // Retain scaled vertical hips motion; desktop placement owns horizontal locomotion and the support anchor.
  if(tracks.length<10)throw new Error('Animation does not contain a supported Mixamo humanoid rig.');
  return new THREE.AnimationClip(kind,clip.duration,tracks);
 }finally{VRMUtils.deepDispose(source);}
}
