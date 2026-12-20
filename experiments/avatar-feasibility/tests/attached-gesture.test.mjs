import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import ts from 'typescript';import * as THREE from 'three';
const file=new URL('./.attached-gesture-'+process.pid+'.mjs',import.meta.url);fs.writeFileSync(file,ts.transpileModule(fs.readFileSync(new URL('../src/attachedGesture.ts',import.meta.url),'utf8'),{compilerOptions:{module:ts.ModuleKind.ESNext,target:ts.ScriptTarget.ES2022}}).outputText);const {createAttachedGesture,maskGestureClip}=await import(file.href);fs.unlinkSync(file);
function fixture(label='lying-alt'){
 const root=new THREE.Group();const nodes=new Map(['hips','spine','rightLowerLeg','rightUpperArm','head'].map(name=>{const node=new THREE.Object3D();node.name=name;root.add(node);return [name,node];}));
 const q=(name,angles)=>new THREE.QuaternionKeyframeTrack(name+'.quaternion',[0,1,2],angles.flatMap(a=>new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1,0,0),a).toArray()));
 const poseClip=new THREE.AnimationClip(label,2,[new THREE.VectorKeyframeTrack(nodes.get('hips').uuid+'.position',[0,2],[0,.5,0,0,.5,0]),q('hips',[1.2,1.2,1.2]),q('spine',[.4,.4,.4]),q('rightLowerLeg',[.3,1.4,.3]),q('rightUpperArm',[0,0,0]),q('head',[0,0,0])]);
 const waveClip=new THREE.AnimationClip('waving',2,[new THREE.VectorKeyframeTrack('hips.position',[0,2],[0,4,0,0,4,0]),q('hips',[0,0,0]),q('spine',[-.8,.8,-.8]),q('rightUpperArm',[-.5,1.2,-.5]),q('head',[0,.5,0])]);
 const mixer=new THREE.AnimationMixer(root),pose=mixer.clipAction(poseClip),wave=mixer.clipAction(waveClip);wave.setLoop(THREE.LoopOnce,1);wave.clampWhenFinished=true;
 const bindings=new Set(['hips','spine','rightLowerLeg'].flatMap(name=>[name,nodes.get(name).uuid]));const gesture=createAttachedGesture(mixer,bindings);pose.play();mixer.update(1.2);
 const kick=poseClip.tracks.find(t=>t.name==='rightLowerLeg.quaternion').createInterpolant();
 function checkBody(time){assert.ok(Math.abs(nodes.get('hips').position.y-.5)<1e-6);assert.ok(Math.abs(nodes.get('hips').quaternion.dot(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1,0,0),1.2)))>1-1e-6);assert.ok(Math.abs(nodes.get('spine').quaternion.dot(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1,0,0),.4)))>1-1e-6);assert.ok(Math.abs(nodes.get('rightLowerLeg').quaternion.dot(new THREE.Quaternion().fromArray(kick.evaluate(time%2))))>1-1e-6);}
 return {nodes,mixer,pose,wave,gesture,bindings,poseClip,waveClip,checkBody};
}
test('wave preserves current seated/prone body and kicking phase throughout its crossfade',()=>{
 for(const label of ['sitting-alt','lying','lying-alt']){
  const f=fixture(label),time=f.pose.time;const overlay=f.gesture.start(f.pose,f.wave);
  for(let i=1;i<=20;i++){f.mixer.update(.05);f.checkBody(time+i*.05);}
  assert.ok(Math.abs(f.nodes.get('rightUpperArm').quaternion.x)>.1);assert.notEqual(overlay,f.wave);assert.equal(f.gesture.playing,true);f.gesture.dispose();
 }
});
test('wave exit resumes the original pose phase instead of restarting its legs',()=>{
 const f=fixture(),overlay=f.gesture.start(f.pose,f.wave);f.mixer.update(.7);const phase=f.gesture.finish(f.pose);assert.ok(Math.abs(phase-1.9)<1e-6);assert.equal(f.gesture.playing,false);
 f.pose.reset().setEffectiveWeight(1).play();f.pose.time=phase;f.pose.crossFadeFrom(overlay,.35,false);
 for(let i=1;i<=12;i++){f.mixer.update(.05);f.checkBody(phase+i*.05);}f.gesture.dispose();
});
test('repeated wave restarts the gesture while protected body continues, and cancellation removes gesture ownership',()=>{
 const f=fixture();const first=f.gesture.start(f.pose,f.wave);f.mixer.update(.8);const again=f.gesture.start(first,f.wave);assert.equal(again,first);assert.equal(again.time,0);f.mixer.update(.1);f.checkBody(2.1);
 f.gesture.cancel();assert.equal(f.gesture.playing,false);assert.equal(f.gesture.finish(f.pose),undefined);f.gesture.dispose();
});
test('clip masks preserve source data and malformed gestures fail before disrupting the pose',()=>{
 const f=fixture();const original=f.waveClip.tracks.map(t=>Array.from(t.values));const masked=maskGestureClip(f.waveClip,f.bindings,false);assert.deepEqual(masked.tracks.map(t=>t.name),['rightUpperArm.quaternion','head.quaternion']);masked.tracks[0].values[0]=123;assert.deepEqual(f.waveClip.tracks.map(t=>Array.from(t.values)),original);
 const bad=f.mixer.clipAction(new THREE.AnimationClip('body only',1,[new THREE.VectorKeyframeTrack('hips.position',[0,1],[0,4,0,0,4,0])]));assert.throws(()=>f.gesture.start(f.pose,bad),/compatible attached gesture/);assert.equal(f.gesture.playing,false);f.checkBody(1.2);f.gesture.dispose();
});
test('replacing a source clip disposes derived layers and rejects stale continuation',()=>{
 const f=fixture();f.gesture.start(f.pose,f.wave);f.mixer.update(.4);assert.equal(f.gesture.invalidate(f.waveClip),true);assert.equal(f.gesture.playing,false);assert.equal(f.gesture.finish(f.pose),undefined);
 const replacement=f.mixer.clipAction(new THREE.AnimationClip('new pose',1,[new THREE.VectorKeyframeTrack('hips.position',[0,1],[0,2,0,0,2,0])]));replacement.play();f.mixer.update(.1);assert.ok(Math.abs(f.nodes.get('hips').position.y-2)<1e-6);
 assert.equal(f.gesture.invalidate(new THREE.AnimationClip('unrelated',1,[])),false);f.gesture.dispose();
});
test('repeated pose-adapted waves crossfade from the current arm instead of snapping to frame zero',()=>{
 const f=fixture();const adapted=createAttachedGesture(f.mixer,f.bindings,.35,(_pose,clip)=>maskGestureClip(clip,f.bindings,false));
 const first=adapted.start(f.pose,f.wave);f.mixer.update(.8);const before=f.nodes.get('rightUpperArm').quaternion.clone();const next=adapted.start(first,f.wave);f.mixer.update(.001);
 assert.notEqual(first,next);assert.ok(Math.abs(before.dot(f.nodes.get('rightUpperArm').quaternion))>.999);assert.ok(first.getEffectiveWeight()>.99);f.mixer.update(.4);assert.equal(first.getEffectiveWeight(),0);f.checkBody(2.401);adapted.dispose();
});
test('replacing the attached body source removes its derived gesture as well',()=>{
 const f=fixture(),overlay=f.gesture.start(f.pose,f.wave);f.mixer.update(.8);assert.equal(f.gesture.invalidate(f.poseClip),true);assert.equal(overlay.isRunning(),false);
 const next=f.mixer.clipAction(new THREE.AnimationClip('new arm',1,[new THREE.QuaternionKeyframeTrack('rightUpperArm.quaternion',[0,1],[0,0,0,1,0,0,0,1])]));next.play();f.mixer.update(.1);assert.ok(Math.abs(f.nodes.get('rightUpperArm').quaternion.w-1)<1e-6);f.gesture.dispose();
});
