import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import ts from 'typescript';
import * as THREE from 'three';
const emitted=new URL('./.fbx-retarget-'+process.pid+'.mjs',import.meta.url);
fs.writeFileSync(emitted,ts.transpileModule(fs.readFileSync(new URL('../src/retarget.ts',import.meta.url),'utf8'),{compilerOptions:{module:ts.ModuleKind.ESNext,target:ts.ScriptTarget.ES2022}}).outputText);
const {retargetFBX}=await import(emitted.href);fs.unlinkSync(emitted);
globalThis.window={URL:globalThis.URL};
test('a bundled FBX animates VRM0 and VRM1 arms with finite normalized rotations and anchored hips',()=>{
 const data=fs.readFileSync(new URL('../src/assets/mate/idle.fbx',import.meta.url));
 for(const metaVersion of ['0','1']){
  const root=new THREE.Group(),nodes=new Map();
  const vrm={meta:{metaVersion},humanoid:{normalizedRestPose:{hips:{position:[0,1,0]}},getNormalizedBoneNode(name){if(!nodes.has(name)){const node=new THREE.Object3D();node.name='Normalized_'+name;root.add(node);nodes.set(name,node);}return nodes.get(name);}}};
  const clip=retargetFBX(data.buffer.slice(data.byteOffset,data.byteOffset+data.byteLength),vrm,'idle');
  assert.ok(clip.duration>0&&clip.duration<60);assert.ok(clip.tracks.length>40);
  for(const track of clip.tracks){assert.ok([...track.values].every(Number.isFinite));if(track.name.endsWith('.quaternion'))for(let i=0;i<track.values.length;i+=4)assert.ok(Math.abs(Math.hypot(...track.values.slice(i,i+4))-1)<1e-5);}
  const hips=clip.tracks.find(t=>t.name==='Normalized_hips.position');assert.ok(hips);
  for(let i=0;i<hips.values.length;i+=3){assert.equal(hips.values[i],0);assert.equal(hips.values[i+2],0);assert.ok(hips.values[i+1]>.5&&hips.values[i+1]<1.5);}
  const mixer=new THREE.AnimationMixer(root);const action=mixer.clipAction(clip).play();
  mixer.update(.75);const arm=nodes.get('rightLowerArm');assert.ok(arm.quaternion.angleTo(new THREE.Quaternion())>.2);
  const before=arm.quaternion.clone();mixer.update(.75);assert.ok(before.angleTo(arm.quaternion)>1e-3);
  mixer.update(clip.duration*2);assert.ok(action.isRunning());mixer.stopAllAction();mixer.uncacheRoot(root);
 }
});
