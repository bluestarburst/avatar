import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import ts from 'typescript';
import * as THREE from 'three';

const file = new URL('./.stance-' + process.pid + '.mjs', import.meta.url);
fs.writeFileSync(file, ts.transpileModule(fs.readFileSync(new URL('../src/standing.ts', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText);
const { createStance } = await import(file.href); fs.unlinkSync(file);


test('standing transfers sway to the pelvis without sliding or rolling either foot',()=>{
  const pivot=new THREE.Group(), root=new THREE.Group(), hips=new THREE.Bone();
  pivot.add(root); root.add(hips); hips.position.y=1;
  const feet=[];
  for(const side of ['left','right']){
    const thigh=new THREE.Bone(), shin=new THREE.Bone(), foot=new THREE.Bone();
    thigh.name=side+'UpperLeg'; shin.name=side+'LowerLeg'; foot.name=side+'Foot';
    hips.add(thigh); thigh.add(shin); shin.add(foot);
    thigh.position.x=side==='left'?.1:-.1; shin.position.y=foot.position.y=-.45;
    feet.push(foot);
  }
  const pos=node=>node.getWorldPosition(new THREE.Vector3());
  const rest=feet.map(pos), restore=[];
  const plant=createStance(pivot,root,name=>root.getObjectByName(name),node=>{
    const q=node.quaternion.clone();restore.push(()=>node.quaternion.copy(q));
  });
  for(const scale of [.55,1,1.8]){
    pivot.scale.setScalar(scale); pivot.position.set(1,-2,0); pivot.rotation.y=.24;
    hips.rotation.z=.08; root.position.set(0,.01,0);
    plant();
    assert.ok(Math.abs(pos(hips).x-1)>.04*scale);
    feet.forEach((foot,i)=>{
      assert.ok(pos(foot).distanceTo(rest[i].clone().multiplyScalar(scale).add(pivot.position))<1e-6);
      assert.ok(foot.getWorldQuaternion(new THREE.Quaternion()).angleTo(new THREE.Quaternion())<1e-6);
    });
    while(restore.length)restore.pop()();
  }
  assert.equal(createStance(pivot,root,()=>null,()=>{}),undefined);
});
