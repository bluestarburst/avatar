import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import ts from 'typescript';import * as THREE from 'three';
import {gazeWeight,cursorNDC,createHoverAttention} from '../src/gaze.mjs';
const file=new URL('./.gaze-pose-'+process.pid+'.mjs',import.meta.url);fs.writeFileSync(file,ts.transpileModule(fs.readFileSync(new URL('../src/gazePose.ts',import.meta.url),'utf8'),{compilerOptions:{module:ts.ModuleKind.ESNext,target:ts.ScriptTarget.ES2022}}).outputText);const{applyWorldGaze}=await import(file.href);fs.unlinkSync(file);
test('hover starts attention; a stationary nearby cursor retains tracking indefinitely and distance releases it',()=>{
 const focus=createHoverAttention(),hit={x:100,y:100,width:80,height:200};
 assert.equal(gazeWeight(3),0);assert.equal(focus.update({x:99,y:100},hit,1),undefined);assert.equal(focus.tracking,false);
 const attention=focus.update({x:120,y:180},hit,2);assert.equal(focus.tracking,true);assert.equal(gazeWeight(2,false,attention),0);assert(gazeWeight(2.1,false,attention)>0);assert.equal(gazeWeight(2.3,false,attention),1);
 assert.equal(focus.update({x:340,y:180},hit,1000),attention);assert.equal(focus.tracking,true);assert.equal(gazeWeight(1000,false,attention),1);assert.equal(gazeWeight(1000,true,attention),0);
 focus.update({x:341,y:180},hit,1001);assert.equal(focus.tracking,false);assert.equal(gazeWeight(1001,false,attention),1);assert(gazeWeight(1001.3,false,attention)<1);assert.equal(focus.update({x:340,y:180},hit,1002),undefined);assert.equal(focus.tracking,false);assert.equal(gazeWeight(1002),0);
 // Merely returning near the avatar does not reacquire; hover does.
 const next=focus.update({x:110,y:140},hit,1003);assert.equal(focus.tracking,true);assert.equal(next.start,1003);focus.reset();assert.equal(focus.tracking,false);
});
test('hover release uses distance to the body rectangle including corners, and missing input cannot retain attention',()=>{
 const focus=createHoverAttention(),hit={x:100,y:100,width:80,height:200};
 focus.update({x:100,y:100},hit,1);focus.update({x:280,y:400},hit,2);assert.equal(focus.tracking,true);
 focus.update({x:300,y:420},hit,3);assert.equal(focus.tracking,false);
 focus.update({x:120,y:150},hit,4);focus.update(null,hit,5);assert.equal(focus.tracking,false);
 assert.equal(focus.update({x:120,y:150},undefined,6),undefined);assert.equal(focus.update({x:NaN,y:150},hit,7),undefined);assert.equal(gazeWeight(NaN),0);
});
test('off-window cursor positions retain distinct directions across the desktop, with finite bounds',()=>{
 const rect={x:10,y:20,width:200,height:400};assert.deepEqual(cursorNDC(110,220,rect),{x:0,y:0});assert(cursorNDC(500,220,rect).x<cursorNDC(1000,220,rect).x);assert.deepEqual(cursorNDC(10000,-10000,rect),{x:24,y:24});assert.equal(cursorNDC(NaN,0,rect),null);
});
test('screen-right/up gaze remains right/up with VRM0 facing and reclined/rolled animated parents',()=>{
 for(const version of ['0','1'])for(const roll of [0,-1.15]){
  const parent=new THREE.Object3D(),head=new THREE.Object3D();parent.add(head);parent.quaternion.setFromEuler(new THREE.Euler(.7,version==='0'?Math.PI:-.4,roll));parent.updateMatrixWorld(true);
  const restWorld=new THREE.Quaternion().setFromEuler(new THREE.Euler(0,version==='0'?Math.PI:0,-.55));head.quaternion.copy(parent.getWorldQuaternion(new THREE.Quaternion()).invert().multiply(restWorld));parent.updateMatrixWorld(true);
  const base=head.quaternion.clone();const front=new THREE.Vector3(0,0,version==='0'?-1:1);
  applyWorldGaze(head,.3,.2);const forward=front.clone().applyQuaternion(head.getWorldQuaternion(new THREE.Quaternion()));assert(forward.x>.2,JSON.stringify(forward));assert(forward.y>.15,JSON.stringify(forward));
  const expected=head.quaternion.clone();for(let i=0;i<50;i++){head.quaternion.copy(base);applyWorldGaze(head,.3,.2);}assert(head.quaternion.angleTo(expected)<1e-7);
 }
});
