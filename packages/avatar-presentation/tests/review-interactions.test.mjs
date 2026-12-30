import test from 'node:test';
import assert from 'node:assert/strict';
import {layout} from '../scripts/review-interactions.mjs';

test('the rendered finger stays on the handle during motion',()=>{
  for(const kind of ['drag','resize','tap'])for(const take of [0,1]){
    for(let n=40;n<=(kind==='tap'?55:75);n++){
      const f={t:n/100,x:202+n,y:110+n};
      const s=layout(kind,take,f);
      assert.ok(Math.abs(s.ax+.87*f.x-s.cx)<1e-6);
      assert.ok(Math.abs(s.ay+.87*f.y-s.cy)<1e-6);
      if(kind==='resize')assert.deepEqual([s.wx+s.w,s.wy+s.h].map(Math.round),[615,349]);
    }
  }
});

test('only a peek hides behind the window and only a click toggles the heart',()=>{
  for(const kind of ['drag','resize','tap','peek','peek-left','peek-right']){
    const s=layout(kind,1,{t:.6,x:245,y:165});
    assert.equal(s.behind,kind.startsWith('peek'));
    assert.equal(s.liked,kind==='tap');
  }
});

test('both palms meet the underside throughout a lift',()=>{
  for(const take of [0,1])for(let i=40;i<=75;i++){
    const f={t:i/100,x:222,y:91,other:{x:138,y:89}};
    const s=layout('carry',take,f);
    for(const p of [f,f.other]){
      const x=s.ax+.87*p.x-s.cx, y=s.ay+.87*p.y-s.cy;
      assert.ok(Math.abs(y-x*Math.tan(s.tilt))<1e-6);
      assert.ok(Math.abs(x)<s.w/2);
    }
    assert.equal(s.cy,s.wy+s.h);
  }
});
