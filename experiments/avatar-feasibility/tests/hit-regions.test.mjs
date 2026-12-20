import test from 'node:test';
import assert from 'node:assert/strict';
import { clipHitRegions } from '../src/hitRegions.mjs';
test('clips controls to viewport without accepting infinite or negative areas', () => {
  assert.deepEqual(clipHitRegions([{x:-10,y:5,width:30,height:200},{x:Infinity,y:0,width:2,height:2},{x:0,y:0,width:-1,height:2}],{width:100,height:100}),[{x:0,y:5,width:20,height:95}]);
  assert.throws(()=>clipHitRegions([],{width:Infinity,height:10}));
});
test('bounds region payload and discards outside controls',()=>{
  assert.equal(clipHitRegions(Array(100).fill({x:0,y:0,width:10,height:10}),{width:100,height:100}).length,32);
  assert.deepEqual(clipHitRegions([{x:101,y:0,width:10,height:10}],{width:100,height:100}),[]);
});
