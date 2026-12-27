import test from 'node:test';
import assert from 'node:assert/strict';
import {settingsLayout} from '../src/settingsState.mjs';
test('settings stay inside every scene edge, including the clipped floor panel and tall submenu',()=>{
  for(const scene of [{x:0,y:0,width:420,height:660},{x:0,y:210,width:420,height:280},{x:45,y:30,width:180,height:100}]){
    for(const point of [{x:-40,y:-40},{x:0,y:0},{x:419,y:659},{x:210,y:500},{x:10000,y:10000}]){
      const box=settingsLayout(point,scene,{width:236,height:900});
      assert.ok(box.x>=scene.x&&box.y>=scene.y);
      assert.ok(box.x+box.width<=scene.x+scene.width&&box.y+box.height<=scene.y+scene.height);
    }
  }
  assert.deepEqual(settingsLayout({x:410,y:650},{x:0,y:0,width:420,height:660},{width:236,height:250}),{x:174,y:400,width:236,height:250});
  assert.equal(settingsLayout({x:NaN,y:0},{x:0,y:0,width:420,height:660},{width:236,height:250}),null);
  assert.equal(settingsLayout({x:0,y:0},{x:0,y:0,width:0,height:660},{width:236,height:250}),null);
});
